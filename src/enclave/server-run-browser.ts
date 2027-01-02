import { createHash } from 'crypto';
import { once } from 'events';
import { writeFileSync } from 'fs';
import type { Server } from 'http';
import { join } from 'path';
import type { Writable } from 'stream';
import { setTimeout as sleep } from 'timers/promises';
import { logger } from '../logger';
import type { WrapperConfig } from '../types';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';
import type { EnclavePaths } from './paths';
import { BrowserControlBroker, browserControlListener } from './browser-control-listener';
import { BrowserForwardProxy } from './browser-proxy';
import { HttpReceiptSigner } from './http-receipt';
import { startBrowserVm } from './server-cloud-hypervisor';
import { BROWSER_HOST_PROXY_VSOCK_PORT, stageBrowserImage } from './server-oci';
import type { ServerHttpConnectResult } from './server-http';
import { HOST_EXECUTOR_AUDIT_FILENAME, preserveHostExecutorAudit } from './server-run-audit';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createProtectedAuditLog } = require('../../containers/bounded-execution/protected-audit');

export function deriveBrowserRunId(runId: string): string {
  return createHash('sha256').update(`browser:${runId}`, 'utf8').digest('hex').slice(0, 32);
}

interface BrowserStartup {
  prepare(image: string): Promise<void>;
  docker(args: string[], output?: Writable): Promise<string>;
  labels: string[];
  writeMetadata(metadata: {
    browserRunId: string;
    hostExecutorAuditLogPath: string;
    browserAuditLogPath: string;
    browserReceiptPublicKeyPath?: string;
  }): void;
  stop(): void;
}

export class BrowserRunState {
  readonly metadata: { browserRunId: string; hostExecutorAuditLogPath: string };
  private browserVm?: Awaited<ReturnType<typeof startBrowserVm>>;
  private browserCreating?: Promise<Awaited<ReturnType<typeof startBrowserVm>>>;
  private browserProxy?: BrowserForwardProxy;
  private browserBroker?: BrowserControlBroker;
  private browserSocket?: Server;
  private browserAudit?: { lifecycle(event: string, detail: object): void; close(): void };
  private browserEvents = 0;
  private browserStartupStage: 'vm_boot' | 'vm_readiness' = 'vm_boot';
  private startupFailed = false;
  private stopping = false;

  constructor(
    private readonly config: WrapperConfig,
    private readonly paths: EnclavePaths,
    private readonly server: EnclaveServerExecutorConfig,
    private readonly runId: string,
    private readonly expiresAt: number,
    private readonly checkActive: () => void,
  ) {
    this.metadata = {
      browserRunId: deriveBrowserRunId(runId),
      hostExecutorAuditLogPath: join(paths.auditDir, HOST_EXECUTOR_AUDIT_FILENAME),
    };
  }

  private recordBrowser(detail: object): void {
    this.browserAudit?.lifecycle('browser', { browserRunId: this.metadata.browserRunId, ...detail });
  }

  async start(transport: (ms: number) => ServerHttpConnectResult, startup: BrowserStartup): Promise<void> {
    this.browserAudit = createProtectedAuditLog(this.paths.auditDir, HOST_EXECUTOR_AUDIT_FILENAME);
    try {
      this.recordBrowser({ stage: 'vm_boot', status: 'started' });
      await this.startBrowser(startup, transport);
      this.recordBrowser({ stage: 'vm_readiness', status: 'ready' });
    } catch (error) {
      this.startupFailed = true;
      this.recordBrowser({
        stage: this.browserStartupStage, status: 'error',
        reason: Date.now() >= this.expiresAt ? 'ttl' :
          error instanceof Error && error.message.includes('timed out') ? 'timeout' : 'startup_failed',
      });
      throw error;
    }
  }

  private async stageBrowserVmImage(startup: BrowserStartup, destination: string): Promise<void> {
    const browser = this.server.browser;
    if (!browser) throw new Error('Browser enclave configuration is missing');
    this.checkActive();
    await startup.prepare(browser.image);
    await stageBrowserImage(
      browser, this.server.port, destination, startup.docker, this.expiresAt, startup.labels,
    );
    this.checkActive();
  }

  private async startBrowser(
    startup: BrowserStartup,
    serverTransport: (ms: number) => ServerHttpConnectResult,
  ): Promise<void> {
    const browser = this.server.browser;
    if (!browser) throw new Error('Browser enclave configuration is missing');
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
      this.metadata.browserRunId,
      destination => this.stageBrowserVmImage(startup, destination),
      this.checkActive,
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
      startup.stop();
      throw new Error('Browser enclave expired during startup');
    }
    startup.writeMetadata({
      ...this.metadata,
      browserAuditLogPath: auditLogPath,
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

  async ready(): Promise<boolean> {
    if (!this.browserSocket?.listening || !this.browserBroker) return false;
    const browserHealthy = await this.browserBroker.healthy();
    this.checkActive();
    return browserHealthy && this.browserSocket.listening;
  }

  finishAudit(): void {
    try {
      this.browserAudit?.close();
    } catch (error) {
      logger.error('Failed to close browser host audit', error);
    }
    if (this.startupFailed) {
      try {
        preserveHostExecutorAudit(this.config, this.metadata.hostExecutorAuditLogPath);
      } catch (error) {
        logger.error('Failed to preserve browser host audit artifact', error);
      }
    }
  }

  recordCleanup(reason?: 'server_cleanup_unconfirmed' | 'vm_cleanup_unconfirmed'): void {
    this.recordBrowser({ stage: 'cleanup', status: reason ? 'error' : 'complete', ...(reason && { reason }) });
  }

  closeListener(): void {
    this.stopping = true;
    const interrupted = this.browserProxy?.getActiveAction();
    this.recordBrowser({ stage: 'cleanup', status: 'started', ...interrupted,
      ...(interrupted && { reason: Date.now() >= this.expiresAt ? 'ttl' : 'shutdown' }) });
    if (this.browserSocket?.listening) this.browserSocket.close();
    this.browserSocket?.closeAllConnections();
  }

  async stop(): Promise<boolean> {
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
    try {
      if (browserVm) {
        await browserVm.stop();
        this.browserVm = undefined;
        this.browserCreating = undefined;
      }
      return !browserCreationFailed;
    } catch (error) {
      this.recordBrowser({ stage: 'cleanup', status: 'error', reason: 'vm_stop_failed' });
      throw error;
    } finally {
      if (this.browserProxy) {
        await this.browserProxy.close().catch((err) => logger.error('Browser enclave proxy close failed', err));
        this.browserProxy = undefined;
      }
    }
  }
}
