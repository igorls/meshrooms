import type { IconName } from '../../../ui/icon/icons';

export type AttentionChipKind = 'message' | 'decision' | 'task' | 'role-vacant';

export interface AttentionChipView {
  readonly kind: AttentionChipKind;
  readonly icon: IconName;
  readonly label: string;
  readonly quoted?: string;
  readonly suffix?: string;
  readonly title: string;
}
