import { createHash } from 'crypto';
import { constants, createReadStream, promises as fs } from 'fs';
import * as path from 'path';
import execa from 'execa';
import {
  NVX_ARTIFACT_REPOSITORY,
  NVX_ARTIFACT_SIGNER_WORKFLOW,
  type NvxArtifactManifest,
  type NvxTrustedArtifactName,
  assertNvxArtifactBasenames,
  parseNvxArtifactManifest,
} from './artifact-manifest';
import { NVX_TRUSTED_ARTIFACT_ROOT } from './paths';
import {
  assertNvxRunLayout,
  createNvxRunLayout,
  type NvxRunLayout,
} from './run-layout';

const REQUIRED_CGROUP_CONTROLLERS = ['cpu', 'memory', 'pids'] as const;
const REQUIRED_TOOLS = [
  'bwrap',
  'flock',
  'getfacl',
  'getent',
  'gh',
  'groupdel',
  'id',
  'ip',
  'iptables',
  'mkfs.erofs',
  'mke2fs',
  'nft',
  'setfacl',
  'setpriv',
  'sysctl',
  'useradd',
  'userdel',
] as const;
const TRUSTED_TOOL_DIRECTORIES = ['/usr/sbin', '/usr/bin', '/sbin', '/bin'] as const;

export type NvxHostToolName = typeof REQUIRED_TOOLS[number];
export type NvxHostToolPaths = Readonly<Record<NvxHostToolName, string>>;
export type NvxArtifactPaths = Readonly<Record<NvxTrustedArtifactName, string>>;
type NvxTrustedFileStat = Awaited<ReturnType<NvxPreflightDependencies['lstat']>>;

export interface NvxTrustedToolResolutionDependencies {
  realpath(filePath: string): Promise<string>;
  lstat(filePath: string): Promise<{
    isFile(): boolean;
    isSymbolicLink(): boolean;
    uid: number;
    mode: number;
  }>;
}

export interface NvxArtifactSnapshot extends NvxArtifactPaths {
  readonly directory: string;
  readonly manifestPath: string;
  readonly bundlePath: string;
}

export interface NvxPreflightOptions {
  readonly runId: string;
  readonly expectedReleaseTag: string;
  readonly expectedSignerWorkflow?: string;
  readonly manifestPath: string;
  readonly artifactManifestBundlePath: string;
  readonly artifacts: NvxArtifactPaths;
}

export interface NvxPreflightResult {
  readonly manifest: NvxArtifactManifest;
  readonly snapshot: NvxArtifactSnapshot;
  readonly tools: NvxHostToolPaths;
}

export interface NvxPreflightHooks {
  beforeSnapshot(tools: NvxHostToolPaths): Promise<void>;
  snapshotCreated(snapshot: NvxArtifactSnapshot): Promise<void>;
}

export interface NvxPreflightDependencies {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly effectiveUid: number;
  access(filePath: string, mode: number): Promise<void>;
  readFile(filePath: string): Promise<string>;
  lstat(filePath: string): Promise<{
    isFile(): boolean;
    isSymbolicLink(): boolean;
    uid: number;
    mode: number;
    size: number;
  }>;
  sha256(filePath: string): Promise<string>;
  resolveTool(name: NvxHostToolName): Promise<string>;
  verifyAttestation(
    ghPath: string,
    manifestPath: string,
    bundlePath: string,
    signerWorkflow: string,
  ): Promise<void>;
  createSnapshot(
    options: NvxPreflightOptions,
    layout: NvxRunLayout,
  ): Promise<NvxArtifactSnapshot>;
  removeSnapshot(directory: string): Promise<void>;
}

const defaultDependencies: NvxPreflightDependencies = {
  platform: process.platform,
  arch: process.arch,
  effectiveUid: process.geteuid?.() ?? -1,
  access: fs.access,
  readFile: async (filePath) => fs.readFile(filePath, 'utf8'),
  lstat: fs.lstat,
  sha256: calculateSha256,
  resolveTool: resolveTrustedNvxHostTool,
  verifyAttestation: async (ghPath, manifestPath, bundlePath, signerWorkflow) => {
    const result = await execa(ghPath, [
      'attestation',
      'verify',
      manifestPath,
      '--repo', NVX_ARTIFACT_REPOSITORY,
      '--bundle', bundlePath,
      '--signer-workflow', signerWorkflow,
      '--deny-self-hosted-runners',
    ], {
      reject: false,
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
      extendEnv: false,
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `NVX artifact attestation verification failed with code ${result.exitCode}: ` +
        `${result.stderr.trim() || result.stdout.trim()}`,
      );
    }
  },
  createSnapshot: createArtifactSnapshot,
  removeSnapshot: async (directory) => {
    await fs.rm(directory, { recursive: true, force: true });
  },
};

