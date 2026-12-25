#!/usr/bin/env npx ts-node
/**
 * File Permissions Checker for AWF
 *
 * Static analysis: Scans production source for temp directory creation patterns
 * that are vulnerable to restrictive umask settings (e.g., 0177 on some GitHub
 * Actions runners causing mkdtempSync to create dirs with mode 0600 instead of 0700).
 *
 * Runtime tests: Verifies that directory creation functions actually produce
 * directories with correct permissions under restrictive umask.
 *
 * Background: Between July 2–16 2026, at least 8 separate EACCES bugs were caused
 * by runner environments with unexpected umask/ownership conditions. This checker
 * prevents regressions by catching missing chmod calls and verifying runtime behavior.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as checks from './file-permissions/static-checks';
import * as runtime from './file-permissions/runtime-tests';

export { checkCleanupOperationsErrorHandling } from './file-permissions/static-checks';

function main(): void {
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║       AWF File Permissions Checker                          ║');
  console.log('║       Prevents EACCES regressions from umask/ownership bugs ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  const { errors, warnings } = runStaticAnalysis();
  const runtimeFailures = runRuntimeTests();
  printEnvironmentInfo();
  printSummary(errors, warnings, runtimeFailures);
}

function runStaticAnalysis(): { errors: number; warnings: number } {
  console.log('── Static Analysis ──────────────────────────────────────────\n');

  const findings: checks.Finding[] = [];

  checks.checkMkdtempSyncChmod(findings);
  checks.checkMkdirSyncModeHardening(findings);
  checks.checkWriteFileSyncInTempDirs(findings);
  checks.checkCleanupOperationsErrorHandling(findings);
  checks.checkExecaChmodErrorHandling(findings);

  const errors = findings.filter(f => f.severity === 'error');
  const warnings = findings.filter(f => f.severity === 'warning');

  if (findings.length === 0) {
    console.log('✅ No permission anti-patterns found in production source code.\n');
  } else {
    for (const f of errors) {
      console.log(`❌ ERROR [${f.pattern}] ${f.file}:${f.line}`);
      console.log(`   ${f.message}\n`);
    }
    for (const f of warnings) {
      console.log(`⚠️  WARNING [${f.pattern}] ${f.file}:${f.line}`);
      console.log(`   ${f.message}\n`);
    }
    console.log(`Static analysis: ${errors.length} error(s), ${warnings.length} warning(s)\n`);
  }

  return { errors: errors.length, warnings: warnings.length };
}

function runRuntimeTests(): number {
  console.log('── Runtime Tests (restrictive umask=0177) ───────────────────\n');

  const runtimeTests: runtime.RuntimeTestResult[] = [
    runtime.testMkdtempWithRestrictiveUmask(),
    runtime.testMkdtempWithoutChmodFails(),
    runtime.testMkdirSyncModeWithChmod(),
    runtime.testHostsFileMountPattern(),
    runtime.testNestedDirectoryPermissions(),
    runtime.testCleanupRenamePattern(),
    runtime.testChmodRepairRetryPattern(),
    runtime.testChrootHomeMountpointPattern(),
  ];

  let runtimeFailures = 0;
  for (const result of runtimeTests) {
    const icon = result.passed ? '✅' : '❌';
    console.log(`${icon} ${result.name}`);
    console.log(`   ${result.message}\n`);
    if (!result.passed) runtimeFailures++;
  }

  return runtimeFailures;
}

function printEnvironmentInfo(): void {
  console.log('── Environment Info ─────────────────────────────────────────\n');

  const currentUmask = process.umask(0o022);
  process.umask(currentUmask);
  console.log(`  Process UID:    ${process.getuid?.() ?? 'N/A'}`);
  console.log(`  Process GID:    ${process.getgid?.() ?? 'N/A'}`);
  console.log(`  Process umask:  0o${currentUmask.toString(8)}`);
  console.log(`  OS tmpdir:      ${os.tmpdir()}`);
  console.log(`  Platform:       ${os.platform()} ${os.release()}`);
  console.log(`  Node version:   ${process.version}\n`);

  // Check /tmp permissions
  try {
    const tmpStat = fs.statSync(os.tmpdir());
    console.log(`  ${os.tmpdir()} mode: 0o${(tmpStat.mode & 0o7777).toString(8)} uid=${tmpStat.uid} gid=${tmpStat.gid}`);
  } catch (err) {
    console.log(`  ${os.tmpdir()} stat failed: ${err}`);
  }
  console.log('');
}

function printSummary(errors: number, warnings: number, runtimeFailures: number): void {
  if (errors + runtimeFailures > 0) {
    console.log(`\n❌ FAILED: ${errors} static error(s) + ${runtimeFailures} runtime failure(s)`);
    process.exit(1);
  } else if (warnings > 0) {
    console.log(`\n⚠️  PASSED with ${warnings} warning(s) (non-blocking)`);
    process.exit(0);
  } else {
    console.log('\n✅ ALL CHECKS PASSED');
    process.exit(0);
  }
}

if (require.main === module) main();
