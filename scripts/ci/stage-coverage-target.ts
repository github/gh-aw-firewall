import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

interface Coverage {
  statements: { pct: number; total: number };
}

const priority = /^src\/(container-(lifecycle|cleanup|startup|stop)|agent-run\.ts|host-iptables-|squid\/|domain-patterns\.ts|cli-workflow\.ts)/;

export function stageCoverageTarget(root: string, output: string): void {
  const summary: Record<string, Coverage> = JSON.parse(
    fs.readFileSync(path.join(root, 'coverage/coverage-summary.json'), 'utf8')
  );
  const files = Object.entries(summary)
    .map(([key, coverage]) => ({ file: path.relative(root, path.resolve(root, key)), coverage }))
    .filter(({ file }) => file.startsWith('src/') && file.endsWith('.ts')
      && !file.includes('/__tests__/') && !/\.(d|test|test-utils)\.ts$/.test(file));
  if (!files.length || files.some(({ coverage }) => {
    const stats = coverage?.statements;
    return !Number.isFinite(stats?.pct) || stats.pct < 0 || stats.pct > 100
      || !Number.isInteger(stats.total) || stats.total < 0;
  })) {
    throw new Error('Missing or invalid source coverage in Jest summary');
  }

  const low = files
    .filter(({ coverage: { statements } }) => statements.total > 0 && statements.pct < 80)
    .sort((a, b) => Number(priority.test(b.file)) - Number(priority.test(a.file))
      || a.coverage.statements.pct - b.coverage.statements.pct || a.file.localeCompare(b.file));
  const target = low.find(({ file }) => {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    return ts.createSourceFile(file, source, ts.ScriptTarget.Latest).statements.some(statement =>
      !ts.isExportDeclaration(statement) && !ts.isImportDeclaration(statement)
      && !ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement)
    );
  });

  fs.mkdirSync(output, { recursive: true });
  const write = (name: string, text: string) =>
    fs.writeFileSync(path.join(output, `${name}.txt`), text.endsWith('\n') ? text : `${text}\n`);
  const test = target?.file.replace(/\.ts$/, '.test.ts');
  write('target-file', target?.file ?? 'NONE');
  write('target-test-file', test ?? 'NONE');
  write('source-content', target ? fs.readFileSync(path.join(root, target.file), 'utf8') : 'NONE');
  write('test-content', test && fs.existsSync(path.join(root, test))
    ? fs.readFileSync(path.join(root, test), 'utf8') : '(test file does not exist yet)');
  write('coverage-md', target ? JSON.stringify(target.coverage) : 'No eligible implementation below 80%.');
  write('low-coverage', low.map(({ file, coverage }) => `${file} — ${coverage.statements.pct}%`).join('\n')
    || 'No files below 80%.');
}

if (require.main === module) {
  stageCoverageTarget(process.cwd(), '/tmp/gh-aw/agent');
}