export async function runNvxPreflight(
  options: NvxPreflightOptions,
  dependencies: NvxPreflightDependencies = defaultDependencies,
  hooks?: NvxPreflightHooks,
): Promise<NvxPreflightResult> {
  const layout = createNvxRunLayout(options.runId);
  const expectedSignerWorkflow =
    options.expectedSignerWorkflow ?? NVX_ARTIFACT_SIGNER_WORKFLOW;
  assertNvxRunLayout(layout);
  if (dependencies.platform !== 'linux' || dependencies.arch !== 'x64') {
    throw new Error('NVX preview requires a Linux x86_64 host');
  }
  if (dependencies.effectiveUid !== 0) {
    throw new Error('NVX preview requires effective uid 0');
  }
  await dependencies.access('/dev/kvm', constants.R_OK | constants.W_OK);
  const controllers = new Set(
    (await dependencies.readFile('/sys/fs/cgroup/cgroup.controllers'))
      .trim()
      .split(/\s+/),
  );
  for (const controller of REQUIRED_CGROUP_CONTROLLERS) {
    if (!controllers.has(controller)) {
      throw new Error(`NVX preview requires cgroup v2 controller: ${controller}`);
    }
  }
  if (
    !(await dependencies.readFile('/proc/sys/kernel/seccomp/actions_avail'))
      .split(/\s+/)
      .includes('kill_process')
  ) {
    throw new Error('NVX preview requires seccomp kill_process support');
  }

  const toolEntries = await Promise.all(
    REQUIRED_TOOLS.map(async (name) => [name, await dependencies.resolveTool(name)] as const),
  );
  const tools = Object.fromEntries(toolEntries) as unknown as NvxHostToolPaths;
  await assertTrustedFile(options.manifestPath, 'NVX artifact manifest', false, dependencies);
  await assertTrustedFile(
    options.artifactManifestBundlePath,
    'NVX artifact attestation bundle',
    false,
    dependencies,
  );
  const sourceManifest = parseNvxArtifactManifest(
    await dependencies.readFile(options.manifestPath),
    options.expectedReleaseTag,
    expectedSignerWorkflow,
  );
  assertNvxArtifactBasenames(sourceManifest, options.artifacts);
  const sourceStats = {} as Record<NvxTrustedArtifactName, NvxTrustedFileStat>;
  for (const [name, artifactPath] of Object.entries(options.artifacts) as [
    NvxTrustedArtifactName,
    string,
  ][]) {
    try {
      sourceStats[name] = await assertTrustedFile(
        artifactPath,
        `NVX ${name} artifact`,
        isExecutableArtifact(name),
        dependencies,
      );
    } catch (error) {
      if (name === 'nvx' && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Missing trusted NVX launcher ${artifactPath}; stage the attested nvx executable beside openvmm`);
      }
      throw error;
    }
    assertManifestSize(
      name,
      sourceStats[name].size,
      sourceManifest.artifacts[name].sizeBytes,
      'source',
    );
  }

  await hooks?.beforeSnapshot(tools);
  const snapshot = await dependencies.createSnapshot(options, layout);
  try {
    assertSnapshotLayout(snapshot, layout);
    await hooks?.snapshotCreated(snapshot);
  } catch (error) {
    await dependencies.removeSnapshot(layout.artifactSnapshotDirectory);
    throw error;
  }
  try {
    await assertTrustedFile(
      snapshot.manifestPath,
      'snapshotted NVX artifact manifest',
      false,
      dependencies,
    );
    await assertTrustedFile(
      snapshot.bundlePath,
      'snapshotted NVX artifact attestation bundle',
      false,
      dependencies,
    );
    await dependencies.verifyAttestation(
      tools.gh,
      snapshot.manifestPath,
      snapshot.bundlePath,
      expectedSignerWorkflow,
    );
    const manifest = parseNvxArtifactManifest(
      await dependencies.readFile(snapshot.manifestPath),
      options.expectedReleaseTag,
      expectedSignerWorkflow,
    );
    assertNvxArtifactBasenames(manifest, snapshot);
    for (const name of Object.keys(options.artifacts) as NvxTrustedArtifactName[]) {
      if (
        manifest.artifacts[name].sizeBytes !== sourceManifest.artifacts[name].sizeBytes ||
        manifest.artifacts[name].sha256 !== sourceManifest.artifacts[name].sha256
      ) {
        throw new Error(`Snapshotted NVX ${name} artifact manifest changed`);
      }
    }
    for (const [name, artifactPath] of Object.entries(snapshot) as [string, string][]) {
      if (
        name === 'directory' ||
        name === 'manifestPath' ||
        name === 'bundlePath'
      ) continue;
      const artifactName = name as NvxTrustedArtifactName;
      const snapshotStat = await assertTrustedFile(
        artifactPath,
        `snapshotted NVX ${artifactName} artifact`,
        isExecutableArtifact(artifactName),
        dependencies,
      );
      assertManifestSize(
        artifactName,
        snapshotStat.size,
        manifest.artifacts[artifactName].sizeBytes,
        'snapshotted',
      );
      if (await dependencies.sha256(artifactPath) !== manifest.artifacts[artifactName].sha256) {
        throw new Error(`Snapshotted NVX ${artifactName} artifact digest changed`);
      }
    }
    return { manifest, snapshot, tools };
  } catch (error) {
    await dependencies.removeSnapshot(snapshot.directory);
    throw error;
  }
}

function assertSnapshotLayout(
  snapshot: NvxArtifactSnapshot,
  layout: NvxRunLayout,
): void {
  const expected: NvxArtifactSnapshot = {
    directory: layout.artifactSnapshotDirectory,
    nvx: path.join(layout.artifactSnapshotDirectory, 'nvx'),
    openvmm: path.join(layout.artifactSnapshotDirectory, 'openvmm'),
    kernel: path.join(layout.artifactSnapshotDirectory, 'vmlinux'),
    initramfs: path.join(layout.artifactSnapshotDirectory, 'initramfs.cpio.gz'),
    manifestPath: path.join(layout.artifactSnapshotDirectory, 'manifest.json'),
    bundlePath: path.join(layout.artifactSnapshotDirectory, 'manifest.sigstore.json'),
  };
  for (const key of Object.keys(expected) as (keyof NvxArtifactSnapshot)[]) {
    if (snapshot[key] !== expected[key]) {
      throw new Error(`NVX artifact snapshot ${key} must be ${expected[key]}`);
    }
  }
}

function isExecutableArtifact(name: NvxTrustedArtifactName): boolean {
  return name === 'nvx' || name === 'openvmm';
}

async function assertTrustedFile(
  filePath: string,
  label: string,
  executable: boolean,
  dependencies: NvxPreflightDependencies,
): Promise<NvxTrustedFileStat> {
  if (!path.isAbsolute(filePath)) throw new Error(`${label} path must be absolute`);
  const stat = await dependencies.lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== 0 || stat.size < 1) {
    throw new Error(`${label} must be a non-empty root-owned regular file`);
  }
  if ((stat.mode & 0o022) !== 0) {
    throw new Error(`${label} must not be writable by group or other users`);
  }
  if (executable && (stat.mode & 0o111) === 0) {
    throw new Error(`${label} must be executable`);
  }
  return stat;
}

async function createArtifactSnapshot(
  options: NvxPreflightOptions,
  layout: NvxRunLayout,
): Promise<NvxArtifactSnapshot> {
  await fs.mkdir(NVX_TRUSTED_ARTIFACT_ROOT, { recursive: true, mode: 0o711 });
  const directory = layout.artifactSnapshotDirectory;
  await fs.mkdir(directory, { mode: 0o700 });
  try {
    const copied = {} as Record<NvxTrustedArtifactName, string>;
    for (const name of Object.keys(options.artifacts) as NvxTrustedArtifactName[]) {
      const destination = path.join(directory, path.basename(options.artifacts[name]));
      await fs.copyFile(options.artifacts[name], destination, constants.COPYFILE_EXCL);
      await fs.chmod(destination, isExecutableArtifact(name) ? 0o555 : 0o444);
      copied[name] = destination;
    }
    const manifestPath = path.join(directory, 'manifest.json');
    const bundlePath = path.join(directory, 'manifest.sigstore.json');
    await fs.copyFile(options.manifestPath, manifestPath, constants.COPYFILE_EXCL);
    await fs.copyFile(
      options.artifactManifestBundlePath,
      bundlePath,
      constants.COPYFILE_EXCL,
    );
    await fs.chmod(manifestPath, 0o444);
    await fs.chmod(bundlePath, 0o444);
    await fs.chmod(directory, 0o555);
    return {
      directory,
      nvx: copied.nvx,
      openvmm: copied.openvmm,
      kernel: copied.kernel,
      initramfs: copied.initramfs,
      manifestPath,
      bundlePath,
    };
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function resolveTrustedNvxHostTool(
  name: NvxHostToolName | 'docker',
  dependencies: NvxTrustedToolResolutionDependencies = fs,
): Promise<string> {
  for (const directory of TRUSTED_TOOL_DIRECTORIES) {
    const candidate = path.join(directory, name);
    try {
      const resolved = await dependencies.realpath(candidate);
      if (!TRUSTED_TOOL_DIRECTORIES.includes(
        path.dirname(resolved) as typeof TRUSTED_TOOL_DIRECTORIES[number],
      )) {
        continue;
      }
      const stat = await dependencies.lstat(resolved);
      if (
        stat.isFile() &&
        !stat.isSymbolicLink() &&
        stat.uid === 0 &&
        (stat.mode & 0o022) === 0 &&
        (stat.mode & 0o111) !== 0
      ) return resolved;
    } catch {
      // Continue through the bounded PATH.
    }
  }
  throw new Error(`required trusted NVX host tool "${name}" was not found on PATH`);
}

function assertManifestSize(
  name: NvxTrustedArtifactName,
  actualSize: number,
  expectedSize: number,
  label: 'source' | 'snapshotted',
): void {
  if (actualSize !== expectedSize) {
    throw new Error(
      `${label} NVX ${name} artifact size does not match manifest: ` +
      `expected ${expectedSize}, got ${actualSize}`,
    );
  }
}

async function calculateSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
