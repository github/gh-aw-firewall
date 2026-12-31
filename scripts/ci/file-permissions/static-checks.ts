import * as fs from 'fs';
import * as path from 'path';
import { getAllSourceFiles, isTestFile, SRC_DIR } from './source-scan';

export interface Finding {
  file: string;
  line: number;
  pattern: string;
  severity: 'error' | 'warning';
  message: string;
}

// ─── Static Analysis ────────────────────────────────────────────────────────

/**
 * Checks that every mkdtempSync call in production code is followed by
 * an explicit chmodSync within 3 lines (to override umask).
 */
export function checkMkdtempSyncChmod(findings: Finding[]): void {
  const sourceFiles = getAllSourceFiles(SRC_DIR);

  for (const filePath of sourceFiles) {
    if (isTestFile(filePath)) continue;

    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes('mkdtempSync')) continue;
      // Skip comments
      if (line.trim().startsWith('//') || line.trim().startsWith('*')) continue;

      // Handle both single-line and multiline assignments:
      //   const dir = fs.mkdtempSync(...)        — single line
      //   const dir =\n  fs.mkdtempSync(...)     — split across lines
      let varName: string | null = null;

      // Try single-line match
      const singleLineMatch = line.match(/(?:const|let|var)\s+(\w+)\s*=\s*(?:fs\.)?mkdtempSync/);
      if (singleLineMatch) {
        varName = singleLineMatch[1];
      } else {
        // Check if mkdtempSync is on a continuation line (look back up to 3 lines for assignment)
        for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
          const prevLine = lines[j];
          const assignMatch = prevLine.match(/(?:const|let|var)\s+(\w+)\s*=\s*$/);
          if (assignMatch) {
            varName = assignMatch[1];
            break;
          }
          // Also match: const dir = \n  something.mkdtempSync
          const trailingAssign = prevLine.match(/(?:const|let|var)\s+(\w+)\s*=\s*\S/);
          if (trailingAssign) break; // assignment completed on that line, not ours
        }
      }

      if (!varName) continue;

      // Look for chmodSync on that variable within the next 5 lines
      let foundChmod = false;
      for (let j = i + 1; j <= i + 5 && j < lines.length; j++) {
        if (lines[j].includes('chmodSync') && lines[j].includes(varName)) {
          foundChmod = true;
          break;
        }
      }

      if (!foundChmod) {
        findings.push({
          file: path.relative(process.cwd(), filePath),
          line: i + 1,
          pattern: 'mkdtempSync-without-chmod',
          severity: 'error',
          message:
            `mkdtempSync result '${varName}' is not followed by chmodSync within 5 lines. ` +
            `Restrictive umask (e.g., 0177) can cause the directory to be created with mode 0600 ` +
            `(missing execute bit), making file creation inside it fail with EACCES.`,
        });
      }
    }
  }
}

/**
 * Checks that mkdirSync calls with explicit mode also have a chmodSync
 * follow-up (since mkdirSync mode is also affected by umask).
 */
export function checkMkdirSyncModeHardening(findings: Finding[]): void {
  const sourceFiles = getAllSourceFiles(SRC_DIR);

  // These files are known to handle chmod correctly via ensureDirectory() or
  // other wrapper patterns that apply chmod internally
  const ALLOWLISTED_PATTERNS = [
    'fs-utils.ts',         // ensureDirectory helper itself
    'log-directory-setup.ts', // uses ensureDirectory with explicit chmod callbacks
  ];

  for (const filePath of sourceFiles) {
    if (isTestFile(filePath)) continue;

    const basename = path.basename(filePath);
    if (ALLOWLISTED_PATTERNS.includes(basename)) continue;

    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Match: mkdirSync(path, { ... mode: 0o700 ... }) where security-relevant mode
      if (!line.includes('mkdirSync')) continue;
      if (line.trim().startsWith('//') || line.trim().startsWith('*')) continue;

      // Only care about calls with explicit restrictive modes (0o700, 0o755)
      const modeMatch = line.match(/mkdirSync\([^)]*mode:\s*(0o7\d{2})/);
      if (!modeMatch) continue;

      // Check if there's a chmodSync for the same path within the next 5 lines
      let foundChmod = false;
      for (let j = i + 1; j <= i + 5 && j < lines.length; j++) {
        if (lines[j].includes('chmodSync')) {
          foundChmod = true;
          break;
        }
      }

      // Also check if the mkdirSync result is guarded (e.g., in config-writer.ts
      // where chmodSync is called for pre-existing dirs in an else branch)
      if (!foundChmod) {
        // Look for chmodSync within 15 lines (to cover if/else patterns)
        for (let j = i + 1; j <= i + 15 && j < lines.length; j++) {
          if (lines[j].includes('chmodSync') && lines[j].includes(modeMatch[1])) {
            foundChmod = true;
            break;
          }
        }
      }

      if (!foundChmod) {
        findings.push({
          file: path.relative(process.cwd(), filePath),
          line: i + 1,
          pattern: 'mkdirSync-mode-without-chmod',
          severity: 'warning',
          message:
            `mkdirSync with mode ${modeMatch[1]} is not followed by a chmodSync. ` +
            `The mode parameter is affected by process umask and may not produce the intended permissions. ` +
            `Consider adding an explicit chmodSync to guarantee the mode.`,
        });
      }
    }
  }
}

/**
 * Checks that writeFileSync into temp directories has appropriate error
 * handling for EACCES (defense-in-depth for environments with restrictive
 * security policies like AppArmor or SELinux).
 */
