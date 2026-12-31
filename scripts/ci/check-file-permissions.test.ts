import * as fs from 'fs';
import { useTempDir } from '../../src/test-helpers/docker-test-fixtures.test-utils';
import * as path from 'path';
import { checkCleanupOperationsErrorHandling } from './check-file-permissions';
import { getAllSourceFiles, SRC_DIR } from './file-permissions/source-scan';

it('discovers production TypeScript files from the repository source root', () => {
  expect(getAllSourceFiles(SRC_DIR)).toContain(path.resolve(__dirname, '../../src/cli.ts'));
});

describe('cleanup operation checks', () => {
  const { getDir } = useTempDir('awf-cleanup-check-', null);

  it('checks artifact preservation modules and existing cleanup files, but not unrelated or test files', () => {
    const sourceDir = getDir();
    const artifactDir = path.join(sourceDir, 'artifact-preservation');
    fs.mkdirSync(artifactDir);
    for (const file of ['audit.ts', 'directory-preserve.ts', 'ignored.test.ts']) {
      fs.writeFileSync(path.join(artifactDir, file), 'fs.readdirSync(dir);\n');
    }
    fs.writeFileSync(path.join(artifactDir, 'guarded.ts'), 'try {\n  fs.renameSync(a, b);\n} catch {}\n');
    fs.writeFileSync(path.join(sourceDir, 'artifact-preservation.ts'), 'fs.rmSync(dir);\n');
    fs.writeFileSync(path.join(sourceDir, 'unrelated.ts'), 'fs.readdirSync(dir);\n');
    fs.mkdirSync(path.join(sourceDir, 'artifact-preservation-extra'));
    fs.writeFileSync(path.join(sourceDir, 'artifact-preservation-extra', 'unrelated.ts'), 'fs.readdirSync(dir);\n');

    const findings: Parameters<typeof checkCleanupOperationsErrorHandling>[0] = [];
    checkCleanupOperationsErrorHandling(findings, sourceDir);

    expect(findings.map(f => path.relative(sourceDir, path.resolve(f.file))).sort()).toEqual([
      'artifact-preservation.ts',
      path.join('artifact-preservation', 'audit.ts'),
      path.join('artifact-preservation', 'directory-preserve.ts'),
    ].sort());
    expect(findings.every(f => f.pattern === 'cleanup-op-unguarded')).toBe(true);
  });

  it('checks log-directory modules, including nested files, but not guarded, test, or similarly named files', () => {
    const sourceDir = getDir();
    const logDir = path.join(sourceDir, 'log-directories');
    fs.mkdirSync(path.join(logDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(logDir, 'host-owned.ts'), 'fs.chownSync(dir, uid, gid);\n');
    fs.writeFileSync(path.join(logDir, 'nested', 'mcp-logs.ts'), 'fs.readdirSync(dir);\n');
    fs.writeFileSync(path.join(logDir, 'guarded.ts'), 'try {\n  fs.chmodSync(dir, mode);\n} catch {}\n');
    fs.writeFileSync(path.join(logDir, 'ignored.test.ts'), 'fs.chownSync(dir, uid, gid);\n');
    fs.mkdirSync(path.join(sourceDir, 'log-directories-extra'));
    fs.writeFileSync(path.join(sourceDir, 'log-directories-extra', 'unrelated.ts'), 'fs.chownSync(dir, uid, gid);\n');

    const findings: Parameters<typeof checkCleanupOperationsErrorHandling>[0] = [];
    checkCleanupOperationsErrorHandling(findings, sourceDir);

    expect(findings.map(f => path.relative(sourceDir, path.resolve(f.file))).sort()).toEqual([
      path.join('log-directories', 'host-owned.ts'),
      path.join('log-directories', 'nested', 'mcp-logs.ts'),
    ].sort());
    expect(findings.every(f => f.pattern === 'cleanup-op-unguarded')).toBe(true);
  });
});
