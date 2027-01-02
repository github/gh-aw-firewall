import type { ChildProcess } from 'child_process';
import { once } from 'events';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import type { Server } from 'http';
import { join } from 'path';
import type { Writable } from 'stream';
import { setTimeout as sleep } from 'timers/promises';
import execa from 'execa';
import { getAwfDockerBinary } from '../docker-host';
import { logger } from '../logger';
import type { WrapperConfig } from '../types';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';
import type { EnclavePaths } from './paths';
import type { CloudHypervisorNonDockerHostToolPaths } from '../cloud-hypervisor/preflight';
import { startServerVm } from './server-cloud-hypervisor';
import { stageServerImage } from './server-oci';
import { BrowserRunState } from './server-run-browser';
import { createContainer, expiryLabel, exportServerImageToStream, prepareImage, serverLabel } from './server-container';
import {
  dockerArgs, dockerEnv, isMissingContainer, prepareDockerConfig, remainingTimeout, resolveDockerTarget, type DockerTarget,
} from './server-docker-target';
import {
  assertExpiryWatchdogRunning, startExpiryWatchdog, stopExpiryWatchdog, sweepExpiredServerContainers,
} from './server-expiry-watchdog';
import { ServerHttpBroker, type ServerHttpConnectResult } from './server-http';
import { connect, listener } from './server-http-listener';

type CreatedServer =
  | { id: string; target: DockerTarget }
  | { vm: Awaited<ReturnType<typeof startServerVm>>; target: DockerTarget };

interface ServerInstanceMetadata {
  version: 1;
  runId: string;
  expiresAt: number;
  containerId?: string;
  browserRunId?: string;
  browserAuditLogPath?: string;
  hostExecutorAuditLogPath?: string;
  browserReceiptPublicKeyPath?: string;
}

function metadataPath(paths: EnclavePaths): string {
  return join(paths.root, 'server-instance.json');
}

function writeMetadata(paths: EnclavePaths, metadata: ServerInstanceMetadata): void {
  const target = metadataPath(paths);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
  renameSync(temporary, target);
}

export class ServerRun {
  private readonly browser?: BrowserRunState;
  private readonly expiresAt: number;
  private readonly dockerConfig: string;
  private creating?: Promise<CreatedServer>;
  private createAttempted = false;
  private watchdog?: ChildProcess;
  private broker?: ServerHttpBroker;
  private socket?: Server;
  private startupInProgress = false;
  private startupCompletion?: Promise<void>;
  private resolveStartupCompletion?: () => void;
  private timer?: NodeJS.Timeout;
  private stopping?: Promise<void>;

  constructor(
    private readonly config: WrapperConfig,
    private readonly paths: EnclavePaths,
    private readonly server: EnclaveServerExecutorConfig,
    private readonly runId: string,
    private readonly watchdogModule: string,
    private readonly onStopped: () => void,
  ) {
    this.expiresAt = Date.now() + server.timeout * 1000;
    mkdirSync(paths.root, { mode: 0o700, recursive: true });
    mkdirSync(paths.hostExecutorDir, { mode: 0o700, recursive: true });
    if (server.browser) {
      mkdirSync(paths.auditDir, { mode: 0o700, recursive: true });
      this.browser = new BrowserRunState(config, paths, server, runId, this.expiresAt, () => this.checkActive());
    }
    this.dockerConfig = prepareDockerConfig(paths);
    writeMetadata(paths, {
      version: 1,
      runId,
      expiresAt: this.expiresAt,
      ...this.browser?.metadata,
    });
  }

