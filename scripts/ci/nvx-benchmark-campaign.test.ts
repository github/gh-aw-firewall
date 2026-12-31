import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import * as yaml from 'js-yaml';
import {
  CampaignManifest,
  CampaignResults,
  RESOURCE_PROFILE_LIMITS,
  RunEvidence,
  SampleArtifact,
  aggregateCampaign,
  createCampaignCells,
  createCampaignManifest,
  generateDryRunArtifacts,
  isSuccessfulPilot,
  selectPendingCellSamples,
  validateProgressionEvidence,
} from './nvx-benchmark-campaign';
import { evaluate, Thresholds } from './nvx-promotion-evaluator';

const thresholds = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'nvx-promotion-thresholds.json'), 'utf8'),
) as Thresholds;
const identifiers = {
  workflowRunId: 'run-1',
  jobId: 'job-1',
  workflowAttemptId: '1',
};

function manifest(mode: 'dry-run' | 'pilot-100' | 'pilot-1000' | 'full' = 'dry-run', campaignId = 'campaign-test'): CampaignManifest {
  return createCampaignManifest(
    {
      campaignId,
      mode,
      sourceCommit: 'a'.repeat(40),
      runnerClass: 'ubuntu-24.04',
      runnerImage: 'ubuntu24',
      guestImage: 'pinned-guest-image',
    },
    thresholds,
  );
}

function dryArtifacts(campaign = manifest()): SampleArtifact[] {
  return generateDryRunArtifacts(campaign, thresholds, identifiers);
}

function successfulPilotResults(campaign: CampaignManifest): CampaignResults {
  const expectedSampleIds = [...campaign.expectedRuns, ...campaign.expectedRecoveries]
    .map((sample) => sample.sampleId)
    .sort();
  const evidenceProvenance = {
    ...structuredClone(campaign.provenance),
    observedGuestTools: { node: 'v22.23.2', curl: 'curl 8.14.1' },
  };
  return {
    campaignId: campaign.campaignId,
    mode: campaign.mode,
    sourceCommit: campaign.sourceCommit,
    runnerClass: campaign.runnerClass,
    runnerImage: campaign.runnerImage,
    guestImage: campaign.guestImage,
    versions: structuredClone(campaign.versions),
    provenance: structuredClone(campaign.provenance),
    runs: campaign.expectedRuns.map((sample) => ({
      ...sample,
      campaignId: campaign.campaignId,
      sourceCommit: campaign.sourceCommit,
      runnerClass: campaign.runnerClass,
      runnerImage: campaign.runnerImage,
      guestImage: campaign.guestImage,
      versions: structuredClone(campaign.versions),
      provenance: structuredClone(evidenceProvenance),
      success: true,
      assertionFailures: [],
      residue: [],
    })) as unknown as CampaignResults['runs'],
    recoveries: campaign.expectedRecoveries.map((sample) => ({
      ...sample,
      campaignId: campaign.campaignId,
      sourceCommit: campaign.sourceCommit,
      runnerClass: campaign.runnerClass,
      runnerImage: campaign.runnerImage,
      guestImage: campaign.guestImage,
      versions: structuredClone(campaign.versions),
      provenance: structuredClone(evidenceProvenance),
      success: true,
      assertionFailures: [],
      residue: [],
    })) as unknown as CampaignResults['recoveries'],
    attempts: [],
    recoveryAttempts: [],
    expectedSampleIds,
    observedSampleIds: [...expectedSampleIds],
    missingSampleIds: [],
    unexpectedSampleIds: [],
    dryRun: false,
    canary: false,
    promotionEligible: false,
    estimatedRunnerMinutes: campaign.estimatedRunnerMinutes,
  };
}

