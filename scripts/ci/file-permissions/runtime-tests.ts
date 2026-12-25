import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export interface RuntimeTestResult {
  name: string;
  passed: boolean;
  message: string;
}

/**
 * Verifies that mkdtempSync + chmodSync produces a directory we can actually
 * write files into, even under a restrictive umask.
 */
export function testMkdtempWithRestrictiveUmask(): RuntimeTestResult {
  const oldUmask = process.umask(0o177); // Most restrictive common umask
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-perm-check-'));
    const rawStat = fs.statSync(dir);
    const rawMode = rawStat.mode & 0o7777;

    // Without chmod, this would be 0o600 (umask 0177 applied to 0777)
    fs.chmodSync(dir, 0o700);

    const fixedStat = fs.statSync(dir);
    const fixedMode = fixedStat.mode & 0o7777;

    // Verify we can create a file inside
    const testFile = path.join(dir, 'test');
    fs.writeFileSync(testFile, 'test', { mode: 0o644 });
    fs.unlinkSync(testFile);
    fs.rmdirSync(dir);

    return {
      name: 'mkdtempSync-with-chmod-under-restrictive-umask',
      passed: true,
      message: `Dir created with mode ${rawMode.toString(8)}, fixed to ${fixedMode.toString(8)}, file write succeeded`,
    };
  } catch (err: unknown) {
    return {
      name: 'mkdtempSync-with-chmod-under-restrictive-umask',
      passed: false,
      message: `Failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    process.umask(oldUmask);
  }
}

/**
 * Demonstrates the failure mode: mkdtempSync WITHOUT chmod under restrictive
 * umask should fail to allow file creation on Linux.
 */
export function testMkdtempWithoutChmodFails(): RuntimeTestResult {
  const oldUmask = process.umask(0o177);
  let dir = '';
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-perm-check-nochmod-'));
    const stat = fs.statSync(dir);
    const mode = stat.mode & 0o7777;

    // Try to write — this should fail with EACCES under mode 0600
    const testFile = path.join(dir, 'test');
    try {
      fs.writeFileSync(testFile, 'test', { mode: 0o600 });
      // If it succeeds, the OS/filesystem ignores directory execute bit for owner
      fs.unlinkSync(testFile);

      // On Linux, this MUST fail — if it doesn't, the umask isn't being applied
      // and our chmod fix has no testable effect on this environment.
      if (os.platform() === 'linux') {
        return {
          name: 'mkdtempSync-without-chmod-fails (umask enforcement)',
          passed: false,
          message:
            `Dir mode=${mode.toString(8)} but file write succeeded on Linux. ` +
            `Expected EACCES — the runner environment does not enforce directory execute bits, ` +
            `so permission bugs cannot be caught here.`,
        };
      }

      // macOS and other platforms may allow this (owner bypass)
      return {
        name: 'mkdtempSync-without-chmod-fails (umask enforcement)',
        passed: true,
        message: `Dir mode=${mode.toString(8)}. OS allows file creation regardless (expected on ${os.platform()}); chmod is still needed for Linux runners.`,
      };
    } catch (writeErr: unknown) {
      if (writeErr && typeof writeErr === 'object' && 'code' in writeErr && writeErr.code === 'EACCES') {
        return {
          name: 'mkdtempSync-without-chmod-fails (umask enforcement)',
          passed: true,
          message: `Confirmed: dir mode=${mode.toString(8)}, file write correctly fails with EACCES. This validates that chmod is required.`,
        };
      }
      throw writeErr;
    }
  } catch (err: unknown) {
    return {
      name: 'mkdtempSync-without-chmod-fails (umask enforcement)',
      passed: false,
      message: `Unexpected error: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    process.umask(oldUmask);
    if (dir) {
      try { fs.rmdirSync(dir); } catch { /* best effort */ }
    }
  }
}

/**
 * Verifies that mkdirSync with mode + chmodSync produces correct permissions.
 */
