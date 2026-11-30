import type { IconName } from '../icon/icons';

export type TabSwitchTone = 'default' | 'person' | 'agent' | 'phone';

export interface TabSwitchOption<T = string> {
  readonly value: T;
  readonly label: string;
  readonly description?: string;
  /** Shown instead of the label on narrow screens (cards variant). */
  readonly compactLabel?: string;
  readonly icon?: IconName;
  readonly badge?: string;
  readonly tone?: TabSwitchTone;
  readonly disabled?: boolean;
}
