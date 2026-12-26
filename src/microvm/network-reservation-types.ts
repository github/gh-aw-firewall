export const RESERVATION_VERSION = 1;

export interface ProcessIdentity {
  readonly bootId: string;
  readonly pid: number;
  readonly startTimeTicks: string;
}

export interface ReservationRecord {
  readonly version: typeof RESERVATION_VERSION;
  readonly leaseId: string;
  readonly owner: ProcessIdentity;
  readonly runId: string;
  readonly resourceToken: string;
  readonly subnetIndex: number;
  readonly guestSubnet: string;
  readonly infrastructureBridge: string;
  readonly infrastructureIp: string;
  readonly namespaceName: string;
  readonly hostVethName: string;
  readonly namespaceVethName: string;
  readonly tapName: string;
  readonly createdAt: string;
}

export interface LiveNetworkResources {
  readonly namespaces: ReadonlySet<string>;
  readonly interfaces: ReadonlySet<string>;
  readonly routes: readonly string[];
  readonly addresses: ReadonlySet<string>;
  readonly firewallTokens: ReadonlySet<string>;
}

export interface MicrovmNetworkReservationDependencies {
  readonly expectedOwnerUid: number;
  readProcessIdentity(): Promise<ProcessIdentity>;
  isProcessIdentityAlive(identity: ProcessIdentity): Promise<boolean>;
  withLock<T>(operation: () => Promise<T>): Promise<T>;
  inspectLiveResources(): Promise<LiveNetworkResources>;
}
