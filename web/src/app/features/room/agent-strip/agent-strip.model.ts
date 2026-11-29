import type { MemberView } from '../../../ui/avatar/avatar';

export type AgentActivityKind = 'working' | 'idle' | 'online' | 'quiet' | 'stale' | 'offline';

export interface AgentCardView {
  readonly id: string;
  readonly member: MemberView;
  readonly name: string;
  readonly title: string;
  readonly age: string;
  readonly taskId?: string;
  readonly taskTitle?: string;
  readonly replyMessageId?: string;
  readonly replyAuthorsText?: string;
}

export interface AgentMessageSummary {
  readonly id: string;
  readonly memberId: string;
  readonly at?: number;
}