  async start(): Promise<void> {
    this.startupInProgress = true;
    this.startupCompletion = new Promise(resolvePromise => {
      this.resolveStartupCompletion = resolvePromise;
    });
    try {
      this.creating = this.create();
      this.timer = setTimeout(() => {
        void this.stop().catch(() => logger.error('Server enclave TTL cleanup failed'));
      }, Math.max(0, this.expiresAt - Date.now()));
      const created = await this.creating;
      if (this.stopping || Date.now() >= this.expiresAt) {
        void this.stop();
        throw new Error('Server enclave TTL expired during startup');
      }
      const transport = await this.startTransport(created);
      this.checkActive();
      this.broker = new ServerHttpBroker(this.server, transport);
      await this.awaitReadiness(this.broker);
      await this.listen(this.broker);
      if (this.browser) {
        await this.browser.start(transport, {
          prepare: image => this.prepare(created.target, image),
          docker: this.dockerStager(created.target),
          labels: this.stagingLabels(),
          writeMetadata: metadata => writeMetadata(this.paths, {
            version: 1, runId: this.runId, expiresAt: this.expiresAt, ...metadata,
          }),
          stop: () => void this.stop(),
        });
      }
    } finally {
      this.startupInProgress = false;
      this.resolveStartupCompletion?.();
      this.resolveStartupCompletion = undefined;
    }
  }

  private checkActive(): void {
    if (this.stopping || Date.now() >= this.expiresAt) throw new Error('Server enclave TTL expired during startup');
    if (this.watchdog) assertExpiryWatchdogRunning(this.watchdog);
  }

  private async armWatchdog(target: DockerTarget, tools?: CloudHypervisorNonDockerHostToolPaths): Promise<void> {
    this.watchdog = await startExpiryWatchdog(
      this.runId, this.expiresAt, target, this.watchdogModule, tools, this.browser?.metadata.browserRunId,
    );
    this.watchdog.once('exit', () => {
      if (Date.now() < this.expiresAt && !this.stopping) {
        void this.stop().catch(() => logger.error('Server enclave watchdog failure cleanup failed'));
      }
    });
    this.checkActive();
  }

  private async prepare(target: DockerTarget, image = this.server.image): Promise<void> {
    await sweepExpiredServerContainers(target, this.expiresAt);
    this.checkActive();
    await prepareImage({ image }, target, this.expiresAt);
    this.checkActive();
  }

  private async create(): Promise<CreatedServer> {
    const { server, runId, expiresAt, dockerConfig } = this;
    const target = await resolveDockerTarget(expiresAt);
    this.checkActive();
    if (server.runtime === 'cloud-hypervisor') {
      const vm = await startServerVm(
        this.config, runId, tools => this.armWatchdog(target, tools),
        destination => this.stageVmImage(target, destination), () => this.checkActive(),
      );
      return { vm, target };
    }
    await this.armWatchdog(target);
    await this.prepare(target);
    this.createAttempted = true;
    const id = await createContainer(server, runId, expiresAt, dockerConfig, target, expiresAt);
    writeMetadata(this.paths, {
      version: 1,
      runId,
      expiresAt,
      containerId: id,
      ...this.browser?.metadata,
    });
    return { id, target };
  }

  private dockerStager(target: DockerTarget) {
    const { expiresAt, dockerConfig } = this;
    return async (args: string[], output?: Writable): Promise<string> => {
      if (args[0] === 'create') {
        this.checkActive();
        this.createAttempted = true;
      }
      if (args[0] === 'export') {
        if (!output) throw new Error('Missing server image export stream');
        return exportServerImageToStream(
          getAwfDockerBinary(), dockerArgs(target, args, dockerConfig),
          dockerEnv(target), output, remainingTimeout(expiresAt, 120_000),
        );
      }
      const { stdout } = await execa(getAwfDockerBinary(), dockerArgs(target, args, dockerConfig), {
        env: dockerEnv(target),
        timeout: args[0] === 'rm' || args[0] === 'ps' ? 5_000 : remainingTimeout(expiresAt, 120_000),
      });
      if (args[0] === 'rm') this.createAttempted = false;
      return stdout;
    };
  }

  private stagingLabels(): string[] {
    return [
      '--label', `awf.enclave.run=${this.runId}`,
      '--label', `${serverLabel}=true`,
      '--label', `${expiryLabel}=${this.expiresAt}`,
    ];
  }

