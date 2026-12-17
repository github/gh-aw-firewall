import { join } from 'path';
import type { MicrovmNetworkPlan } from '../microvm/network';
import { MICROVM_SCRATCH_INIT_GUEST_PATH } from '../microvm/scratch-init';
import type { CloudHypervisorOptions } from '../types/runtime-options';
import {
  validateCloudHypervisorExports,
  type CloudHypervisorDirectoryExport,
  type CloudHypervisorExportValidationOptions,
} from './exports';
import { hasReadOnlyWorkspaceMountPlan } from './filesystem-write-enforcement';
import {
  CLOUD_HYPERVISOR_GUEST_CID,
  computeCloudHypervisorLandlockRules,
} from './launcher';
import {
  CLOUD_HYPERVISOR_GUEST_VSOCK_PORT,
  type CloudHypervisorEnclaveResourceProfile,
  type CloudHypervisorManagerGuestConfig,
  type CloudHypervisorRunPaths,
} from './manager-types';
import { CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES } from './workload-profile';
import type { VirtiofsdDevice } from './virtiofsd';

const CLOUD_HYPERVISOR_GUEST_SUPERVISOR = '/usr/sbin/awf-supervisor';

export interface CloudHypervisorVmConfigInput {
  server?: boolean;
  browser?: boolean;
  config: CloudHypervisorOptions;
  paths: CloudHypervisorRunPaths;
  networkPlan?: MicrovmNetworkPlan;
  guestConfig?: CloudHypervisorManagerGuestConfig;
  enclaveResources?: CloudHypervisorEnclaveResourceProfile;
  fsDevices?: readonly VirtiofsdDevice[];
}

/**
 * Builds the Cloud Hypervisor `vm.create` payload (CPU/memory sizing, boot
 * payload, disks, tap-backed NIC, vsock and Landlock rules) for one run.
 */
export function buildCloudHypervisorVmConfig({
  config,
  paths,
  networkPlan,
  guestConfig,
  enclaveResources,
  fsDevices = [],
  server = false,
  browser = false,
}: CloudHypervisorVmConfigInput) {
  if (server && browser) {
    throw new Error('Cloud Hypervisor VM cannot be both server and browser');
  }
  const isolatedEnclave = server || browser;
  if (isolatedEnclave && (networkPlan || guestConfig || fsDevices.length || enclaveResources)) {
    throw new Error(
      `Cloud Hypervisor ${browser ? 'browsers' : 'servers'} cannot attach networking, exports or a command channel`,
    );
  }
  const profileResources = guestConfig?.enclaveResources;
  if (profileResources || enclaveResources) {
    const resources = profileResources;
    const expected = resources
      ? CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES[resources.role]
      : undefined;
    if (
      !resources ||
      enclaveResources !== resources ||
      !expected ||
      Object.keys(expected).length !== Object.keys(resources).length ||
      Object.keys(expected).some((key) => (
        expected[key as keyof typeof expected] !==
        resources[key as keyof CloudHypervisorEnclaveResourceProfile]
      )) ||
      !guestConfig
    ) {
      throw new Error('Cloud Hypervisor enclave VM limits must match its closed guest resource profile');
    }
  }
  const effectiveResources = profileResources;
  const vmMemoryMiB = effectiveResources?.memoryMiB ?? config.memoryMib;
  const vmVcpuCount = effectiveResources?.vcpuCount ?? config.vcpuCount;
  const landlockRules = computeCloudHypervisorLandlockRules({
    kernelPath: paths.kernelPath,
    rootfsPath: paths.rootfsPath,
    runDirectory: paths.runDirectory,
    apiSocketPath: paths.apiSocketPath,
    vsockSocketPath: paths.vsockSocketPath,
    ...(networkPlan ? { tapName: networkPlan.tapName } : {}),
  });
  return {
    cpus: {
      boot_vcpus: vmVcpuCount,
      max_vcpus: vmVcpuCount,
    },
    memory: {
      size: vmMemoryMiB * 1024 * 1024,
      ...(fsDevices.length > 0 ? { shared: true } : {}),
    },
    payload: {
      kernel: paths.kernelPath,
      ...(isolatedEnclave ? {
        cmdline: `console=ttyS0 reboot=k panic=0 root=/dev/vda rootfstype=ext4 ro init=${CLOUD_HYPERVISOR_GUEST_SUPERVISOR} ${browser ? 'awf.browser=1' : 'awf.server=1'}`,
      } : {}),
      ...(guestConfig
        ? { cmdline: buildSupervisorBootArgs(networkPlan, guestConfig, config.scratchMib) }
        : {}),
    },
    disks: [{
      id: 'rootfs',
      path: paths.rootfsPath,
      readonly: isolatedEnclave || Boolean(effectiveResources),
      image_type: 'Raw' as const,
    }, ...(isolatedEnclave ? [{
      id: browser ? 'browser' : 'server',
      path: join(paths.runDirectory, browser ? 'browser.raw' : 'server.raw'),
      readonly: true,
      image_type: 'Raw' as const,
    }] : [])],
    ...(fsDevices.length > 0
      ? {
          fs: fsDevices.map((device) => ({
            tag: device.export.tag,
            socket: device.socketPath,
            num_queues: 1,
            queue_size: 1024,
          })),
        }
      : {}),
    ...(networkPlan
      ? {
          net: [{
            id: 'net0',
            tap: networkPlan.networkInterface.host_dev_name,
            mac: networkPlan.networkInterface.guest_mac ?? '',
            // This fully-software path cannot complete partial offloads.
            offload_tso: false,
            offload_ufo: false,
            offload_csum: false,
          }],
        }
      : {}),
    rng: { src: '/dev/urandom' },
    serial: { mode: 'File' as const, file: paths.serialLogPath },
    console: { mode: 'Off' as const },
    ...(guestConfig || isolatedEnclave
      ? { vsock: { cid: CLOUD_HYPERVISOR_GUEST_CID, socket: paths.vsockSocketPath } }
      : {}),
    watchdog: false,
    landlock_enable: true,
    landlock_rules: landlockRules,
  };
}

