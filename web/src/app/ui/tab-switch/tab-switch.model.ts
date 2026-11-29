export type TabSwitchTone = 'default' | 'person' | 'agent' | 'phone';

export interface TabSwitchOption<T = string> {
  readonly value: T;
  readonly label: string;
  readonly description?: string;
  readonly badge?: string;
  readonly tone?: TabSwitchTone;
  readonly disabled?: boolean;
}
