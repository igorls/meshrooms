import type { LocalAgentsApi } from '../../data-plane/protocol.model';

export type HarnessScan = Awaited<ReturnType<LocalAgentsApi['harnesses']>>[number];
export type HarnessId = HarnessScan['harness'];
export type SessionListing = Awaited<ReturnType<LocalAgentsApi['sessions']>>;
export type LocalAgent = Awaited<ReturnType<LocalAgentsApi['list']>>['agents'][number];