export function checkWriteFileSyncInTempDirs(findings: Finding[]): void {
  const sourceFiles = getAllSourceFiles(SRC_DIR);

  for (const filePath of sourceFiles) {
    if (isTestFile(filePath)) continue;

    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes('writeFileSync')) continue;
      if (line.trim().startsWith('//') || line.trim().startsWith('*')) continue;

      // Check if the path involves a temp directory pattern
      const isTempPath = line.includes('tmpdir') ||
        line.includes('workDir') ||
        line.includes('/tmp/');
      if (!isTempPath) continue;

      // Check if this writeFileSync is inside a try block (look back 10 lines)
      let insideTry = false;
      for (let j = Math.max(0, i - 10); j < i; j++) {
        if (lines[j].trim().startsWith('try')) {
          insideTry = true;
          break;
        }
      }

      if (!insideTry) {
        findings.push({
          file: path.relative(process.cwd(), filePath),
          line: i + 1,
          pattern: 'writeFileSync-no-try-catch',
          severity: 'warning',
          message:
            `writeFileSync to a temp directory path without try/catch. ` +
            `On runners with restrictive policies, this can crash with EACCES. ` +
            `Consider wrapping in try/catch with a diagnostic fallback.`,
        });
      }
    }
  }
}

/**
 * Checks that cleanup/preservation file operations (rmSync, renameSync, readdirSync,
 * copyFileSync, chmodSync via execa, chownSync) are wrapped in try/catch with
 * EACCES-aware error handling.
 *
 * These operations are especially vulnerable because they operate on directories
 * that may have been created by Docker containers running as different UIDs (root,
 * proxy UID 13, remapped rootless UIDs).
 */
export function checkCleanupOperationsErrorHandling(findings: Finding[], sourceDir = SRC_DIR): void {
  const CLEANUP_FILES = [
    'artifact-preservation.ts',
    'artifact-enclave-handoff.ts',
    'artifact-public-permissions.ts',
    'artifact-permissions.ts',
    'container-cleanup.ts',
    'container-stop.ts',
    'ssl-key-storage.ts',
    'ssl-bump.ts',
    'chroot-home-setup.ts',
    'log-directory-setup.ts',
    'diagnostic-collector.ts',
  ];

  const DANGEROUS_OPS = [
    'rmSync', 'rmdirSync', 'unlinkSync', 'renameSync',
    'readdirSync', 'copyFileSync', 'chownSync', 'chmodSync',
    'openSync', 'writeSync',
  ];

  const sourceFiles = getAllSourceFiles(sourceDir);

  for (const filePath of sourceFiles) {
    if (isTestFile(filePath)) continue;

    const basename = path.basename(filePath);
    if (!CLEANUP_FILES.includes(basename) &&
        !path.relative(sourceDir, filePath).startsWith(`artifact-preservation${path.sep}`) &&
        !path.relative(sourceDir, filePath).startsWith(`log-directories${path.sep}`)) continue;

    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim().startsWith('//') || line.trim().startsWith('*')) continue;

      const matchedOp = DANGEROUS_OPS.find(op => line.includes(`fs.${op}`) || line.includes(`.${op}(`));
      if (!matchedOp) continue;

      // Check if inside a try block (look back up to 20 lines for cleanup files)
      let insideTry = false;
      let braceDepth = 0;
      for (let j = i; j >= Math.max(0, i - 20); j--) {
        const checkLine = lines[j];
        braceDepth += (checkLine.match(/\}/g) || []).length;
        braceDepth -= (checkLine.match(/\{/g) || []).length;
        if (checkLine.trim().match(/^\s*try\s*\{?/) && braceDepth <= 0) {
          insideTry = true;
          break;
        }
      }

      if (!insideTry) {
        findings.push({
          file: path.relative(process.cwd(), filePath),
          line: i + 1,
          pattern: 'cleanup-op-unguarded',
          severity: 'warning',
          message:
            `Cleanup file operation 'fs.${matchedOp}' is not inside a try/catch block. ` +
            `Cleanup operations handle files/dirs that may be owned by Docker containers ` +
            `(root, UID 13, remapped UIDs) and can fail with EACCES/EPERM. ` +
            `Wrap in try/catch for resilience.`,
        });
      }
    }
  }
}

/**
 * Checks that execa.sync('chmod', ...) calls in cleanup code handle failures
 * gracefully (i.e., are inside try/catch or use reject:false).
 */
export function checkExecaChmodErrorHandling(findings: Finding[]): void {
  const sourceFiles = getAllSourceFiles(SRC_DIR);

  for (const filePath of sourceFiles) {
    if (isTestFile(filePath)) continue;

    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim().startsWith('//') || line.trim().startsWith('*')) continue;

      // Match execa.sync('chmod', ...) or execa.sync('chown', ...)
      if (!line.match(/execa\.sync\(\s*['"`](chmod|chown)['"`]/)) continue;

      // Check for reject:false in the same line or next few lines
      let hasRejectFalse = false;
      let insideTry = false;

      for (let j = i; j <= i + 3 && j < lines.length; j++) {
        if (lines[j].includes('reject: false') || lines[j].includes('reject:false')) {
          hasRejectFalse = true;
          break;
        }
      }

      // Check if inside try block
      for (let j = i; j >= Math.max(0, i - 15); j--) {
        if (lines[j].trim().match(/^\s*try\s*\{?/)) {
          insideTry = true;
          break;
        }
      }

      if (!hasRejectFalse && !insideTry) {
        findings.push({
          file: path.relative(process.cwd(), filePath),
          line: i + 1,
          pattern: 'execa-chmod-unguarded',
          severity: 'warning',
          message:
            `execa.sync chmod/chown without try/catch or reject:false. ` +
            `On rootless Docker or cross-UID cleanup, these operations can fail. ` +
            `Use try/catch or { reject: false } to prevent cleanup crashes.`,
        });
      }
    }
  }
}
