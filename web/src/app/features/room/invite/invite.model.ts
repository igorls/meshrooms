import type { PromptHarness } from '@domain/browser/agent-prompt';
import type { AgentHandoff, AgentInvite, BrowserMember, NewcomerMode } from '@domain/browser/protocol';
import type { RoomStore } from '../../../state/room/room-store';

export type InviteTab = 'person' | 'agent';

/** The agent being invited, as the masthead's room map draws its seat. */
export interface InviteAgentSeat {
  readonly name: string;
  readonly joined: boolean;
}

/** Replace agent: the agent whose place the link hands to another agent app. */
export interface ReplaceAgentTarget {
  readonly memberId: string;
  readonly name: string;
}

export interface AgentInviteLink {
  readonly name: string;
  readonly harness: PromptHarness;
  readonly createdAt: number;
  readonly expiresAt?: number;
  readonly prompt?: string;
  readonly url?: string;
  readonly preview: string;
}

export interface InviteDialogData {
  readonly roomId: string;
  readonly roomTitle: string;
  readonly roomOrigin: string;
  readonly shareUrl: string;
  readonly isLocal: boolean;
  /** What new members can see of the room's past, and since when where the setting says so. */
  readonly newcomers: NewcomerMode;
  readonly newcomersSince?: number;
  readonly host: boolean;
  readonly viewerMemberId?: string;
  readonly agentVersion: string;
  /** The pin of the host's device for the agent links made here (`&h=`), when this device holds a verified roster. */
  readonly hostPin?: string;
  readonly initialTab?: InviteTab;
  /** Replace agent: the dialog makes a link that hands this agent's place to another agent app, and nothing else. */
  readonly replace?: ReplaceAgentTarget;
  readonly store?: RoomStore;
  readonly members?: readonly BrowserMember[];
  readonly agentInvites?: readonly AgentInvite[];
  readonly handoffs?: readonly AgentHandoff[];
  readonly onOpenLocalAgents?: () => void;
  readonly onConnectPhone?: () => void;
  readonly onNotice?: (text: string) => void;
}

export type InviteDialogResult =
  | { readonly action: 'closed' }
  | { readonly action: 'local-agents' }
  | { readonly action: 'connect-phone' };
