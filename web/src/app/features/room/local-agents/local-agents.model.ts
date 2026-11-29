import type { LocalAgentsApi } from '../../../data-plane/protocol.model';

export type HarnessScan = Awaited<ReturnType<LocalAgentsApi['harnesses']>>[number];
export type HarnessId = HarnessScan['harness'];
export type LocalAgent = Awaited<ReturnType<LocalAgentsApi['list']>>['agents'][number];
export type AgentRoom = LocalAgent['rooms'][number];
export type AgentBinding = AgentRoom['binding'];
export type SessionListing = Awaited<ReturnType<LocalAgentsApi['sessions']>>;
export type HarnessSession = SessionListing['sessions'][number];

export interface PendingSessionApproval {
  readonly sessionId: string;
  readonly title: string | null;
  readonly until: number;
}

export interface CreateLocalAgentInput {
  readonly name: string;
  readonly harness: HarnessId;
  readonly model?: string;
}

export interface LocalAgentFocusRequest {
  readonly id: string;
  readonly at: number;
}