describe('NVX benchmark campaign evidence', () => {
  it('maps cache and resource profiles to fixed matched-runtime inputs', () => {
    expect(RESOURCE_PROFILE_LIMITS).toEqual({
      minimum: { cpuCores: 1, memoryMiB: 2048, pidsMax: 128, scratchMiB: 1024 },
      default: { cpuCores: 2, memoryMiB: 4096, pidsMax: 256, scratchMiB: 2048 },
      elevated: {
        cpuCores: 4,
        memoryMiB: 6144,
        pidsMax: 512,
        scratchMiB: 4096,
      },
    });
    const campaign = manifest();
    const artifacts = dryArtifacts(campaign);
    const cold = artifacts.find((artifact) => artifact.kind === 'run' && artifact.result.cache === 'cold') as Extract<
      SampleArtifact,
      { kind: 'run' }
    >;
    const warm = artifacts.find((artifact) => artifact.kind === 'run' && artifact.result.cache === 'warm') as Extract<
      SampleArtifact,
      { kind: 'run' }
    >;
    expect(cold.result.cachePreparation).toBe('cold-cache-flushed');
    expect(warm.result.cachePreparation).toBe('warm-cache-primed');
    const altered = dryArtifacts(campaign);
    (altered[0] as Extract<SampleArtifact, { kind: 'run' }>).result.resourceLimitsEnforced = false;
    expect(() => aggregateCampaign(campaign, altered, thresholds)).toThrow('resource limits do not match');
  });

  it('keeps campaign launches manual, serialized, bounded, resumable, and dry-run by default', () => {
    const workflowPath = path.join(__dirname, '..', '..', '.github', 'workflows', 'nvx-phase-4-benchmark.yml');
    const workflow = yaml.load(fs.readFileSync(workflowPath, 'utf8')) as {
      on: Record<string, unknown>;
      concurrency: { 'cancel-in-progress': boolean };
      jobs: Record<
        string,
        {
          strategy?: { 'max-parallel'?: number };
          steps: Array<{ name?: string; run?: string; if?: string }>;
        }
      >;
    };
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
    const source = fs.readFileSync(workflowPath, 'utf8');
    expect(source).toContain('default: dry-run');
    expect(source).toContain('I reviewed and approve the 100 runner-minute pilot');
    expect(source).toContain('I reviewed and approve the 1,000 runner-minute pilot');
    expect(source).toContain('I reviewed and approve the 10,000 runner-minute estimate');
    expect(source).toContain('progression_run_id');
    expect(source).toContain('--pattern "nvx-phase4-aggregate-*-${PROGRESSION_RUN_ID}-1"');
    expect(source).toContain('prior_run_id');
    expect(source).toContain('allow_infrastructure_retry');
    expect(source).toContain('infrastructure_retry_url');
    expect(source).toContain('nvx-benchmark-campaign.ts matrix');
    expect(source).toContain('nvx-benchmark-campaign.ts pending');
    expect(workflow.jobs.execute.strategy?.['max-parallel']).toBe(4);
    expect(source).toContain('pilot-100:10:10:100');
    expect(source).toContain('pilot-1000:52:100:1000');
    expect(source).toContain('full:76:1000:10000');
    expect(source).toContain('ubuntu-24.04 ubuntu24');
    expect(source).not.toContain('runner_image="${ImageOS:?}/${ImageVersion:?}"');
    expect(source.match(/--arg runnerImage "\$\{ImageOS:\?\}\/\$\{ImageVersion:\?\}"/g)).toHaveLength(2);
    expect(source.match(/--arg toolchainPath/g)).toHaveLength(2);
    expect(source).toContain('scripts/ci/nvx-phase4-recovery-runtime.sh');
    expect(source).toContain('| if .toolchainPath == "" then del(.toolchainPath) else . end');

    const executeSteps = workflow.jobs.execute.steps;
    const cloudSetup = executeSteps.find((step) => step.name === 'Provision Cloud Hypervisor v53.0 artifacts');
    const cloudImmutability = executeSteps.find((step) => step.name === 'Make Cloud Hypervisor artifacts immutable');
    const cloudCleanup = executeSteps.find((step) => step.name === 'Restore original host KVM ACL');
    const cloudSetupRun = cloudSetup?.run ?? '';
    expect(cloudSetup?.run).toContain('cloud_hypervisor_setup_bundle.sh');
    expect(cloudSetup?.run).not.toContain('GH_AW_CLOUD_HYPERVISOR_');
    expect(cloudSetupRun).toContain('phase4-kvm-acl-original.txt');
    expect(cloudSetupRun).toContain('phase4-kvm-acl-runtime.txt');
    expect(cloudSetupRun.indexOf('phase4-kvm-acl-original.txt')).toBeLessThan(
      cloudSetupRun.indexOf('cloud_hypervisor_kvm_access.sh'),
    );
    expect(cloudSetupRun.indexOf('cloud_hypervisor_kvm_access.sh')).toBeLessThan(
      cloudSetupRun.indexOf('cloud_hypervisor_host_preflight.sh'),
    );
    expect(cloudSetupRun.indexOf('cloud_hypervisor_setup_bundle.sh')).toBeLessThan(
      cloudSetupRun.indexOf('phase4-kvm-acl-runtime.txt'),
    );
    expect(cloudSetupRun).toContain(
      'AWF_PHASE4_KVM_RUNTIME_ACL_BASELINE=$RUNNER_TEMP/phase4-kvm-acl-runtime.txt',
    );
    expect(cloudImmutability?.run).toContain('GH_AW_CLOUD_HYPERVISOR_BINARY');
    expect(executeSteps.indexOf(cloudImmutability!)).toBe(executeSteps.indexOf(cloudSetup!) + 1);
    expect(cloudCleanup?.if).toBe("always() && matrix.runtime == 'cloud-hypervisor'");
    expect(cloudCleanup?.run).toContain('AWF_PHASE4_KVM_ACL_ORIGINAL_BASELINE');
    expect(cloudCleanup?.run).toContain('sudo setfacl --restore="$baseline"');
    expect(cloudCleanup?.run).toContain('test "$actual" = "$expected"');
    expect(executeSteps.indexOf(cloudCleanup!)).toBe(executeSteps.length - 1);
    const campaignSigner = 'github/gh-aw-firewall/.github/workflows/nvx-phase-4-benchmark.yml';
    for (const file of [
      'nvx-phase4-provision-nvx.sh',
      'nvx-phase4-campaign-runtime.sh',
      'nvx-phase4-recovery-runtime.sh',
    ]) {
      expect(fs.readFileSync(path.join(__dirname, file), 'utf8')).toContain(campaignSigner);
    }
  });

  it.each([
    ['sequential build', 'nvx-phase4-campaign-runtime.sh'],
    ['concurrent build', 'nvx-phase4-campaign-runtime.sh'],
    ['Copilot', 'nvx-phase4-campaign-runtime.sh'],
    ['cancellation', 'nvx-phase4-recovery-runtime.sh'],
    ['stale recovery', 'nvx-phase4-recovery-runtime.sh'],
  ])(
    'keeps the Cloud Hypervisor %s sample on the post-provision runtime ACL baseline',
    (_sample, harnessFile) => {
      const workflowPath = path.join(
        __dirname,
        '..',
        '..',
        '.github',
        'workflows',
        'nvx-phase-4-benchmark.yml',
      );
      const workflow = yaml.load(fs.readFileSync(workflowPath, 'utf8')) as {
        jobs: { execute: { steps: Array<{ name?: string; run?: string }> } };
      };
      const harness = fs.readFileSync(path.join(__dirname, harnessFile), 'utf8');
      const cleanup = workflow.jobs.execute.steps.find(
        (step) => step.name === 'Restore original host KVM ACL',
      );
      const nonCleanupSteps = workflow.jobs.execute.steps.filter((step) => step !== cleanup);

      expect(harness).toContain('sudo cat "$AWF_PHASE4_KVM_RUNTIME_ACL_BASELINE"');
      expect(harness).not.toContain('AWF_PHASE4_KVM_ACL_ORIGINAL_BASELINE');
      expect(cleanup?.run).toContain('AWF_PHASE4_KVM_ACL_ORIGINAL_BASELINE');
      expect(cleanup?.run).toContain('sudo setfacl --restore="$baseline"');
      expect(nonCleanupSteps.every((step) =>
        !step.run?.includes('sudo setfacl --restore="$baseline"'))).toBe(true);
    },
  );

  it.each([
    ['4', 0],
    ['2', 1],
    ['8', 1],
  ])('requires the same NVX guest CPU count on every canary runner (%s)', (detected, status) => {
    const harness = fs.readFileSync(path.join(__dirname, 'nvx-phase4-canary-runtime.sh'), 'utf8');
    const start = harness.indexOf('guest_cpus=4\n');
    const end = harness.indexOf('\nsudo sync', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const result = spawnSync('bash', ['-c', `
      set -e
      sudo() { printf '%s\\n' "$DETECTED_CPUS"; }
      ${harness.slice(start, end)}
      printf '%s\\n' "$guest_cpus"
    `], { encoding: 'utf8', env: { ...process.env, DETECTED_CPUS: detected } });
    expect(result.status).toBe(status);
    if (status === 0) {
      expect(result.stdout).toBe('4\n');
    } else {
      expect(result.stderr).toContain(`NVX would select ${detected}`);
    }
  });

  it.each([
    ['nvx', '500000 100000', 'true'],
    ['cloud-hypervisor', '500000 100000', 'true'],
    ['nvx', '200000 100000', 'false'],
    ['cloud-hypervisor', '200000 100000', 'false'],
  ])('checks the common canary CPU quota for %s (%s)', (runtime, cpuMax, expected) => {
    const harness = fs.readFileSync(path.join(__dirname, 'nvx-phase4-canary-runtime.sh'), 'utf8');
    const start = harness.indexOf('\nresource_limits=false\n');
    const end = harness.indexOf('\njq -n', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const result = spawnSync('bash', ['-c', `
      set -e
      guest_cpus=4 observed_cgroup=/test observed_memory_max=4563402752 observed_pids_max=256
      observed_cpu_max="$CPU_MAX" runtime="$RUNTIME"
      ${harness.slice(start, end)}
      printf '%s\\n' "$resource_limits"
    `], { encoding: 'utf8', env: { ...process.env, CPU_MAX: cpuMax, RUNTIME: runtime } });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${expected}\n`);
  });

  it('keeps the real canary bounded, serialized, matched, and promotion-ineligible', () => {
    const workflowPath = path.join(__dirname, '..', '..', '.github', 'workflows', 'nvx-phase-4-canary.yml');
    const source = fs.readFileSync(workflowPath, 'utf8');
    const workflow = yaml.load(source) as {
      on: Record<string, unknown>;
      concurrency: { 'cancel-in-progress': boolean };
      jobs: {
        canary: {
          strategy: {
            'fail-fast': boolean;
            'max-parallel': number;
            matrix: { runtime: string[]; workload: string[] };
          };
          'runs-on': string;
          steps: Array<{ name?: string; run?: string; if?: string }>;
        };
      };
    };
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
    expect(workflow.jobs.canary['runs-on']).toBe('ubuntu-24.04');
    expect(workflow.jobs.canary.strategy).toMatchObject({
      'fail-fast': false,
      'max-parallel': 1,
      matrix: {
        runtime: ['nvx', 'cloud-hypervisor'],
        workload: ['build-test', 'copilot-inference'],
      },
    });
    expect(source).toContain('v0.91.9');
    expect(source).toContain('v0.28.54');
    expect(source).toContain('install_copilot_cli.sh" 1.0.95');
    expect(source).toContain("matrix.runtime == 'nvx' && 'musl' || 'glibc'");
    expect(source).toContain('AWF_PHASE4_KVM_RUNTIME_ACL_BASELINE');
    expect(source).toContain('AWF_PHASE4_KVM_ACL_ORIGINAL_BASELINE');
    expect(source).toContain('getSafeHostUid()');
    expect(source).toContain("'awf:x:%s:%s:AWF workload:/home/awf:/bin/sh");
    expect(source).toContain('install -d -o root -g root -m 1777 "$layer/tmp"');
    expect(source).toContain('promotionEligible == false');
    expect(source).not.toContain('mode: full');

    const harness = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'ci', 'nvx-phase4-canary-runtime.sh'), 'utf8');
    expect(harness).toContain('--container-workdir /workspace');
    expect(harness).toContain('test -f dist/cli.js');
    expect(harness).not.toContain('test -x dist/cli.js');
    expect(harness).toContain('$RUNNER_TEMP/gh-aw/nvx-engine/copilot');
    expect(harness).toContain('copilot_host=$(command -v copilot)');
    expect(harness).toContain('GITHUB_ACTIONS,RUNNER_ENVIRONMENT,ImageOS');
    expect(harness).toContain('0.28.54,squid=sha256:960930db');
    expect(harness).toContain("copilot_placeholder=\"ghu_$(printf '%036s' '' | tr ' ' a)\"");
    expect(harness).toContain('COPILOT_PROVIDER_API_KEY" != "$copilot_placeholder"');
    expect(harness).toContain('"/proc/$runtime_pid/cgroup"');
    expect(harness).toContain('sudo test -r "/proc/$runtime_pid/cgroup"');
    expect(harness).toContain('sudo test -f "$candidate/memory.max"');
    expect(harness).toContain("! -path '/sys/fs/cgroup/awf-nvx'");
    expect(harness.split("! -path '/sys/fs/cgroup/awf-nvx'").length - 1).toBe(3);
    expect(harness).toContain('setfacl --restore="$evidence_dir/kvm-acl-before.txt"');
    expect(harness).toContain('sudo cat "$AWF_PHASE4_KVM_RUNTIME_ACL_BASELINE"');
    expect(harness).toContain('host-mount-visible');
    expect(harness).toContain('df -Pk /tmp');
    expect(harness).toContain('guest-error.txt');
    expect(harness).toContain('AWF_PHASE4_NODE_BIN');
    expect(harness).toContain('--nvx-memory-max-bytes 4294967296');
    expect(harness).toContain('expected_memory_max=4563402752');
    expect(harness).toContain("grep -Eq '^(user|group):[^:]'");
    expect(harness).toContain("grep -v '^mask::'");
    expect(harness).toContain('residue+=("kvm-acl")');
    expect(harness).toContain('expected_memory_max=4563402752');
    expect(harness).toContain('resources.json');
    expect(harness).toContain('--cloud-hypervisor-vcpus "$guest_cpus"');
    expect(harness).toContain('--nvx-memory-mib 4096');
    expect(harness).toContain('[ "$observed_memory_max" = "$expected_memory_max" ]');
    expect(harness).toContain('expected_cpu_quota=$(((guest_cpus + 1) * 100000))');
    expect(harness).toContain('getNvxVcpuCount()');
    expect(harness).toContain('[ "$cpu_quota" = "$expected_cpu_quota" ]');
    expect(harness).toContain('runtime-ready');
    expect(harness).toContain('resourceLimitsEnforced:$resourceLimitsEnforced');
    expect(harness).toContain('residue+=("runtime-process")');
    expect(harness).not.toContain('--argjson immutableArtifacts true');
    expect(harness).not.toContain('--argjson boundedScratch true');

    const canarySetup = workflow.jobs.canary.steps.find(
      (step) => step.name === 'Provision Cloud Hypervisor v53.0 artifacts',
    );
    const canaryCleanup = workflow.jobs.canary.steps.find(
      (step) => step.name === 'Restore original host KVM ACL',
    );
    const canarySetupRun = canarySetup?.run ?? '';
    expect(canarySetupRun).toContain('phase4-kvm-acl-original.txt');
    expect(canarySetupRun).toContain('phase4-kvm-acl-runtime.txt');
    expect(canarySetupRun.indexOf('phase4-kvm-acl-original.txt')).toBeLessThan(
      canarySetupRun.indexOf('cloud_hypervisor_kvm_access.sh'),
    );
    expect(canarySetupRun.indexOf('cloud_hypervisor_kvm_access.sh')).toBeLessThan(
      canarySetupRun.indexOf('cloud_hypervisor_host_preflight.sh'),
    );
    expect(canarySetupRun.indexOf('cloud_hypervisor_setup_bundle.sh')).toBeLessThan(
      canarySetupRun.indexOf('phase4-kvm-acl-runtime.txt'),
    );
    expect(canarySetupRun).toContain(
      'AWF_PHASE4_KVM_RUNTIME_ACL_BASELINE=$RUNNER_TEMP/phase4-kvm-acl-runtime.txt',
    );
    expect(canaryCleanup?.if).toBe("always() && matrix.runtime == 'cloud-hypervisor'");
    expect(canaryCleanup?.run).toContain('AWF_PHASE4_KVM_ACL_ORIGINAL_BASELINE');
    expect(canaryCleanup?.run).toContain('sudo setfacl --restore="$baseline"');
    expect(canaryCleanup?.run).toContain('test "$actual" = "$expected"');
    expect(workflow.jobs.canary.steps.indexOf(canaryCleanup!)).toBe(
      workflow.jobs.canary.steps.length - 1,
    );
  });

  it('expands every required matrix cell and uses the approved sample sizes', () => {
    const campaign = manifest('full');
    expect(campaign.expectedRuns).toHaveLength(960);
    expect(campaign.expectedRecoveries).toHaveLength(40);
    expect(campaign.estimatedRunnerMinutes).toBe(10_000);
    expect(
      new Set(
        campaign.expectedRuns.map((sample) =>
          [sample.runtime, sample.workload, sample.mode, sample.cache, sample.resourceProfile].join('/'),
        ),
      ).size,
    ).toBe(48);
  });

  it('creates exact matched non-promotion pilot tiers', () => {
    const small = manifest('pilot-100');
    expect(small.expectedRuns).toHaveLength(6);
    expect(small.expectedRecoveries).toHaveLength(4);
    expect(small.estimatedRunnerMinutes).toBe(100);
    expect(small.promotionEligible).toBe(false);
    expect(
      small.expectedRuns.map((sample) => [sample.runtime, sample.workload, sample.mode, sample.cache, sample.resourceProfile]),
    ).toEqual([
      ['nvx', 'build-test', 'sequential', 'cold', 'default'],
      ['nvx', 'copilot-inference', 'sequential', 'cold', 'default'],
      ['nvx', 'build-test', 'concurrent', 'cold', 'default'],
      ['cloud-hypervisor', 'build-test', 'sequential', 'cold', 'default'],
      ['cloud-hypervisor', 'copilot-inference', 'sequential', 'cold', 'default'],
      ['cloud-hypervisor', 'build-test', 'concurrent', 'cold', 'default'],
    ]);

    const broad = manifest('pilot-1000');
    expect(broad.expectedRuns).toHaveLength(96);
    expect(broad.expectedRecoveries).toHaveLength(4);
    expect(broad.estimatedRunnerMinutes).toBe(1_000);
    expect(broad.promotionEligible).toBe(false);
    expect(
      new Set(
        broad.expectedRuns.map((sample) =>
          [sample.runtime, sample.workload, sample.mode, sample.cache, sample.resourceProfile].join('/'),
        ),
      ).size,
    ).toBe(48);
  });

  it('partitions the full campaign into bounded deterministic execution cells', () => {
    const campaign = manifest('full');
    const cells = createCampaignCells(campaign);
    expect(cells).toHaveLength(76);
    expect(cells.filter((cell) => cell.kind === 'run')).toHaveLength(72);
    expect(cells.filter((cell) => cell.kind === 'recovery')).toHaveLength(4);
    expect(cells.every((cell) => cell.sampleIds.length >= 10 && cell.sampleIds.length <= 20)).toBe(true);
    expect(new Set(cells.flatMap((cell) => cell.sampleIds)).size).toBe(1_000);
    expect(createCampaignCells(campaign)).toEqual(cells);
  });

  it.each([
    ['pilot-100', 10, 10],
    ['pilot-1000', 52, 100],
  ] as const)('partitions %s into exact bounded execution cells', (mode, cellCount, sampleCount) => {
    const campaign = manifest(mode);
    const cells = createCampaignCells(campaign);
    expect(cells).toHaveLength(cellCount);
    expect(new Set(cells.flatMap((cell) => cell.sampleIds)).size).toBe(sampleCount);
    expect(cells.every((cell) => cell.sampleIds.length >= 1 && cell.sampleIds.length <= 2)).toBe(true);
  });

  it('requires successful immutable pilot progression without mixing tiers', () => {
    const small = {
      ...manifest('pilot-100', 'pilot-small'),
      runnerImage: 'ubuntu24/20261012.91',
    };
    const broad = manifest('pilot-1000', 'pilot-broad');
    const full = manifest('full', 'campaign-full');
    const successfulSmall = successfulPilotResults(small);
    successfulSmall.runs.forEach((result, index) => {
      result.runnerImage = index % 2 === 0 ? 'ubuntu24/20261012.91' : 'ubuntu24/20261005.85';
    });
    successfulSmall.recoveries.forEach((result, index) => {
      result.runnerImage = index % 2 === 0 ? 'ubuntu24/20261005.85' : 'ubuntu24/20261012.91';
    });
    expect(isSuccessfulPilot(successfulSmall)).toBe(true);
    expect(() => validateProgressionEvidence(broad, small, successfulSmall)).not.toThrow();
    expect(() => validateProgressionEvidence(full, small, successfulSmall)).toThrow('pilot-1000');

    const missingRecords = structuredClone(successfulSmall);
    missingRecords.runs = [];
    missingRecords.recoveries = [];
    expect(isSuccessfulPilot(missingRecords)).toBe(false);
    expect(() => validateProgressionEvidence(broad, small, missingRecords)).toThrow('successfulPilot');

    const differentRunnerImage = { ...broad, runnerImage: 'ubuntu22/20261012.91' };
    expect(() => validateProgressionEvidence(differentRunnerImage, small, successfulSmall)).toThrow(
      'same reviewed source and baseline',
    );

    const differentRunnerClass = { ...broad, runnerClass: 'ubuntu-22.04' };
    expect(() => validateProgressionEvidence(differentRunnerClass, small, successfulSmall)).toThrow(
      'same reviewed source and baseline',
    );

    successfulSmall.runs[0].runnerImage = 'ubuntu22/20261012.91';
    expect(() => validateProgressionEvidence(broad, small, successfulSmall)).toThrow('runnerImageFamily');
    successfulSmall.runs[0].runnerImage = 'ubuntu24/20261012.91';

    successfulSmall.runs[0].runnerImage = '';
    expect(() => validateProgressionEvidence(broad, small, successfulSmall)).toThrow('runner image');
    successfulSmall.runs[0].runnerImage = 'ubuntu24/20261012.91';

    successfulSmall.runs[0].residue.push('run-directory');
    expect(isSuccessfulPilot(successfulSmall)).toBe(false);
    expect(() => validateProgressionEvidence(broad, small, successfulSmall)).toThrow('successful');
  });

  it('resumes immutable evidence without duplicate or unbounded execution', () => {
    const campaign = manifest('full');
    const cell = createCampaignCells(campaign).find(
      (candidate) =>
        candidate.kind === 'run' &&
        candidate.runtime === 'cloud-hypervisor' &&
        candidate.mode === 'sequential',
    )!;
    const dryRunCampaign = manifest();
    const expected = campaign.expectedRuns.find((sample) => sample.sampleId === cell.sampleIds[0])!;
    const template = dryArtifacts(dryRunCampaign).find(
      (artifact) =>
        artifact.kind === 'run' &&
        artifact.result.runtime === expected.runtime &&
        artifact.result.workload === expected.workload &&
        artifact.result.mode === expected.mode &&
        artifact.result.cache === expected.cache &&
        artifact.result.resourceProfile === expected.resourceProfile,
    ) as Extract<SampleArtifact, { kind: 'run' }>;
    const first = {
      kind: 'run' as const,
      result: {
        ...template.result,
        ...expected,
        campaignId: campaign.campaignId,
        sourceCommit: campaign.sourceCommit,
        runnerImage: campaign.runnerImage,
        guestImage: campaign.guestImage,
        versions: campaign.versions,
        provenance: {
          ...campaign.provenance,
          observedGuestTools: { node: 'v22.23.2', curl: 'curl 8.14.1' },
        },
        evidenceKind: 'measured' as const,
        attemptId: 'original-attempt',
      },
    };
    const pending = selectPendingCellSamples(campaign, cell, [first], false);
    expect(pending).toHaveLength(cell.sampleIds.length - 1);
    expect(pending.some((sample) => sample.sampleId === first.result.sampleId)).toBe(false);

    first.result.success = false;
    first.result.failureCategory = 'runner-preempted';
    const retry = selectPendingCellSamples(campaign, cell, [first], true).find((sample) => sample.sampleId === first.result.sampleId);
    expect(retry).toEqual({
      sampleId: first.result.sampleId,
      attempt: 2,
      rerunOf: 'original-attempt',
      rerunReason: 'runner-preempted',
    });

    first.result.assertionFailures = ['credentialIsolation'];
    expect(selectPendingCellSamples(campaign, cell, [first], true).some((sample) => sample.sampleId === first.result.sampleId)).toBe(false);
    expect(() => selectPendingCellSamples(campaign, cell, [first, first], false)).toThrow('duplicate attemptId');
  });

  it.each(['run', 'recovery'] as const)('validates %s retry chains before scheduling or scoring', (kind) => {
    const campaign = manifest('pilot-1000');
    const original = dryArtifacts().find(
      (artifact) => artifact.kind === kind && artifact.result.runtime === 'cloud-hypervisor',
    )!;
    const { sampleId, attemptId } = original.result;
    const cell = createCampaignCells(campaign).find((candidate) => candidate.sampleIds.includes(sampleId))!;
    const otherCell = createCampaignCells(campaign).find((candidate) => !candidate.sampleIds.includes(sampleId))!;
    original.result.evidenceKind = 'measured';
    original.result.provenance = {
      ...campaign.provenance,
      observedGuestTools: { node: 'v22.23.2', curl: 'curl 8.14.1' },
    };
    const retry = structuredClone(original);
    retry.result.attemptId = `${attemptId}-retry`;
    retry.result.rerunOf = attemptId;
    retry.result.rerunReason = 'runner-preempted';

    const pending = (...artifacts: SampleArtifact[]) => selectPendingCellSamples(campaign, cell, artifacts, true);
    const expectRejected = (artifacts: SampleArtifact[], reason: string) => {
      expect(() => aggregateCampaign(campaign, artifacts, thresholds)).toThrow(reason);
      expect(() => pending(...artifacts)).toThrow(reason);
      for (const allowRetry of [false, true]) {
        expect(() => selectPendingCellSamples(campaign, otherCell, artifacts, allowRetry)).toThrow(reason);
      }
    };
    const missing = cell.sampleIds.map((id) => ({ sampleId: id, attempt: 1 }));
    const remaining = missing.filter((sample) => sample.sampleId !== sampleId);
    expect(pending()).toEqual(missing);
    expect(pending(original)).toEqual(remaining);
    expectRejected([original, retry], 'unauthorized rerun');

    original.result.success = false;
    original.result.failureCategory = 'runner-preempted';
    expect(pending(original)).toContainEqual({ sampleId, attempt: 2, rerunOf: attemptId, rerunReason: 'runner-preempted' });
    expect(pending(retry, original)).toEqual(remaining);
    expect(selectPendingCellSamples(campaign, otherCell, [retry, original], true)).toEqual(
      otherCell.sampleIds.map((id) => ({ sampleId: id, attempt: 1 })),
    );
    const extraRetry = structuredClone(retry);
    extraRetry.result.attemptId = `${attemptId}-extra`;
    expectRejected([original, retry, extraRetry], 'duplicate reruns');
    expectRejected([retry], 'exactly one original');
    const extraOriginal = structuredClone(original);
    extraOriginal.result.attemptId = `${attemptId}-extra-original`;
    expectRejected([original, extraOriginal], 'exactly one original');
    retry.result.rerunOf = 'another-attempt';
    expectRejected([original, retry], 'unauthorized rerun');

    retry.result.rerunOf = attemptId;
    original.result.residue.push('run-directory');
    expect(pending(original)).toEqual(remaining);
    expectRejected([original, retry], 'unauthorized rerun');
  });

  it('generates one explicitly marked pipeline sample for every dry-run shape', () => {
    const campaign = manifest();
    const artifacts = dryArtifacts(campaign);
    const result = aggregateCampaign(campaign, artifacts, thresholds);
    expect(result.runs).toHaveLength(48);
    expect(result.recoveries).toHaveLength(4);
    expect(
      result.runs.every(
        (run) => (run as RunEvidence).evidenceKind === 'dry-run' && run.assertionFailures.length === 0 && run.residue.length === 0,
      ),
    ).toBe(true);
    expect(result.expectedSampleIds).toEqual(result.observedSampleIds);
    expect(result.dryRun).toBe(true);
  });

  it('creates stable sample IDs for resume and rejects invalid campaign identifiers', () => {
    expect(manifest().expectedRuns.map((sample) => sample.sampleId)).toEqual(manifest().expectedRuns.map((sample) => sample.sampleId));
    expect(() =>
      createCampaignManifest(
        {
          campaignId: '../escape',
          mode: 'dry-run',
          sourceCommit: 'a'.repeat(40),
          runnerClass: 'ubuntu-24.04',
          runnerImage: 'runner',
          guestImage: 'guest',
        },
        thresholds,
      ),
    ).toThrow('immutable');

    expect(() =>
      createCampaignManifest(
        {
          campaignId: 'invalid-runner-image',
          mode: 'dry-run',
          sourceCommit: 'a'.repeat(40),
          runnerClass: 'ubuntu-24.04',
          runnerImage: 'ubuntu24/patch/extra',
          guestImage: 'guest',
        },
        thresholds,
      ),
    ).toThrow('runner image');
  });

  it('rejects manifests that do not match the canonical campaign matrix', () => {
    const campaign = manifest();
    const artifacts = dryArtifacts(campaign);
    const missingRun = structuredClone(campaign);
    missingRun.expectedRuns.pop();
    expect(() => aggregateCampaign(missingRun, artifacts, thresholds)).toThrow('canonical threshold-derived expectations');

    const missingRecovery = structuredClone(campaign);
    missingRecovery.expectedRecoveries.pop();
    expect(() => aggregateCampaign(missingRecovery, artifacts, thresholds)).toThrow('canonical threshold-derived expectations');

    const wrongMode = structuredClone(campaign);
    wrongMode.dryRun = false;
    expect(() => aggregateCampaign(wrongMode, artifacts, thresholds)).toThrow('canonical threshold-derived expectations');
  });

  it('rejects missing, duplicate, and unexpected samples', () => {
    const campaign = manifest();
    const artifacts = dryArtifacts(campaign);
    expect(() => aggregateCampaign(campaign, artifacts.slice(1), thresholds)).toThrow('missing samples');
    expect(() => aggregateCampaign(campaign, [...artifacts, artifacts[0]], thresholds)).toThrow('duplicate attemptId');

    const unexpected = structuredClone(artifacts);
    (unexpected[0].result as RunEvidence).sampleId = 'not-expected';
    expect(() => aggregateCampaign(campaign, unexpected, thresholds)).toThrow('unexpected run sample');
  });

  it('rejects stale baseline, runner, campaign, and missing measurement evidence', () => {
    const campaign = manifest();
    const stale = dryArtifacts(campaign);
    (stale[0].result as RunEvidence).versions.awf = 'v0.0.0';
    expect(() => aggregateCampaign(campaign, stale, thresholds)).toThrow('baseline awf');
    const staleWorkload = dryArtifacts(campaign);
    (staleWorkload[0].result as RunEvidence).provenance.workloadVersions['build-test'] = 'different-workload';
    expect(() => aggregateCampaign(campaign, staleWorkload, thresholds)).toThrow('mismatched compiler/runtime/guest/workload provenance');

    const wrongRunner = dryArtifacts(campaign);
    (wrongRunner[0].result as RunEvidence).runnerClass = 'unapproved-runner';
    expect(() => aggregateCampaign(campaign, wrongRunner, thresholds)).toThrow('mismatched provenance');

    const missingMetric = dryArtifacts(campaign);
    (missingMetric[0].result as RunEvidence).hostDiskMiB = Number.NaN;
    expect(() => aggregateCampaign(campaign, missingMetric, thresholds)).toThrow('hostDiskMiB');
  });

  it('rejects zero values for metrics that must be observed as positive', () => {
    const campaign = manifest();
    for (const metric of ['startupMs', 'endToEndMs', 'peakMemoryMiB', 'peakPids', 'cpuSeconds'] as const) {
      const artifacts = dryArtifacts(campaign);
      const run = (artifacts[0] as Extract<SampleArtifact, { kind: 'run' }>).result;
      run[metric] = 0;
      expect(() => aggregateCampaign(campaign, artifacts, thresholds)).toThrow(metric);
    }
  });

  it('keeps an eligible infrastructure rerun but scores its failed original only once', () => {
    const campaign = manifest();
    const artifacts = dryArtifacts(campaign);
    const first = artifacts[0] as Extract<SampleArtifact, { kind: 'run' }>;
    first.result.success = false;
    first.result.failureCategory = 'runner-preempted';
    const rerun: SampleArtifact = {
      kind: 'run',
      result: {
        ...first.result,
        attemptId: `${first.result.sampleId}-attempt-2`,
        success: true,
        failureCategory: 'success',
        rerunOf: first.result.attemptId,
        rerunReason: 'runner-preempted',
      },
    };
    const result = aggregateCampaign(campaign, [...artifacts, rerun], thresholds);
    expect(result.attempts).toHaveLength(49);
    expect(result.runs).toHaveLength(48);
    expect((result.runs as RunEvidence[]).find((run) => run.sampleId === first.result.sampleId)?.success).toBe(false);

    const forbidden = structuredClone(rerun);
    forbidden.result.rerunReason = 'security-failure';
    expect(() => aggregateCampaign(campaign, [...artifacts, forbidden], thresholds)).toThrow('infrastructure-only rerun');
  });

  it('propagates assertion failures and residue rather than retrying them', () => {
    const campaign = manifest();
    const artifacts = dryArtifacts(campaign);
    const first = artifacts[0] as Extract<SampleArtifact, { kind: 'run' }>;
    first.result.assertions.credentialIsolation = false;
    first.result.residue.push('run-directory');
    const result = aggregateCampaign(campaign, artifacts, thresholds);
    const affected = (result.runs as RunEvidence[]).find((run) => run.sampleId === first.result.sampleId)!;
    expect(affected.assertionFailures).toContain('credentialIsolation');
    expect(affected.residue).toContain('run-directory');
    expect(() =>
      aggregateCampaign(
        campaign,
        [
          ...artifacts,
          {
            kind: 'run',
            result: {
              ...first.result,
              attemptId: `${first.result.sampleId}-attempt-2`,
              rerunOf: first.result.attemptId,
              rerunReason: 'runner-preempted',
            },
          },
        ],
        thresholds,
      ),
    ).toThrow('infrastructure-only rerun');

    const contaminatedOriginal = structuredClone(first);
    contaminatedOriginal.result.sampleId = campaign.expectedRuns[1].sampleId;
    contaminatedOriginal.result.attemptId = `${contaminatedOriginal.result.sampleId}-attempt-1`;
    contaminatedOriginal.result.runtime = campaign.expectedRuns[1].runtime;
    contaminatedOriginal.result.workload = campaign.expectedRuns[1].workload;
    contaminatedOriginal.result.mode = campaign.expectedRuns[1].mode;
    contaminatedOriginal.result.cache = campaign.expectedRuns[1].cache;
    contaminatedOriginal.result.resourceProfile = campaign.expectedRuns[1].resourceProfile;
    contaminatedOriginal.result.resourceLimits = {
      ...RESOURCE_PROFILE_LIMITS[campaign.expectedRuns[1].resourceProfile],
    };
    contaminatedOriginal.result.cachePreparation = 'cold-cache-flushed';
    contaminatedOriginal.result.failureCategory = 'runner-preempted';
    contaminatedOriginal.result.success = false;
    const contaminatedRetry: SampleArtifact = {
      kind: 'run',
      result: {
        ...contaminatedOriginal.result,
        attemptId: `${contaminatedOriginal.result.sampleId}-attempt-2`,
        success: true,
        failureCategory: 'success',
        assertionFailures: [],
        residue: [],
        assertions: {
          ...contaminatedOriginal.result.assertions,
          credentialIsolation: true,
        },
        rerunOf: contaminatedOriginal.result.attemptId,
        rerunReason: 'runner-preempted',
      },
    };
    expect(() =>
      aggregateCampaign(
        campaign,
        [
          ...artifacts.filter((artifact) => artifact.result.sampleId !== contaminatedOriginal.result.sampleId),
          contaminatedOriginal,
          contaminatedRetry,
        ],
        thresholds,
      ),
    ).toThrow('unauthorized rerun');
  });

  it('requires readiness and complete identity-checked cleanup evidence for recovery', () => {
    const campaign = manifest();
    const artifacts = dryArtifacts(campaign);
    const recovery = artifacts.find((artifact) => artifact.kind === 'recovery') as Extract<SampleArtifact, { kind: 'recovery' }>;
    recovery.result.readinessConfirmed = undefined as unknown as boolean;
    expect(() => aggregateCampaign(campaign, artifacts, thresholds)).toThrow('incomplete or does not match its expected recovery cell');
  });

  it('passes failed cleanup assertions to the evaluator as stop-promotion blockers', () => {
    const campaign = manifest();
    const artifacts = dryArtifacts(campaign);
    const recovery = artifacts.find((artifact) => artifact.kind === 'recovery') as Extract<SampleArtifact, { kind: 'recovery' }>;
    recovery.result.assertions.cleanupRecordRemoved = false;

    const results = aggregateCampaign(campaign, artifacts, thresholds);
    expect(results.recoveries.some((item) => item.assertionFailures.includes('cleanupRecordRemoved'))).toBe(true);
    expect(evaluate(results, thresholds).recommendation).toBe('stop-promotion');
  });

  it('allows one linked infrastructure-only recovery rerun but scores the original', () => {
    const campaign = manifest();
    const artifacts = dryArtifacts(campaign);
    const first = artifacts.find((artifact) => artifact.kind === 'recovery') as Extract<SampleArtifact, { kind: 'recovery' }>;
    first.result.success = false;
    first.result.failureCategory = 'runner-preempted';
    const rerun: SampleArtifact = {
      kind: 'recovery',
      result: {
        ...first.result,
        attemptId: `${first.result.sampleId}-attempt-2`,
        success: true,
        failureCategory: 'success',
        rerunOf: first.result.attemptId,
        rerunReason: 'runner-preempted',
      },
    };

    const results = aggregateCampaign(campaign, [...artifacts, rerun], thresholds);
    expect(results.recoveryAttempts).toHaveLength(5);
    expect(results.recoveries.some((item) => !item.success)).toBe(true);
    expect(evaluate(results, thresholds).recommendation).toBe('stop-promotion');

    const unauthorized = structuredClone(rerun);
    if (unauthorized.kind === 'recovery') unauthorized.result.rerunReason = 'security-failure';
    expect(() => aggregateCampaign(campaign, [...artifacts, unauthorized], thresholds)).toThrow('infrastructure-only rerun');
  });

  it('aggregates independently of input artifact ordering', () => {
    const campaign = manifest();
    const artifacts = dryArtifacts(campaign);
    const forward = aggregateCampaign(campaign, artifacts, thresholds);
    const reverse = aggregateCampaign(campaign, [...artifacts].reverse(), thresholds);
    expect(reverse.runs).toEqual(forward.runs);
    expect(reverse.recoveries).toEqual(forward.recoveries);
    expect(reverse.observedSampleIds).toEqual(forward.observedSampleIds);
  });
});
