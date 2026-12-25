import * as fs from 'fs';
import * as path from 'path';

export const SRC_DIR = path.resolve(__dirname, '../../../src');

export function getAllSourceFiles(dir: string): string[] {
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules') {
      results.push(...getAllSourceFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(fullPath);
    }
  }
  return results;
}

export function isTestFile(filePath: string): boolean {
  const basename = path.basename(filePath);
  return basename.includes('.test.') || basename.includes('.spec.') ||
    basename.includes('test-utils') || basename.includes('test-helpers') ||
    filePath.includes('/test-helpers/');
}
