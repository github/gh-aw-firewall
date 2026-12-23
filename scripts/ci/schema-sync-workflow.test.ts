import * as fs from 'fs';
import * as path from 'path';

const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
const sourcePath = path.join(workflowsDir, 'schema-sync.md');
const lockPath = path.join(workflowsDir, 'schema-sync.lock.yml');

describe('schema sync workflow prompt', () => {
  it('uses the stable default sandbox runtime', () => {
    const source = fs.readFileSync(sourcePath, 'utf-8');
    const lock = fs.readFileSync(lockPath, 'utf-8');

    expect(source).not.toMatch(/runtime:\s*['"]?cloud-hypervisor/);
    expect(lock).toContain('GH_AW_INFO_AGENT_RUNTIME: ""');
    expect(lock).not.toMatch(/cloud[-_]?hypervisor/i);
  });

  it('routes both no-change cases through the same direct noop MCP call', () => {
    const source = fs.readFileSync(sourcePath, 'utf-8');

    expect(source).toContain('If no relevant commits are found, skip to step 5');
    expect(source).toMatch(/no relevant commits or no schema\/spec updates were needed,\s+directly invoke the `safeoutputs\.noop` MCP tool/);
    expect(source).toMatch(/Do not\s+simulate this safe\s+output with `bash`, `printf`, or a final text response\./);
  });

  it('ends successful runs without a placeholder incomplete report', () => {
    const source = fs.readFileSync(sourcePath, 'utf-8');

    expect(source).toMatch(/### 5\. Save state[\s\S]+### 6\. Choose exactly one terminal safe output/);
    expect(source).toContain('`safeoutputs.create_pull_request`');
    expect(source).toContain('After either success call, stop immediately');
    expect(source).toMatch(/`safeoutputs\.report_incomplete` only for a genuine blocker/);
    expect(source).toContain('Never call it as a placeholder');
  });

  it('stores the sync watermark in durable repo memory', () => {
    const source = fs.readFileSync(sourcePath, 'utf-8');
    const lock = fs.readFileSync(lockPath, 'utf-8');

    expect(source).toMatch(/repo-memory:\s+branch-name: memory\/schema-sync/);
    expect(source).toContain('/tmp/gh-aw/repo-memory/default/schema-sync-state.json');
    expect(source).toContain('expected cold start; do not report it with');
    expect(source).not.toContain('cache-memory:');
    expect(lock).toContain('push_repo_memory:');
    expect(lock).toContain('BRANCH_NAME: "memory/schema-sync"');
  });
});
