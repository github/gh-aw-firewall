import { createHash, randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { chooseInfrastructureIp, cidrsOverlap } from './ipv4-cidr';
import { createMicrovmNetworkPlan } from './network-plan';
import { createDefaultDependencies, recordHasLiveResources } from './network-reservation-live';
import {
  RESERVATION_VERSION,
  type LiveNetworkResources,
  type ReservationRecord,
} from './network-reservation-types';
import type {
  MicrovmNetworkHostTools,
  MicrovmNetworkPlan,
  MicrovmNetworkPlanOptions,
  MicrovmNetworkReservation,
} from './network-types';

export type { MicrovmNetworkReservationDependencies } from './network-reservation-types';

const RESERVATION_ROOT = '/run/awf-microvm-network';
const SUBNET_COUNT = 1 << 20;

export class MicrovmNetworkReservationRegistry {
  private readonly reservationsDirectory: string;

  constructor(
    private readonly tools: MicrovmNetworkHostTools,
    private readonly root = RESERVATION_ROOT,
    private readonly dependencies = createDefaultDependencies(tools, root),
  ) {
    this.reservationsDirectory = path.join(root, 'reservations');
  }

  async reserve(
    runId: string,
    options: MicrovmNetworkPlanOptions,
    transformPlan: (plan: MicrovmNetworkPlan) => MicrovmNetworkPlan = (plan) => plan,
  ): Promise<MicrovmNetworkReservation> {
    return this.dependencies.withLock(async () => {
      await this.assertPrivateRoot();
      const owner = await this.dependencies.readProcessIdentity();
      const live = await this.dependencies.inspectLiveResources();
      const records = await this.loadAndRecoverRecords(live);
      const reservedSubnets = new Set(records.map(({ record }) => record.guestSubnet));
      const reservedTokens = new Set(records.map(({ record }) => record.resourceToken));
      const reservedInfrastructureIps = new Set(
        records
          .filter(({ record }) => record.infrastructureBridge === options.infrastructureBridge)
          .map(({ record }) => record.infrastructureIp),
      );
      const infrastructureIp = chooseInfrastructureIp(
        options,
        reservedInfrastructureIps,
        live.addresses,
      );
      const initialSubnet = createHash('sha256').update(runId).digest().readUInt32BE(0)
        & (SUBNET_COUNT - 1);

      for (let offset = 0; offset < SUBNET_COUNT; offset += 1) {
        const subnetIndex = (initialSubnet + offset) & (SUBNET_COUNT - 1);
        const resourceToken = this.createUnusedToken(reservedTokens, live);
        const reservationPath = path.join(
          this.reservationsDirectory,
          `${resourceToken}.json`,
        );
        const allocatedPlan = createMicrovmNetworkPlan(runId, options, {
          resourceToken,
          subnetIndex,
          infrastructureIp,
          reservationPath,
        });
        const plan = transformPlan(allocatedPlan);
        assertReservationPlanPreserved(allocatedPlan, plan);
        if (
          reservedSubnets.has(plan.guestSubnet)
          || live.routes.some((route) => cidrsOverlap(route, plan.guestSubnet))
        ) {
          continue;
        }

        const record: ReservationRecord = {
          version: RESERVATION_VERSION,
          leaseId: randomBytes(16).toString('hex'),
          owner,
          runId,
          resourceToken,
          subnetIndex,
          guestSubnet: plan.guestSubnet,
          infrastructureBridge: plan.infrastructureBridge,
          infrastructureIp: plan.infrastructureIp,
          namespaceName: plan.namespaceName,
          hostVethName: plan.hostVethName,
          namespaceVethName: plan.namespaceVethName,
          tapName: plan.tapName,
          createdAt: new Date().toISOString(),
        };
        await this.writeRecordAtomically(reservationPath, record);
        return {
          plan,
          release: () => this.release(record, reservationPath),
        };
      }
      throw new Error('No unused microVM guest subnet is available');
    });
  }

  private async release(record: ReservationRecord, reservationPath: string): Promise<void> {
    await this.dependencies.withLock(async () => {
      await this.assertPrivateRoot();
      const current = await this.readRecord(reservationPath);
      if (
        current.leaseId !== record.leaseId
        || current.resourceToken !== record.resourceToken
        || current.owner.bootId !== record.owner.bootId
        || current.owner.pid !== record.owner.pid
        || current.owner.startTimeTicks !== record.owner.startTimeTicks
      ) {
        throw new Error(
          `Refusing to release microVM network reservation not owned by lease ${record.leaseId}`,
        );
      }
      await fs.rm(reservationPath);
    });
  }

  private async assertPrivateRoot(): Promise<void> {
    await fs.mkdir(this.reservationsDirectory, { recursive: true, mode: 0o700 });
    for (const directory of [this.root, this.reservationsDirectory]) {
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== this.dependencies.expectedOwnerUid) {
        throw new Error(`Unsafe microVM network reservation directory: ${directory}`);
      }
      if ((stat.mode & 0o077) !== 0) await fs.chmod(directory, 0o700);
    }
  }

  private async loadAndRecoverRecords(
    live: LiveNetworkResources,
  ): Promise<Array<{ path: string; record: ReservationRecord }>> {
    const entries = await fs.readdir(this.reservationsDirectory, { withFileTypes: true });
    const records: Array<{ path: string; record: ReservationRecord }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^[0-9a-f]{12}\.json$/.test(entry.name)) continue;
      const reservationPath = path.join(this.reservationsDirectory, entry.name);
      const record = await this.readRecord(reservationPath);
      const ownerAlive = await this.dependencies.isProcessIdentityAlive(record.owner);
      if (!ownerAlive && !recordHasLiveResources(record, live)) {
        await fs.rm(reservationPath);
        continue;
      }
      records.push({ path: reservationPath, record });
    }
    return records;
  }

  private async readRecord(reservationPath: string): Promise<ReservationRecord> {
    const raw = await fs.readFile(reservationPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ReservationRecord>;
    if (
      parsed.version !== RESERVATION_VERSION
      || typeof parsed.leaseId !== 'string'
      || typeof parsed.runId !== 'string'
      || typeof parsed.resourceToken !== 'string'
      || typeof parsed.subnetIndex !== 'number'
      || typeof parsed.guestSubnet !== 'string'
      || typeof parsed.infrastructureBridge !== 'string'
      || typeof parsed.infrastructureIp !== 'string'
      || typeof parsed.namespaceName !== 'string'
      || typeof parsed.hostVethName !== 'string'
      || typeof parsed.namespaceVethName !== 'string'
      || typeof parsed.tapName !== 'string'
      || typeof parsed.createdAt !== 'string'
      || !parsed.owner
      || typeof parsed.owner.bootId !== 'string'
      || typeof parsed.owner.pid !== 'number'
      || typeof parsed.owner.startTimeTicks !== 'string'
    ) {
      throw new Error(`Invalid microVM network reservation: ${reservationPath}`);
    }
    return parsed as ReservationRecord;
  }

  private createUnusedToken(
    reservedTokens: ReadonlySet<string>,
    live: LiveNetworkResources,
  ): string {
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const token = randomBytes(6).toString('hex');
      if (reservedTokens.has(token)) continue;
      const names = [`awfvm-${token}`, `vmh${token}`, `vmn${token}`, `vmt${token}`];
      if (
        names.some((name) => live.namespaces.has(name) || live.interfaces.has(name))
        || live.firewallTokens.has(token)
      ) continue;
      return token;
    }
    throw new Error('Unable to allocate a unique microVM network resource token');
  }

  private async writeRecordAtomically(
    reservationPath: string,
    record: ReservationRecord,
  ): Promise<void> {
    const temporaryPath = `${reservationPath}.${record.leaseId}.tmp`;
    await fs.writeFile(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    try {
      await fs.rename(temporaryPath, reservationPath);
    } catch (error) {
      await fs.rm(temporaryPath, { force: true });
      throw error;
    }
  }
}

