import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isAgentRuntimeOutcomeProtected } from '../agent-runtime-start';

describe('isAgentRuntimeOutcomeProtected', () => {
  it.each([
    ['/tmp/gh-aw:/alias:rw', false],
    ['/tmp/gh-aw:/alias:ro,z', true],
    ['/tmp/gh-aw:/host/tmp/gh-aw:rw', true],
    ['/tmp/gh-aw/sandbox/firewall/logs/api-proxy-logs/agent-runtime:/alias:rw', false],
  ] as const)('checks custom mount %s against the masked log root', (mount, expected) => {
    expect(isAgentRuntimeOutcomeProtected({
      workDir: '/work',
      proxyLogsDir: '/tmp/gh-aw/sandbox/firewall/logs',
      volumeMounts: [mount],
    }, {}, '/workspace')).toBe(expected);
  });

  it('resolves symlinked ancestors of missing logs without matching sibling prefixes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-protection-'));
    try {
      const workspace = path.join(root, 'workspace');
      fs.mkdirSync(workspace);
      fs.symlinkSync(workspace, path.join(root, 'alias'));
      const protectedUnder = (dir: string) => isAgentRuntimeOutcomeProtected({
        workDir: path.join(root, 'work'),
        proxyLogsDir: path.join(root, dir, 'logs'),
      }, { GITHUB_WORKSPACE: workspace });

      expect(protectedUnder('alias')).toBe(false);
      expect(protectedUnder('workspace-other')).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
