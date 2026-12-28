import type { TranslationNamespaces } from '@angular-translation-service/core';
import type { ControlPeer } from '@domain/browser/control-client';
import type { LocalAgentsApi } from '../../data-plane/protocol.model';
import type { MachineRecord, RemoteTurnRecord } from '../../state/devices/control-storage';
import type {
  HermesBindRequest,
  HermesControlRequest,
  HermesRemoteAgent,
  MachineHello,
} from '../../state/devices/devices-store';
import type { SessionRoomLink } from '../../state/local/session-rooms';

export { buildRoomsBySessionMap, type SessionRoomLink } from '../../state/local/session-rooms';
export type { HermesBindRequest, HermesControlRequest, HermesRemoteAgent };

export type HarnessScan = Awaited<ReturnType<LocalAgentsApi['harnesses']>>[number];
export type HarnessId = HarnessScan['harness'];
export type SessionListing = Awaited<ReturnType<LocalAgentsApi['sessions']>>;
export type HarnessSession = SessionListing['sessions'][number];
export type LocalAgent = Awaited<ReturnType<LocalAgentsApi['list']>>['agents'][number];

export type DevicesText = TranslationNamespaces['devices'];

export type MachineFilter = 'all' | 'online' | 'trusted';

export interface SelectedSessionTarget {
  readonly kind: 'remote';
  readonly machineDevice: string;
  readonly harness: HarnessId;
  readonly sessionId: string;
}

export interface EnrolDialogData {
  readonly offerDeviceId?: string;
  readonly defaultBrowserName?: string;
}

export interface DeviceCardView {
  readonly record: MachineRecord;
  readonly peer: ControlPeer | undefined;
  readonly hello: MachineHello | undefined;
  readonly online: boolean;
  readonly lastSeen: number | undefined;
  readonly trusted: boolean;
  readonly policyEnabled: boolean;
  readonly selectedHarness: HarnessId | null;
  readonly sessionListing: SessionListing | undefined;
  readonly hermesAgents?: readonly HermesRemoteAgent[];
}

export interface SessionPaneContext {
  readonly machineDevice: string;
  readonly machineName: string;
  readonly online: boolean;
  readonly trusted: boolean;
  readonly policyEnabled: boolean;
  readonly harnessAllowed: boolean;
  readonly harness: HarnessId;
  readonly harnessLabel: string;
  readonly session: HarnessSession | undefined;
  readonly sessionId: string;
  readonly roomsServed: readonly SessionRoomLink[];
  readonly turns: readonly RemoteTurnRecord[];
}

/** Where a linked machine stands, as the list says it in one phrase. */
export type MachineState = 'ready' | 'checking' | 'offline' | 'needsApproval' | 'remoteOff';

export function machineStateOf(machine: DeviceCardView): MachineState {
  if (!machine.online) return 'offline';
  if (!machine.hello) return 'checking';
  if (!machine.trusted) return 'needsApproval';
  if (!machine.policyEnabled) return 'remoteOff';
  return 'ready';
}
