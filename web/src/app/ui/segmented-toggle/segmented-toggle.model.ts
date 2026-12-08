export type SegmentedToggleTone = 'default' | 'todo' | 'doing' | 'review' | 'done';

export interface SegmentedToggleOption<T = string> {
  readonly value: T;
  readonly label: string;
  readonly tone?: SegmentedToggleTone;
  readonly disabled?: boolean;
  /** A hint in the app's tooltip: what choosing this option does. */
  readonly tooltip?: string;
}
