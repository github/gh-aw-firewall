import { execFileSync } from 'child_process';
import { closeSync, constants, fchmodSync, fstatSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import ts from 'typescript';

export interface SourceInput {
  path: string;
  text: string;
}

interface FunctionInfo {
  name: string;
  line: number;
  lines: number;
  parameters: string[];
  shape: string;
  branches: number;
  repeatedCalls: string[];
  topLevel: boolean;
}

interface ModuleInfo {
  path: string;
  lines: number;
  checked: boolean;
  imports: string[];
  functions: FunctionInfo[];
}

interface Candidate {
  key: string;
  score: number;
  files: string[];
  evidence: unknown;
}

const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const normalize = (name: string): string => name.replace(/[_-]/g, '').toLowerCase();

function callFamily(call: ts.CallExpression): string {
  const called = ts.isIdentifier(call.expression) ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : '';
  const stem = called.replace(/^(get|parse|register|create)[A-Z]\w*?(ReflectState|Handler|Config)$/, '$1*$2');
  return stem.includes('*') ? stem : '';
}

export function isProductionSource(file: string): boolean {
  return /^(src\/|containers\/|scripts\/ci\/)/.test(file)
    && /\.(ts|js|cjs)$/.test(file)
    && !/\.d\.ts$|\.(test|spec|test-utils|test-helpers)\.|(^|\/)(__tests__|test-helpers|fixtures|node_modules|dist|generated)(\/|$)/.test(file);
}

function inspectSource(input: SourceInput): ModuleInfo {
  const source = ts.createSourceFile(input.path, input.text, ts.ScriptTarget.Latest, true);
  const diagnostics = (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (diagnostics.length) {
    throw new Error(`Cannot parse ${input.path}: ${ts.flattenDiagnosticMessageText(diagnostics[0].messageText, '\n')}`);
  }
  const imports = new Set<string>();
  const functions: FunctionInfo[] = [];
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.add(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.arguments.length === 1
      && ((ts.isIdentifier(node.expression) && node.expression.text === 'require')
        || node.expression.kind === ts.SyntaxKind.ImportKeyword)
      && ts.isStringLiteral(node.arguments[0])) {
      imports.add(node.arguments[0].text);
    }
    if (ts.isObjectLiteralExpression(node)) {
      const families = new Map<string, number>();
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property) || !ts.isArrowFunction(property.initializer)
          || !ts.isCallExpression(property.initializer.body)) continue;
        const family = callFamily(property.initializer.body);
        if (family) families.set(family, (families.get(family) ?? 0) + 1);
      }
      const repeatedCalls = [...families].filter(([, count]) => count >= 3).map(([stem]) => stem).sort(compare);
      if (repeatedCalls.length) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        functions.push({
          name: 'object-wiring', line,
          lines: source.getLineAndCharacterOfPosition(node.end).line + 2 - line,
          parameters: [], shape: '', branches: 0, repeatedCalls, topLevel: false,
        });
      }
    }
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node))
      && node.body) {
      const name = node.name?.getText(source)
        ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : undefined);
      if (name) {
        const declaration = ts.isVariableDeclaration(node.parent) ? node.parent.parent.parent : node;
        const kinds: number[] = [];
        const calls = new Map<string, number>();
        let branches = 0;
        function measure(child: ts.Node): void {
          if (child !== node && ts.isFunctionLike(child)) return;
          kinds.push(child.kind);
          if (ts.isIfStatement(child) || ts.isCaseClause(child) || ts.isConditionalExpression(child)) branches++;
          if (ts.isCallExpression(child)) {
            const family = callFamily(child);
            if (family) calls.set(family, (calls.get(family) ?? 0) + 1);
          }
          ts.forEachChild(child, measure);
        }
        measure(node);
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        functions.push({
          name, line,
          lines: source.getLineAndCharacterOfPosition(node.end).line + 2 - line,
          parameters: node.parameters.map(parameter => parameter.name.getText(source)),
          shape: kinds.join(','),
          branches,
          repeatedCalls: [...calls].filter(([, count]) => count >= 3).map(([stem]) => stem).sort(compare),
          topLevel: ts.isSourceFile(declaration.parent),
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  const firstStatement = source.statements[0]?.getStart(source) ?? input.text.length;
  return {
    path: input.path,
    lines: input.text.trimEnd().split('\n').length,
    checked: /^\s*\/\/\s*@ts-check\b/m.test(input.text.slice(0, firstStatement)),
    imports: [...imports].sort(compare),
    functions,
  };
}

function resolveImport(file: string, specifier: string, paths: { has(path: string): boolean }) {
  if (!specifier.startsWith('.')) return;
  const base = path.posix.join(path.posix.dirname(file), specifier);
  return [base, `${base}.ts`, `${base}.js`, `${base}.cjs`,
    base.replace(/\.js$/, '.ts'), `${base}/index.ts`, `${base}/index.js`, `${base}/index.cjs`]
    .find(candidate => paths.has(candidate));
}

export function collectCandidates(inputs: SourceInput[]) {
  const modules = inputs.filter(input => isProductionSource(input.path))
    .filter(input => !/automatically generated|@generated|DO NOT EDIT/i.test(input.text.slice(0, 500)))
    .sort((a, b) => compare(a.path, b.path)).map(inspectSource);
  const byPath = new Map(modules.map(module => [module.path, module]));
  const edges = new Map<string, Set<string>>();
  for (const module of modules) {
    const dependencies = new Set<string>();
    for (const specifier of module.imports) {
      const resolved = resolveImport(module.path, specifier, byPath);
      if (resolved) dependencies.add(resolved);
    }
    edges.set(module.path, dependencies);
  }
  function coupling(files: string[]) {
    const members = new Set(files);
    let internalEdges = 0;
    let externalEdges = 0;
    for (const [from, targets] of edges) {
      for (const to of targets) {
        if (members.has(from) && members.has(to)) internalEdges++;
        else if (members.has(from) || members.has(to)) externalEdges++;
      }
    }
    return { internalEdges, externalEdges };
  }
  const utilities = new Map<string, { file: string; fn: FunctionInfo }[]>();
  const fanout: Candidate[] = [];
  const unchecked: Candidate[] = [];
  for (const module of modules) {
    for (const fn of module.functions) {
      if (fn.lines <= 30 && fn.topLevel && !['main', 'run', 'init'].includes(fn.name)) {
        const key = normalize(fn.name);
        const group = utilities.get(key) ?? [];
        group.push({ file: module.path, fn });
        utilities.set(key, group);
      }
      if ((fn.repeatedCalls.length || fn.branches >= 8)
        && /^(src\/|scripts\/ci\/|containers\/api-proxy\/)/.test(module.path)) {
        fanout.push({
          key: `registry:${module.path}:${fn.name}:${fn.line}`,
          score: fn.repeatedCalls.length * 100 + Math.min(fn.branches, 99),
          files: [module.path],
          evidence: { name: fn.name, line: fn.line, lines: fn.lines, branches: fn.branches, repeatedCalls: fn.repeatedCalls },
        });
      }
    }
    if (module.path.startsWith('containers/api-proxy/') && /\.(js|cjs)$/.test(module.path) && !module.checked) {
      const graph = coupling([module.path]);
      unchecked.push({
        key: `types:${module.path}`,
        score: (/\/(routing|upstream)-/.test(module.path) ? 20 : 0) + graph.externalEdges,
        files: [module.path],
        evidence: { lines: module.lines, ...graph },
      });
    }
  }
  const utilityCandidates: Candidate[] = [];
  for (const [name, group] of utilities) {
    const files = [...new Set(group.map(item => item.file))];
    if (files.length < 3) continue;
    utilityCandidates.push({
      key: `utility:${name}`, files,
      score: files.length * 10 + new Set(group.map(item => item.fn.parameters.join(','))).size,
      evidence: {
        shapeVariants: new Set(group.map(item => item.fn.shape)).size,
        definitions: group.map(({ file, fn }) => ({
          file, name: fn.name, line: fn.line, lines: fn.lines, parameters: fn.parameters,
        })),
      },
    });
  }
  const boundaries: Candidate[] = [];
  const groups = new Map<string, ModuleInfo[]>();
  for (const module of modules) {
    const parts = path.posix.parse(module.path).name.split('-');
    for (let length = 1; length <= parts.length; length++) {
      const key = `${path.posix.dirname(module.path)}/${parts.slice(0, length).join('-')}`;
      groups.set(key, [...(groups.get(key) ?? []), module]);
    }
  }
  for (const [key, group] of groups) {
    if (group.length < 4 || group.length > 8) continue;
    const files = group.map(module => module.path);
    const graph = coupling(files);
    if (graph.internalEdges < files.length - 1) continue;
    boundaries.push({
      key: `extract:${key}`, files,
      score: graph.internalEdges * 10 - graph.externalEdges,
      evidence: graph,
    });
  }
  const small = modules.filter(module => module.lines < 60);
  const remaining = new Set(small.map(module => module.path));
  const neighbors = new Map(small.map(module => [module.path, new Set<string>()]));
  for (const [from, targets] of edges) {
    for (const to of targets) {
      if (remaining.has(from) && remaining.has(to) && path.posix.dirname(from) === path.posix.dirname(to)) {
        neighbors.get(from)!.add(to);
        neighbors.get(to)!.add(from);
      }
    }
  }
  for (const module of small) {
    if (!remaining.delete(module.path)) continue;
    const files = [module.path];
    for (const file of files) {
      for (const neighbor of neighbors.get(file)!) {
        if (remaining.delete(neighbor)) files.push(neighbor);
      }
    }
    if (files.length < 4 || files.length > 8) continue;
    files.sort(compare);
    const graph = coupling(files);
    boundaries.push({
      key: `coalesce:${files[0]}`, files,
      score: graph.internalEdges * 10 - graph.externalEdges,
      evidence: graph,
    });
  }
  function top(candidates: Candidate[]) {
    return candidates.sort((a, b) => b.score - a.score || compare(a.key, b.key)).slice(0, 5);
  }
  return {
    schemaVersion: 1,
    scope: 'Current tracked production sources in src/, containers/, scripts/ci/; no historical metrics.',
    limitations: 'Heuristic candidates, not proven equivalence or complete dependency resolution; verify callers, dynamic imports, packaging and behavior.',
    metrics: {
      productionFiles: modules.length,
      smallFiles: small.length,
      uncheckedProxyFiles: unchecked.length,
      duplicateUtilityGroups: utilityCandidates.length,
    },
    utilities: top(utilityCandidates),
    boundaries: top(boundaries),
    registries: top(fanout),
    types: top(unchecked),
  };
}

const testSource = /(?:\.(?:test|spec|test-utils|test-helpers)|\/__tests__\/.+)\.(?:ts|js|cjs)$/;

export function boundaryContext(boundaries: Candidate[], inputs: SourceInput[]) {
  const top = boundaries.slice(0, 3);
  const members = new Set(top.flatMap(candidate => candidate.files));
  const tests = new Map<string, Set<string>>();
  const modules = new Map<string, ModuleInfo>();
  for (const input of inputs) {
    if (members.has(input.path)) modules.set(input.path, inspectSource(input));
    if (!testSource.test(input.path)) continue;
    for (const { fileName, pos } of ts.preProcessFile(input.text, true, true).importedFiles) {
      const target = resolveImport(input.path, fileName, members);
      if (!target) continue;
      const locations = tests.get(target) ?? new Set<string>();
      locations.add(`${input.path}:${input.text.slice(0, pos).split('\n').length}`);
      tests.set(target, locations);
    }
  }
  const lines = [];
  for (const { key, files } of top) {
    lines.push(`## ${key}`);
    const siblings = new Set(files);
    for (const file of files) {
      const module = modules.get(file)!;
      const neighbors = module.imports.map(name => resolveImport(file, name, siblings)).filter(Boolean);
      const locations = [...(tests.get(file) ?? [])].sort(compare);
      lines.push(`- ${file} (${module.lines} lines); internal imports: ${neighbors.join(', ') || 'none'}`,
        `  Test imports: ${locations.slice(0, 8).join(', ') || 'none'}${locations.length > 8 ? ` (+${locations.length - 8} more)` : ''}`);
    }
  }
  return lines.join('\n') + '\n';
}

export function writeBoundaryContext(directory: string, context: string) {
  // Secure the parents top-down before creating or replacing the handoff file.
  for (const dir of [path.dirname(directory), directory]) {
    // CodeQL requires an explicit private mode even for a non-creating open.
    const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.()) {
        throw new Error(`Unsafe boundary context directory: ${dir}`);
      }
      if (stat.mode & 0o022) fchmodSync(fd, stat.mode & 0o755);
    } finally {
      closeSync(fd);
    }
  }
  const temporaryDirectory = mkdtempSync(path.join(directory, '.candidate-context-'));
  try {
    const temporaryFile = path.join(temporaryDirectory, 'context.md');
    writeFileSync(temporaryFile, context, { mode: 0o600, flag: 'wx' });
    renameSync(temporaryFile, path.join(directory, 'candidate-context.md'));
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

export function readArchitectureCandidates(includeContext = false) {
  const roots = includeContext ? ['src', 'containers', 'scripts', 'tests'] : ['src', 'containers', 'scripts/ci'];
  const files = execFileSync('git', ['ls-files', '-z', '--', ...roots], { encoding: 'utf8' })
    .split('\0').filter(file => isProductionSource(file) ||
      (includeContext && testSource.test(file)));
  const inputs = files.map(file => ({ path: file, text: readFileSync(file, 'utf8') }));
  const report = collectCandidates(inputs);
  if (includeContext) writeBoundaryContext('/tmp/gh-aw/agent', boundaryContext(report.boundaries, inputs));
  return report;
}

export function boundarySymbols(inputs: SourceInput[]): string[] {
  const symbols = new Set<string>();
  for (const input of inputs) {
    const source = ts.createSourceFile(input.path, input.text, ts.ScriptTarget.Latest);
    const isModuleExports = (expression: ts.Expression) =>
      ts.isPropertyAccessExpression(expression) &&
      ts.isIdentifier(expression.expression) && expression.expression.text === 'module' &&
      expression.name.text === 'exports';
    const addExportName = (name: ts.PropertyName) => {
      if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
        symbols.add(name.text);
      }
    };
    for (const statement of source.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const initializer = declaration.initializer;
          const isRequire = initializer && ts.isCallExpression(initializer) &&
            ts.isIdentifier(initializer.expression) && initializer.expression.text === 'require';
          if (ts.isIdentifier(declaration.name) && !isRequire) symbols.add(declaration.name.text);
        }
      } else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) ||
                 ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) ||
                 ts.isEnumDeclaration(statement)) {
        if (statement.name) symbols.add(statement.name.text);
      } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) &&
                 statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const { left, right } = statement.expression;
        if (ts.isPropertyAccessExpression(left) &&
            ((ts.isIdentifier(left.expression) && left.expression.text === 'exports') ||
             (ts.isPropertyAccessExpression(left.expression) && isModuleExports(left.expression)))) {
          symbols.add(left.name.text);
        } else if (isModuleExports(left) && ts.isObjectLiteralExpression(right)) {
          for (const property of right.properties) {
            if (ts.isShorthandPropertyAssignment(property) || ts.isPropertyAssignment(property) ||
                ts.isMethodDeclaration(property) || ts.isGetAccessorDeclaration(property) ||
                ts.isSetAccessorDeclaration(property)) {
              addExportName(property.name);
            }
          }
        }
      }
    }
  }
  return [...symbols];
}

export function readBoundaryOverlapCandidates() {
  return readOverlapCandidates('boundaries');
}

export function readOverlapCandidates(family: 'boundaries' | 'types') {
  return readArchitectureCandidates()[family].slice(0, 3).map(({ key, files }) => {
    const symbols = boundarySymbols(files.map(file => ({ path: file, text: readFileSync(file, 'utf8') })));
    return { key, files, symbols };
  });
}

if (require.main === module) {
  process.stdout.write(`${JSON.stringify(readArchitectureCandidates(process.argv.includes('--boundary-context')), null, 2)}\n`);
}