export function testMkdirSyncModeWithChmod(): RuntimeTestResult {
  const oldUmask = process.umask(0o177);
  const dir = path.join(os.tmpdir(), `awf-perm-check-mkdir-${Date.now()}`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const rawStat = fs.statSync(dir);
    const rawMode = rawStat.mode & 0o7777;

    fs.chmodSync(dir, 0o700);
    const fixedStat = fs.statSync(dir);
    const fixedMode = fixedStat.mode & 0o7777;

    // Verify writable
    const testFile = path.join(dir, 'test');
    fs.writeFileSync(testFile, 'test', { mode: 0o600 });
    fs.unlinkSync(testFile);
    fs.rmdirSync(dir);

    return {
      name: 'mkdirSync-mode-with-chmod-under-restrictive-umask',
      passed: true,
      message: `Created with mode=${rawMode.toString(8)}, fixed to ${fixedMode.toString(8)}, write succeeded`,
    };
  } catch (err: unknown) {
    return {
      name: 'mkdirSync-mode-with-chmod-under-restrictive-umask',
      passed: false,
      message: `Failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    process.umask(oldUmask);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
  }
}

/**
 * Verifies the actual hosts-file.ts generateHostsFileMount pattern works.
 */
export function testHostsFileMountPattern(): RuntimeTestResult {
  const oldUmask = process.umask(0o177);
  let workDir = '';
  try {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-perm-hostsfile-'));
    fs.chmodSync(workDir, 0o700);

    // Replicate the exact hosts-file.ts pattern
    const chrootHostsDir = fs.mkdtempSync(path.join(workDir, 'chroot-'));
    fs.chmodSync(chrootHostsDir, 0o700);
    const chrootHostsPath = path.join(chrootHostsDir, 'hosts');
    fs.writeFileSync(chrootHostsPath, '127.0.0.1 localhost\n', { mode: 0o644 });

    const content = fs.readFileSync(chrootHostsPath, 'utf-8');
    if (!content.includes('localhost')) {
      throw new Error('hosts file content verification failed');
    }

    return {
      name: 'hosts-file-mount-pattern',
      passed: true,
      message: 'mkdtempSync + chmodSync + writeFileSync pattern works correctly under restrictive umask',
    };
  } catch (err: unknown) {
    return {
      name: 'hosts-file-mount-pattern',
      passed: false,
      message: `Failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    process.umask(oldUmask);
    if (workDir) {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* */ }
    }
  }
}

/**
 * Verifies that nested directory creation (workDir > subdir > file) works
 * under restrictive umask with proper chmod at each level.
 */
export function testNestedDirectoryPermissions(): RuntimeTestResult {
  const oldUmask = process.umask(0o177);
  let baseDir = '';
  try {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-perm-nested-'));
    fs.chmodSync(baseDir, 0o700);

    // Level 1: mkdir with mode
    const level1 = path.join(baseDir, 'level1');
    fs.mkdirSync(level1, { mode: 0o755 });
    fs.chmodSync(level1, 0o755);

    // Level 2: mkdtemp inside level1
    const level2 = fs.mkdtempSync(path.join(level1, 'sub-'));
    fs.chmodSync(level2, 0o700);

    // Write file at level 2
    const filePath = path.join(level2, 'data.txt');
    fs.writeFileSync(filePath, 'nested test', { mode: 0o644 });
    const content = fs.readFileSync(filePath, 'utf-8');

    if (content !== 'nested test') {
      throw new Error('Content mismatch');
    }

    return {
      name: 'nested-directory-permissions',
      passed: true,
      message: 'Three-level nested directory creation with chmod works under restrictive umask',
    };
  } catch (err: unknown) {
    return {
      name: 'nested-directory-permissions',
      passed: false,
      message: `Failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    process.umask(oldUmask);
    if (baseDir) {
      try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch { /* */ }
    }
  }
}

/**
 * Simulates the cleanup artifact preservation pattern:
 * Create dirs as different effective mode, then verify rename/readdir/chmod
 * operations succeed or fail gracefully.
 */
export function testCleanupRenamePattern(): RuntimeTestResult {
  const oldUmask = process.umask(0o177);
  let workDir = '';
  try {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-perm-cleanup-'));
    fs.chmodSync(workDir, 0o700);

    // Create subdirs simulating agent-logs, squid-logs, audit
    const agentLogs = path.join(workDir, 'agent-logs');
    fs.mkdirSync(agentLogs);
    fs.chmodSync(agentLogs, 0o755);
    fs.writeFileSync(path.join(agentLogs, 'test.log'), 'log data', { mode: 0o644 });

    const squidLogs = path.join(workDir, 'squid-logs');
    fs.mkdirSync(squidLogs);
    fs.chmodSync(squidLogs, 0o755);
    fs.writeFileSync(path.join(squidLogs, 'access.log'), 'squid data', { mode: 0o644 });

    // Test renameSync (artifact preservation pattern)
    const dest = path.join(os.tmpdir(), `awf-perm-cleanup-dest-${Date.now()}`);
    fs.renameSync(agentLogs, dest);

    // Test readdirSync on the destination
    const files = fs.readdirSync(dest);
    if (!files.includes('test.log')) {
      throw new Error('readdirSync after rename failed to list files');
    }

    // Test rmSync (workDir removal pattern)
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });

    return {
      name: 'cleanup-rename-readdir-rm-pattern',
      passed: true,
      message: 'Artifact preservation (rename + readdir + rmSync) works under restrictive umask',
    };
  } catch (err: unknown) {
    return {
      name: 'cleanup-rename-readdir-rm-pattern',
      passed: false,
      message: `Failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    process.umask(oldUmask);
    if (workDir) {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* */ }
    }
  }
}

