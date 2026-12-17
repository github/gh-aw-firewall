import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getRealUserHome } from './host-identity';

const actualFs = jest.requireActual<typeof import('fs')>('fs');

export function createWorkdirSetupFixture({ cleanupChrootHome = true } = {}) {
  let tempDir = '';

  const buildConfig = (overrides: Record<string, unknown> = {}) => ({
    workDir: tempDir,
    sslBump: false,
    allowedDomains: [] as string[],
    agentCommand: 'echo test',
    logLevel: 'info' as const,
    keepContainers: false,
    buildLocal: false,
    imageRegistry: 'ghcr.io/github/gh-aw-firewall',
    imageTag: 'latest',
    ...overrides,
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdir-setup-test-'));
    jest.clearAllMocks();
    (fs.chownSync as unknown as jest.Mock).mockImplementation(() => undefined);
    (fs.fchownSync as jest.Mock).mockReset();
    // Restore passthroughs because clearAllMocks doesn't reset implementations.
    (fs.chmodSync as jest.Mock).mockImplementation(actualFs.chmodSync);
    (fs.mkdirSync as jest.Mock).mockImplementation(actualFs.mkdirSync);
    (fs.accessSync as jest.Mock).mockImplementation(actualFs.accessSync);
    (getRealUserHome as jest.Mock).mockReturnValue(tempDir);
  });

  afterEach(() => {
    if (!tempDir) {
      return;
    }

    fs.rmSync(tempDir, { recursive: true, force: true });
    if (cleanupChrootHome) {
      fs.rmSync(`${tempDir}-chroot-home`, { recursive: true, force: true });
    }
  });

  return {
    buildConfig,
    get tempDir() {
      return tempDir;
    },
  };
}