  private async stageVmImage(target: DockerTarget, destination: string): Promise<void> {
    this.checkActive();
    await this.prepare(target, this.server.image);
    await stageServerImage(
      this.server, destination, this.dockerStager(target), this.expiresAt, this.stagingLabels(),
    );
    this.checkActive();
  }

  private async startTransport(created: CreatedServer): Promise<(ms: number) => ServerHttpConnectResult> {
    if ('vm' in created) return created.vm.connect;
    const { target, id } = created;
    await execa(getAwfDockerBinary(), dockerArgs(target, ['start', id], this.dockerConfig), {
      env: dockerEnv(target), timeout: remainingTimeout(this.expiresAt, 30_000),
    });
    return ms => connect(id, this.server.port, ms, target);
  }

  private async awaitReadiness(broker: ServerHttpBroker): Promise<void> {
    const { expiresAt, server } = this;
    const deadline = Math.min(Date.now() + server.readinessTimeout * 1000, expiresAt);
    while (!this.stopping && !(await broker.healthy())) {
      if (Date.now() >= deadline) {
        throw new Error(Date.now() >= expiresAt
          ? 'Server enclave TTL expired during startup'
          : 'Server enclave readiness timed out');
      }
      await sleep(Math.min(250, deadline - Date.now()));
    }
  }

  private async listen(broker: ServerHttpBroker): Promise<void> {
    if (this.stopping || Date.now() >= this.expiresAt) throw new Error('Server enclave expired during startup');
    this.socket = listener(broker);
    this.socket.listen(join(this.paths.hostExecutorDir, 'http.sock'));
    await once(this.socket, 'listening');
    if (this.stopping || Date.now() >= this.expiresAt) {
      void this.stop();
      throw new Error('Server enclave expired during startup');
    }
  }

  async ready(candidate: WrapperConfig): Promise<boolean> {
    this.checkActive();
    if (candidate.enclaves?.server !== this.server || !this.socket?.listening || !this.broker) return false;
    const healthy = await this.broker.healthy();
    this.checkActive();
    if (!healthy || !this.socket.listening) return false;
    return this.browser ? this.browser.ready() : true;
  }

  stop(): Promise<void> {
    if (!this.stopping) {
      this.stopping = this.cleanup().finally(async () => {
        if (this.startupInProgress) await this.startupCompletion;
        this.browser?.finishAudit();
      });
      void this.stopping.finally(this.onStopped).catch(() => undefined);
    }
    return this.stopping;
  }

  private async cleanup(): Promise<void> {
    clearTimeout(this.timer);
    this.browser?.closeListener();
    if (this.socket?.listening) this.socket.close();
    this.socket?.closeAllConnections();
    const browserStopped = this.browser ? await this.browser.stop() : true;
    const created = await this.creating?.catch(() => undefined);
    if (created && 'vm' in created) await created.vm.stop();
    if (created && 'id' in created) {
      const { id, target } = created;
      const removed = await execa(getAwfDockerBinary(), dockerArgs(target, ['rm', '-fv', id], this.dockerConfig), {
        env: dockerEnv(target), reject: false, timeout: 30_000,
      });
      if (removed.exitCode !== 0 && !isMissingContainer(`${removed.stderr}\n${removed.stdout}`)) {
        throw new Error('Failed to remove server enclave container');
      }
    } else if (this.createAttempted) {
      // An unconfirmed create may still complete. Leave the watchdog and metadata in place.
      this.browser?.recordCleanup('server_cleanup_unconfirmed');
      return;
    }
    if (!browserStopped) {
      this.browser?.recordCleanup('vm_cleanup_unconfirmed');
      return;
    }
    rmSync(metadataPath(this.paths), { force: true });
    stopExpiryWatchdog(this.watchdog);
    this.browser?.recordCleanup();
  }
}