/**
 * Tests the chmod-repair-retry pattern used in removeWorkDirectories():
 * When rmSync fails on a restricted directory, chmod to fix permissions
 * then retry. This validates the local repair logic (not the Docker-based
 * fixArtifactPermissionsForRootless which requires a real Docker daemon).
 */
export function testChmodRepairRetryPattern(): RuntimeTestResult {
  let testDir = '';
  try {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-perm-repair-'));
    fs.chmodSync(testDir, 0o700);

    // Create a subdirectory, write a file, then restrict permissions
    const restrictedDir = path.join(testDir, 'restricted');
    fs.mkdirSync(restrictedDir);
    fs.chmodSync(restrictedDir, 0o755);
    fs.writeFileSync(path.join(restrictedDir, 'file.txt'), 'data', { mode: 0o644 });
    // Now remove write permission (simulates root-owned dir after container exit)
    fs.chmodSync(restrictedDir, 0o555);

    // Attempt removal — may fail with EACCES/EPERM/ENOTEMPTY
    try {
      fs.rmSync(restrictedDir, { recursive: true, force: true });
      return {
        name: 'chmod-repair-retry-pattern',
        passed: true,
        message: 'rmSync with force:true succeeded on restricted directory (OS owner bypass)',
      };
    } catch (err: unknown) {
      const code = err && typeof err === 'object' && 'code' in err ? (err as any).code : 'unknown';
      if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTEMPTY') {
        // This is the repair pattern from removeWorkDirectories():
        // chmod to restore permissions, then retry removal
        fs.chmodSync(restrictedDir, 0o755);
        fs.rmSync(restrictedDir, { recursive: true, force: true });
        return {
          name: 'chmod-repair-retry-pattern',
          passed: true,
          message: `rmSync fails with ${code} on restricted dir; chmod(0755) + retry succeeds`,
        };
      }
      throw err;
    }
  } catch (err: unknown) {
    return {
      name: 'chmod-repair-retry-pattern',
      passed: false,
      message: `Failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (testDir) {
      try {
        // Ensure cleanup
        for (const entry of fs.readdirSync(testDir)) {
          const p = path.join(testDir, entry);
          try { fs.chmodSync(p, 0o755); } catch { /* */ }
        }
        fs.rmSync(testDir, { recursive: true, force: true });
      } catch { /* */ }
    }
  }
}

/**
 * Verifies the chroot-home-setup prepareChrootHomeMountpoint pattern:
 * mkdirSync + chownSync + chmodSync in a loop.
 */
export function testChrootHomeMountpointPattern(): RuntimeTestResult {
  const oldUmask = process.umask(0o177);
  let baseDir = '';
  try {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-perm-chroot-home-'));
    fs.chmodSync(baseDir, 0o755);

    // Simulate prepareChrootHomeMountpoint: create nested dirs with chown+chmod
    const segments = ['work', '_tool', 'node', '20'];
    let current = baseDir;
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;

    for (const segment of segments) {
      current = path.join(current, segment);
      fs.mkdirSync(current);
      fs.chownSync(current, uid, gid);
      fs.chmodSync(current, 0o755);
    }

    // Verify leaf is writable
    const testFile = path.join(current, 'test');
    fs.writeFileSync(testFile, 'tool data', { mode: 0o644 });
    const content = fs.readFileSync(testFile, 'utf-8');
    if (content !== 'tool data') {
      throw new Error('Content verification failed');
    }

    return {
      name: 'chroot-home-mountpoint-pattern',
      passed: true,
      message: 'Nested mkdirSync + chownSync + chmodSync loop works under restrictive umask',
    };
  } catch (err: unknown) {
    return {
      name: 'chroot-home-mountpoint-pattern',
      passed: false,
      message: `Failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    process.umask(oldUmask);
    if (baseDir) {
      try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch { /* */ }
    }
  }
}
