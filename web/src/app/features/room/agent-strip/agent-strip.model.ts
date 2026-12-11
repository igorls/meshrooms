import type { AgentMarkId } from '../../../ui/agent-mark/agent-marks';
import type { MemberView } from '../../../ui/avatar/avatar';

export type AgentActivityKind = 'working' | 'idle' | 'online' | 'relay' | 'quiet' | 'stale' | 'offline';

export interface AgentCardView {
  readonly id: string;
  readonly member: MemberView;
  /** The agent app's mark on the avatar's corner; null when the app is unknown. */
  readonly mark: AgentMarkId | null;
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
  /** Its work-thread surface: 'outcome' (a result) or 'needs-human' (a question for a person), if marked. */
  readonly surface?: string;
  /** The author of the message it replies to: whom a needs-human question waits on. */
  readonly replyToMemberId?: string | null;
}