export function buildSupervisorBootArgs(
  networkPlan: MicrovmNetworkPlan | undefined,
  guestConfig: CloudHypervisorManagerGuestConfig,
  scratchMib?: number,
): string {
  if (scratchMib !== undefined && (
    !Number.isInteger(scratchMib) || scratchMib < 1 || scratchMib > 0xffffffff
  )) {
    throw new Error('Cloud Hypervisor scratch MiB must be an integer in 1-4294967295');
  }
  const port = guestConfig.vsockPort ?? CLOUD_HYPERVISOR_GUEST_VSOCK_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Cloud Hypervisor guest vsock port must be in 1-65535: ${port}`);
  }
  const workspaceMount = guestConfig.workspaceMount === undefined
    ? '/workspace'
    : guestConfig.workspaceMount;
  return [
    'console=ttyS0',
    'reboot=k',
    'panic=0',
    'root=/dev/vda',
    'rootfstype=ext4',
    'rootflags=data=ordered',
    guestConfig.enclaveResources ? 'ro' : 'rw',
    ...(networkPlan ? ['net.ifnames=0', 'biosdevname=0'] : []),
    `init=${scratchMib !== undefined && !guestConfig.enclaveResources
      ? MICROVM_SCRATCH_INIT_GUEST_PATH
      : CLOUD_HYPERVISOR_GUEST_SUPERVISOR}`,
    ...(guestConfig.enclaveResources
      ? [`awf.enclave-role=${guestConfig.enclaveResources.role}`]
      : []),
    ...(!networkPlan ? ['awf.network-mode=none'] : []),
    ...(workspaceMount ? [`awf.workspace-mount=${workspaceMount}`] : []),
    `awf.virtiofs=${encodeVirtiofsBootArg(guestConfig.exports, {
      allowReadOnlyWorkspace: hasReadOnlyWorkspaceMountPlan(guestConfig.mountEnforcement),
      requireWorkspace: workspaceMount !== null,
      ...(workspaceMount === null ? { maxExports: 6 } : {}),
    })}`,
    `awf.vsock-port=${port}`,
    ...(networkPlan
      ? [
          `awf.guest-ip=${networkPlan.guestIp}`,
          `awf.guest-prefix=${networkPlan.guestPrefixLength}`,
          `awf.guest-gateway=${networkPlan.guestGatewayIp}`,
          'awf.guest-interface=eth0',
        ]
      : []),
  ].join(' ');
}

export function encodeVirtiofsBootArg(
  exports: readonly CloudHypervisorDirectoryExport[],
  options: CloudHypervisorExportValidationOptions = {},
): string {
  const encoded = validateCloudHypervisorExports(exports, options)
    .map((entry) => (
      `${entry.tag}:${Buffer.from(entry.target).toString('base64url')}:${entry.mode}`
    ))
    .join(';');
  if (Buffer.byteLength(encoded) > 4096) {
    throw new Error('Cloud Hypervisor virtio-fs boot argument exceeds 4096 bytes');
  }
  return encoded;
}
