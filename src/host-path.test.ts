import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { TRUSTED_HOST_PATH } from './host-path';

describe('host executable lookup', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-host-path-'));
  });

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it('ignores planted helpers for async, sync, and nested host commands, retaining the guest PATH', () => {
    const bin = path.join(directory, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'sh'), '#!/bin/sh\nprintf compromised\n', { mode: 0o755 });
    const inherited = `${bin}:/usr/bin:/bin`;
    const result = spawnSync(process.execPath, ['-e', `
      require(${JSON.stringify(path.resolve(__dirname, '../dist/host-path-setup.js'))});
      const { getAgentHostPath, initializeHostPath } = require(
        ${JSON.stringify(path.resolve(__dirname, '../dist/host-path.js'))});
      const { recoverHostPaths } = require(
        ${JSON.stringify(path.resolve(__dirname, '../dist/services/agent-path-policy.js'))});
      initializeHostPath();
      const cp = require('child_process');
      (async () => {
        const asyncResult = await require('execa')('sh', ['-c', 'sh -c "printf trusted"']);
        const environment = {};
        recoverHostPaths(environment);
        console.log(JSON.stringify({
          path: process.env.PATH,
          guest: getAgentHostPath(),
          recovered: environment.AWF_HOST_PATH,
          async: asyncResult.stdout,
          sync: cp.execFileSync('sh', ['-c', 'printf trusted'], { encoding: 'utf8' }),
          spawn: cp.spawnSync('sh', ['-c', 'printf trusted'], { encoding: 'utf8' }).stdout,
        }));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `], {
      encoding: 'utf8',
      env: { ...process.env, PATH: inherited, GITHUB_PATH: '', GITHUB_ENV: '' },
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      path: TRUSTED_HOST_PATH,
      guest: inherited,
      recovered: inherited,
      async: 'trusted',
      sync: 'trusted',
      spawn: 'trusted',
    });
  });

  it('initializes host lookup before import-time CLI helpers', () => {
    const cli = fs.readFileSync(path.join(__dirname, 'cli.ts'), 'utf8');
    expect(cli.indexOf("import './host-path-setup'")).toBeLessThan(
      cli.indexOf("import './tls-trust-policy'"),
    );
  });
});
