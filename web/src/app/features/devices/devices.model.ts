import type { TranslationNamespaces } from '@angular-translation-service/core';
import type { ControlPeer } from '@domain/browser/control-client';
import type { LocalAgentsApi } from '../../data-plane/protocol.model';
import type { EnrolledMachineRecord, RemoteTurnRecord } from '../../state/devices/control-storage';
import type { MachineHello } from '../../state/devices/devices-store';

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

export interface SessionRoomLink {
  readonly roomId: string;
  readonly title: string | null;
  readonly agentName: string;
  readonly state: string;
}

export interface DeviceCardView {
  readonly record: EnrolledMachineRecord;
  readonly peer: ControlPeer | undefined;
  readonly hello: MachineHello | undefined;
  readonly online: boolean;
  readonly lastSeen: number | undefined;
  readonly trusted: boolean;
  readonly policyEnabled: boolean;
  readonly selectedHarness: HarnessId | null;
  readonly sessionListing: SessionListing | undefined;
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

export function buildRoomsBySessionMap(
  agents: readonly LocalAgent[]
): ReadonlyMap<string, readonly SessionRoomLink[]> {
  const map = new Map<string, SessionRoomLink[]>();
  for (const agent of agents) {
    for (const room of agent.rooms) {
      const sessionId = room.binding.session;
      if (!sessionId) continue;
      const key = `${agent.harness}:${sessionId}`;
      const list = map.get(key) ?? [];
      list.push({
        roomId: room.roomId,
        title: room.title,
        agentName: agent.name,
        state: room.state,
      });
      map.set(key, list);
    }
  }
  return map;
}
