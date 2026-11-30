import type { PromptHarness } from '@domain/browser/agent-prompt';
import type { AgentInvite, BrowserMember } from '@domain/browser/protocol';
import type { RoomStore } from '../../../state/room/room-store';
import type { PhoneAsking, RecentRoom } from '../../phone/phone';

export type InviteTab = 'person' | 'agent' | 'phone';

/** The agent being invited, as the masthead's room map draws its seat. */
export interface InviteAgentSeat {
  readonly name: string;
  readonly joined: boolean;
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

export interface PhoneTabData {
  readonly rooms: readonly RecentRoom[];
  readonly name: string;
  readonly device?: string;
  readonly asking?: PhoneAsking;
  readonly onUseCode?: () => void;
}

export interface InviteDialogData {
  readonly roomId: string;
  readonly roomTitle: string;
  readonly roomOrigin: string;
  readonly shareUrl: string;
  readonly isLocal: boolean;
  readonly historyForNewcomers: boolean;
  readonly host: boolean;
  readonly viewerMemberId?: string;
  readonly agentVersion: string;
  readonly initialTab?: InviteTab;
  readonly phone?: PhoneTabData;
  readonly store?: RoomStore;
  readonly members?: readonly BrowserMember[];
  readonly agentInvites?: readonly AgentInvite[];
  readonly onOpenLocalAgents?: () => void;
  readonly onNavigatePhoneCode?: () => void;
  readonly onNotice?: (text: string) => void;
}

export type InviteDialogResult =
  | { readonly action: 'closed' }
  | { readonly action: 'local-agents' }
  | { readonly action: 'phone-code' };