export function reserveMicrovmNetworkPlan(
  runId: string,
  options: MicrovmNetworkPlanOptions,
  tools: MicrovmNetworkHostTools,
  transformPlan: (plan: MicrovmNetworkPlan) => MicrovmNetworkPlan = (plan) => plan,
): Promise<MicrovmNetworkReservation> {
  return new MicrovmNetworkReservationRegistry(tools).reserve(runId, options, transformPlan);
}

function assertReservationPlanPreserved(
  allocated: MicrovmNetworkPlan,
  transformed: MicrovmNetworkPlan,
): void {
  const omitNames = ({
    namespaceName: _namespaceName,
    netnsPath: _netnsPath,
    nftTableName: _nftTableName,
    ...plan
  }: MicrovmNetworkPlan) => plan;
  if (
    JSON.stringify(omitNames(allocated)) !==
    JSON.stringify(omitNames(transformed))
  ) {
    throw new Error('microVM network plan transform changed reserved allocation data');
  }
  if (
    !/^[A-Za-z0-9_.-]+$/.test(transformed.namespaceName) ||
    transformed.netnsPath !== `/var/run/netns/${transformed.namespaceName}` ||
    !/^[A-Za-z0-9_]+$/.test(transformed.nftTableName)
  ) {
    throw new Error('microVM network plan transform produced unsafe resource names');
  }
}
