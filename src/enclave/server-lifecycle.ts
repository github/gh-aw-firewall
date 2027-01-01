import type { ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import { once } from 'events';
import {
  closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from 'fs';
import type { Server } from 'http';
import { join, resolve } from 'path';
import type { Writable } from 'stream';
import { setTimeout as sleep } from 'timers/promises';
import execa from 'execa';
import { getAwfDockerBinary } from '../docker-host';
import { logger } from '../logger';
import { openArtifactDirectory, resolveArtifactOwner } from '../resolved-config-artifact';
import type { WrapperConfig } from '../types';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';
import { readEnclaveRunId, type EnclavePaths } from './paths';
import type { CloudHypervisorNonDockerHostToolPaths } from '../cloud-hypervisor/preflight';
import { BrowserControlBroker, browserControlListener } from './browser-control-listener';
import { BrowserForwardProxy } from './browser-proxy';
import { HttpReceiptSigner } from './http-receipt';
import { startBrowserVm, startServerVm } from './server-cloud-hypervisor';
import { BROWSER_HOST_PROXY_VSOCK_PORT, stageBrowserImage, stageServerImage } from './server-oci';
import { validateEnclaveServer } from './preflight-server';
import { createContainer, expiryLabel, exportServerImageToStream, prepareImage, serverLabel } from './server-container';
import {
  dockerArgs, dockerEnv, isMissingContainer, prepareDockerConfig, remainingTimeout, resolveDockerTarget, type DockerTarget,
} from './server-docker-target';
import {
  assertExpiryWatchdogRunning, startExpiryWatchdog, stopExpiryWatchdog, sweepExpiredServerContainers,
} from './server-expiry-watchdog';
import { ServerHttpBroker, type ServerHttpConnectResult } from './server-http';
import { connect, listener } from './server-http-listener';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createProtectedAuditLog } = require('../../containers/bounded-execution/protected-audit');

export { DurableCloudHypervisorCleanupRegistry } from '../cloud-hypervisor/cleanup-registry';
export { exportServerImageToStream } from './server-container';

const HOST_EXECUTOR_AUDIT_FILENAME = 'enclave-host-executor.jsonl';
const active = new Map<string, ServerRun>();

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

export function deriveBrowserRunId(runId: string): string {
  return createHash('sha256').update(`browser:${runId}`, 'utf8').digest('hex').slice(0, 32);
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

function auditBytesNotYetExported(source: Buffer, destination: Buffer): Buffer {
  const destinationCounts = new Map<string, number>();
  for (const line of destination.toString('utf8').split('\n')) {
    if (line) destinationCounts.set(line, (destinationCounts.get(line) ?? 0) + 1);
  }
  const missing: string[] = [];
  for (const line of source.toString('utf8').split('\n')) {
    if (!line) continue;
    const count = destinationCounts.get(line) ?? 0;
    if (count > 0) destinationCounts.set(line, count - 1);
    else missing.push(line);
  }
  return missing.length ? Buffer.from(`${missing.join('\n')}\n`, 'utf8') : Buffer.alloc(0);
}

export async function startServerEnclave(config: WrapperConfig, paths: EnclavePaths): Promise<void> {
  const server = config.enclaves?.server;
  const runId = readEnclaveRunId(paths);
  if (!server?.enabled || !runId || active.has(config.workDir)) throw new Error('Invalid server enclave run');
  if (server.runtime !== 'docker') {
    const errors: string[] = [];
    validateEnclaveServer(server, errors);
    if (errors.length) throw new Error(errors.join('; '));
  }
  if (config.dockerHostPathPrefix && config.dockerHostPathPrefix !== '/') {
    throw new Error('Server enclaves require a local Docker daemon');
  }
  const run = new ServerRun(config, paths, server, runId);
  active.set(config.workDir, run);
  try {
    await run.start();
  } catch (error) {
    try {
      await run.stop();
    } catch (cleanupError) {
      logger.error('Server enclave startup cleanup failed', cleanupError);
    }
    throw error;
  }
}

class ServerRun {
  private readonly expiresAt: number;
  private readonly dockerConfig: string;
  private readonly browserRunId?: string;
  private readonly hostExecutorAuditLogPath?: string;
  private creating?: Promise<CreatedServer>;
  private createAttempted = false;
  private watchdog?: ChildProcess;
  private broker?: ServerHttpBroker;
  private socket?: Server;
  private browserVm?: Awaited<ReturnType<typeof startBrowserVm>>;
  private browserCreating?: Promise<Awaited<ReturnType<typeof startBrowserVm>>>;
  private browserProxy?: BrowserForwardProxy;
  private browserBroker?: BrowserControlBroker;
  private browserSocket?: Server;
  private browserAudit?: { lifecycle(event: string, detail: object): void; close(): void };
  private browserEvents = 0;
  private browserStartupStage: 'vm_boot' | 'vm_readiness' = 'vm_boot';
  private browserStartupStarted = false;
  private browserStartupFailureRecorded = false;
  private startupInProgress = false;
  private startupFailed = false;
  private startupCompletion?: Promise<void>;
  private resolveStartupCompletion?: () => void;
  private timer?: NodeJS.Timeout;
  private stopping?: Promise<void>;

  constructor(
    private readonly config: WrapperConfig,
    private readonly paths: EnclavePaths,
    private readonly server: EnclaveServerExecutorConfig,
    private readonly runId: string,
  ) {
    this.expiresAt = Date.now() + server.timeout * 1000;
    this.browserRunId = server.browser ? deriveBrowserRunId(runId) : undefined;
    this.hostExecutorAuditLogPath = server.browser
      ? join(paths.auditDir, HOST_EXECUTOR_AUDIT_FILENAME)
      : undefined;
    mkdirSync(paths.root, { mode: 0o700, recursive: true });
    mkdirSync(paths.hostExecutorDir, { mode: 0o700, recursive: true });
    if (server.browser) {
      mkdirSync(paths.auditDir, { mode: 0o700, recursive: true });
    }
    this.dockerConfig = prepareDockerConfig(paths);
    writeMetadata(paths, {
      version: 1,
      runId,
      expiresAt: this.expiresAt,
      ...(this.browserRunId ? { browserRunId: this.browserRunId } : {}),
      ...(this.hostExecutorAuditLogPath ? { hostExecutorAuditLogPath: this.hostExecutorAuditLogPath } : {}),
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
      if (this.server.browser) {
        this.browserAudit = createProtectedAuditLog(this.paths.auditDir, HOST_EXECUTOR_AUDIT_FILENAME);
        this.browserStartupStage = 'vm_boot';
        this.browserStartupStarted = true;
        this.recordBrowser({ stage: 'vm_boot', status: 'started' });
        await this.startBrowser(created.target, transport);
        this.recordBrowser({ stage: 'vm_readiness', status: 'ready' });
      }
    } catch (error) {
      this.startupFailed = true;
      if (this.browserStartupStarted && !this.browserStartupFailureRecorded) {
        this.recordBrowser({
          stage: this.browserStartupStage, status: 'error',
          reason: Date.now() >= this.expiresAt ? 'ttl' :
            error instanceof Error && error.message.includes('timed out') ? 'timeout' : 'startup_failed',
        });
        this.browserStartupFailureRecorded = true;
      }
      throw error;
    } finally {
      this.startupInProgress = false;
      this.resolveStartupCompletion?.();
      this.resolveStartupCompletion = undefined;
    }
  }

  private recordBrowser(detail: object): void {
    this.browserAudit?.lifecycle('browser', { browserRunId: this.browserRunId, ...detail });
  }

  private checkActive(): void {
    if (this.stopping || Date.now() >= this.expiresAt) throw new Error('Server enclave TTL expired during startup');
    if (this.watchdog) assertExpiryWatchdogRunning(this.watchdog);
  }

  private async armWatchdog(target: DockerTarget, tools?: CloudHypervisorNonDockerHostToolPaths): Promise<void> {
    // Both this facade and the single-file CLI export the cleanup registry.
    this.watchdog = await startExpiryWatchdog(
      this.runId, this.expiresAt, target, __filename, tools, this.browserRunId,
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
      ...(this.browserRunId ? { browserRunId: this.browserRunId } : {}),
      ...(this.hostExecutorAuditLogPath ? { hostExecutorAuditLogPath: this.hostExecutorAuditLogPath } : {}),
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

  private async stageBrowserVmImage(target: DockerTarget, destination: string): Promise<void> {
    const browser = this.server.browser;
    if (!browser) throw new Error('Browser enclave configuration is missing');
    this.checkActive();
    await this.prepare(target, browser.image);
    await stageBrowserImage(
      browser, this.server.port, destination, this.dockerStager(target), this.expiresAt, this.stagingLabels(),
    );
    this.checkActive();
  }

  private async startBrowser(
    target: DockerTarget,
    serverTransport: (ms: number) => ServerHttpConnectResult,
  ): Promise<void> {
    const browser = this.server.browser;
    if (!browser || !this.browserRunId) return;
    const auditLogPath = join(this.paths.auditDir, 'browser-http-audit.jsonl');
    const signer = browser.receipts ? new HttpReceiptSigner() : undefined;
    let publicKeyPath: string | undefined;
    if (signer) {
      publicKeyPath = join(this.paths.auditDir, 'browser-receipt-public-key.pem');
      writeFileSync(publicKeyPath, signer.publicKeyPem, { mode: 0o644 });
    }
    const proxy = new BrowserForwardProxy({
      runId: this.runId,
      server: this.server,
      browser,
      connect: serverTransport,
      signer,
      auditLogPath,
    });
    this.browserProxy = proxy;

    this.browserCreating = startBrowserVm(
      this.config,
      this.browserRunId,
      destination => this.stageBrowserVmImage(target, destination),
      () => this.checkActive(),
      async ({ vsockSocketPath, vmmIdentity }) => {
        // Cloud Hypervisor routes guest→host AF_VSOCK connects on port 5003 to
        // `<vsockSocketPath>_5003` inside the VMM's Landlock-allowed run dir.
        await proxy.listenUnix(`${vsockSocketPath}_${BROWSER_HOST_PROXY_VSOCK_PORT}`, vmmIdentity);
      },
    );
    this.browserVm = await this.browserCreating;
    this.browserCreating = undefined;
    this.checkActive();

    this.browserBroker = new BrowserControlBroker(browser, this.browserVm.connect, proxy, detail => {
      if (this.browserEvents++ < 1024) this.recordBrowser(detail);
      else if (this.browserEvents === 1025) this.recordBrowser({ stage: 'diagnostics', status: 'limit_reached' });
    });
    // Failures before readiness begins belong to VM boot, even if a VM handle
    // was returned before the lifecycle was interrupted.
    this.browserStartupStage = 'vm_readiness';
    await this.awaitBrowserReadiness(this.browserBroker, browser.readinessTimeout);
    if (this.stopping || Date.now() >= this.expiresAt) {
      throw new Error('Browser enclave expired during startup');
    }
    this.browserSocket = browserControlListener(this.browserBroker);
    this.browserSocket.listen(join(this.paths.hostExecutorDir, 'browser.sock'));
    await once(this.browserSocket, 'listening');
    if (this.stopping || Date.now() >= this.expiresAt) {
      void this.stop();
      throw new Error('Browser enclave expired during startup');
    }
    writeMetadata(this.paths, {
      version: 1,
      runId: this.runId,
      expiresAt: this.expiresAt,
      browserRunId: this.browserRunId,
      browserAuditLogPath: auditLogPath,
      ...(this.hostExecutorAuditLogPath ? { hostExecutorAuditLogPath: this.hostExecutorAuditLogPath } : {}),
      ...(publicKeyPath ? { browserReceiptPublicKeyPath: publicKeyPath } : {}),
    });
  }

  private async awaitBrowserReadiness(broker: BrowserControlBroker, readinessTimeout: number): Promise<void> {
    const { expiresAt } = this;
    const deadline = Math.min(Date.now() + readinessTimeout * 1000, expiresAt);
    this.recordBrowser({ stage: 'vm_readiness', status: 'started', deadline });
    while (!this.stopping && !(await broker.healthy())) {
      if (Date.now() >= deadline) {
        throw new Error(Date.now() >= expiresAt
          ? 'Browser enclave TTL expired during startup'
          : 'Browser enclave readiness timed out');
      }
      await sleep(Math.min(250, deadline - Date.now()));
    }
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
    if (this.server.browser) {
      if (!this.browserSocket?.listening || !this.browserBroker) return false;
      const browserHealthy = await this.browserBroker.healthy();
      this.checkActive();
      return browserHealthy && this.browserSocket.listening;
    }
    return true;
  }

  stop(): Promise<void> {
    if (!this.stopping) {
      this.stopping = this.cleanup().finally(async () => {
        if (this.startupInProgress) await this.startupCompletion;
        try {
          this.browserAudit?.close();
        } catch (error) {
          logger.error('Failed to close browser host audit', error);
        }
        if (this.startupFailed && this.browserStartupStarted) {
          try {
            this.preserveHostExecutorAudit();
          } catch (error) {
            logger.error('Failed to preserve browser host audit artifact', error);
          }
        }
      });
      void this.stopping.finally(() => active.delete(this.config.workDir)).catch(() => undefined);
    }
    return this.stopping;
  }

  private preserveHostExecutorAudit(): void {
    if (!this.hostExecutorAuditLogPath) return;
    let sourceFd: number | undefined;
    let outputDirectoryFd: number | undefined;
    let outputFd: number | undefined;
    try {
      sourceFd = openSync(this.hostExecutorAuditLogPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const sourceStat = fstatSync(sourceFd);
      const owner = resolveArtifactOwner();
      if (!sourceStat.isFile() || sourceStat.nlink !== 1 || (sourceStat.mode & 0o777) !== 0o600
        || (sourceStat.uid !== process.getuid?.() && sourceStat.uid !== owner.uid)
        || sourceStat.size > 32 * 1024 * 1024) {
        throw new Error('Unsafe browser host audit source');
      }
      const auditBytes = readFileSync(sourceFd);
      const targetDirectory = resolve(this.config.auditDir || join(this.config.workDir, 'audit'));
      mkdirSync(targetDirectory, { mode: 0o700, recursive: true });
      if (resolve(targetDirectory, HOST_EXECUTOR_AUDIT_FILENAME) === resolve(this.hostExecutorAuditLogPath)) return;
      outputDirectoryFd = openArtifactDirectory(targetDirectory);
      outputFd = openSync(`/proc/self/fd/${outputDirectoryFd}/${HOST_EXECUTOR_AUDIT_FILENAME}`,
        constants.O_RDWR | constants.O_APPEND | constants.O_CREAT
          | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      const outputStat = fstatSync(outputFd);
      if (!outputStat.isFile() || outputStat.nlink !== 1 || (outputStat.mode & 0o777) !== 0o600
        || (outputStat.uid !== process.getuid?.() && outputStat.uid !== owner.uid)
        || outputStat.size > 32 * 1024 * 1024) {
        throw new Error('Unsafe browser host audit destination');
      }
      const newBytes = auditBytesNotYetExported(auditBytes, readFileSync(outputFd));
      if (outputStat.size + newBytes.byteLength > 32 * 1024 * 1024) {
        throw new Error('Browser host audit artifact exceeds the size limit');
      }
      fchmodSync(outputFd, 0o600);
      fchownSync(outputFd, owner.uid, owner.gid);
      if (newBytes.byteLength > 0) writeFileSync(outputFd, newBytes);
      fsyncSync(outputFd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.error('Failed to preserve browser host audit artifact', error);
      }
    } finally {
      if (outputFd !== undefined) closeSync(outputFd);
      if (outputDirectoryFd !== undefined) closeSync(outputDirectoryFd);
      if (sourceFd !== undefined) closeSync(sourceFd);
    }
  }

  private async cleanup(): Promise<void> {
    clearTimeout(this.timer);
    const interrupted = this.browserProxy?.getActiveAction();
    this.recordBrowser({ stage: 'cleanup', status: 'started', ...interrupted,
      ...(interrupted && { reason: Date.now() >= this.expiresAt ? 'ttl' : 'shutdown' }) });
    if (this.browserSocket?.listening) this.browserSocket.close();
    this.browserSocket?.closeAllConnections();
    if (this.socket?.listening) this.socket.close();
    this.socket?.closeAllConnections();
    let browserVm = this.browserVm;
    let browserCreationFailed = false;
    if (!browserVm && this.browserCreating) {
      try {
        browserVm = await this.browserCreating;
      } catch {
        // A failed VM startup does not prove that the VM cleanup completed.
        browserCreationFailed = true;
      }
    }
    if (browserVm) {
      this.browserVm = browserVm;
      try {
        await browserVm.stop();
      } catch (error) {
        this.recordBrowser({ stage: 'cleanup', status: 'error', reason: 'vm_stop_failed' });
        if (this.browserProxy) {
          await this.browserProxy.close().catch((err) => logger.error('Browser enclave proxy close failed', err));
          this.browserProxy = undefined;
        }
        throw error;
      }
      this.browserVm = undefined;
      this.browserCreating = undefined;
    }
    if (this.browserProxy) {
      await this.browserProxy.close().catch((err) => logger.error('Browser enclave proxy close failed', err));
      this.browserProxy = undefined;
    }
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
      this.recordBrowser({ stage: 'cleanup', status: 'error', reason: 'server_cleanup_unconfirmed' });
      return;
    }
    if (browserCreationFailed) {
      this.recordBrowser({ stage: 'cleanup', status: 'error', reason: 'vm_cleanup_unconfirmed' });
      return;
    }
    rmSync(metadataPath(this.paths), { force: true });
    stopExpiryWatchdog(this.watchdog);
    this.recordBrowser({ stage: 'cleanup', status: 'complete' });
  }
}

export async function assertServerEnclaveReady(config: WrapperConfig): Promise<void> {
  if (!(await active.get(config.workDir)?.ready(config))) throw new Error('Server enclave is not ready');
}

export async function stopServerEnclave(config: WrapperConfig): Promise<void> {
  await active.get(config.workDir)?.stop();
}
