import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { join } from 'path';
import { generateEnclaveRunId, resolveEnclavePaths } from '../../src/enclave/paths';
import { startServerEnclave, stopServerEnclave } from '../../src/enclave/server-lifecycle';
import { normalizeEnclavesConfig } from '../../src/parsers/enclave-parser';
import type { WrapperConfig } from '../../src/types';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createServerHandler } = require('../../containers/enclave/mcp-server/server-http');

// KVM acceptance uses the compiled CLI and a purpose-built OCI fixture in
// enclave-server-kvm.cjs, not Docker's container inspection API.
const acceptance = process.env.AWF_SERVER_ACCEPTANCE === 'docker' ? test : test.skip;

acceptance('server enclave keeps state, publishes no port and expires without a client call', async () => {
  const image = 'docker.io/traefik/whoami@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44';
  const config = {
    workDir: fs.mkdtempSync('/tmp/awf-server-'),
    enclaves: normalizeEnclavesConfig([{
      server: { image, runtime: 'docker', port: 80, healthcheck: '/health' },
      timeout: 10,
    }]),
  } as WrapperConfig;
  const paths = resolveEnclavePaths(config.workDir);
  const runId = generateEnclaveRunId();
  const list = () => execFileSync('docker', ['ps', '-aq', '--filter', `label=awf.enclave.run=${runId}`], { encoding: 'utf8' }).trim();
  fs.mkdirSync(paths.root, { mode: 0o700 });
  fs.writeFileSync(paths.runIdPath, runId);
  const handler = createServerHandler(join(paths.hostExecutorDir, 'http.sock'));
  try {
    await startServerEnclave(config, paths);
    const [container] = JSON.parse(execFileSync('docker', ['inspect', list()], { encoding: 'utf8' }));
    expect(container.HostConfig.NetworkMode).toBe('none');
    expect(container.NetworkSettings.Ports).toEqual({});
    expect(container.HostConfig.ReadonlyRootfs).toBe(true);
    expect(container.Mounts.map((mount: { Source: string }) => mount.Source)).toEqual(['/usr/bin/busybox']);
    const first = await handler.handle({ path: '/health' });
    expect(first.structuredContent.status).toBe(200);
    await handler.handle({ path: '/health', method: 'POST', body: '503' });
    const second = await handler.handle({ path: '/health' });
    expect(second.structuredContent.status).toBe(503);
    const raw = await handler.handle({ path: '/./health', rawPath: true });
    expect(raw.structuredContent).toMatchObject({ status: 307, headers: { location: '/health' } });
    await new Promise(resolve => setTimeout(resolve, 11_000));
    expect(list()).toBe('');
    expect((await handler.handle({ path: '/' })).isError).toBe(true);
  } finally {
    handler.close();
    await stopServerEnclave(config);
    fs.rmSync(paths.root, { recursive: true });
    fs.rmdirSync(config.workDir);
  }
});
