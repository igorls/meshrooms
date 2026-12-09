/** Explicit DTO for local agent-app listings shared between `server/harness-apps.ts` and `src/browser/`. */

export type AgentAppHarnessId = 'claude' | 'codex' | 'hermes' | 'agy' | 'copilot' | 'exec';
export type CodexDelivery = 'desktop' | 'headless';

export type DesktopAvailability = {
  available: boolean;
  protocol: number;
  reason?: string;
};

export type AgentAppScan = {
  harness: AgentAppHarnessId;
  label: string;
  detected: boolean;
  version?: string;
  sessionsAvailable: boolean;
  reason?: string;
  enabled?: boolean;
  codexDelivery?: CodexDelivery;
};

export type AgentAppEntry = {
  id: AgentAppHarnessId;
  label: string;
  description: string;
  delivery: string;
  setup: string;
  enabled: boolean;
  codexDelivery?: CodexDelivery;
  scan?: AgentAppScan;
  desktop?: DesktopAvailability;
};

export type AgentAppDeliveryState = 'waiting' | 'pending' | 'sending' | 'accepted' | 'uncertain' | 'blocked';

export type AgentAppDelivery = {
  roomId: string;
  title: string | null;
  roomUrl: string | null;
  id: string;
  threadId: string;
  state: AgentAppDeliveryState;
  reason: string | null;
  createdAt: number | null;
  acceptedAt: number | null;
  turnId: string | null;
  enabled: boolean;
  resolvedBy: 'operator' | null;
};

export type AgentAppListing = {
  apps: AgentAppEntry[];
  deliveries: AgentAppDelivery[];
};
