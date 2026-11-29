export interface SegmentedRadioOption<T = string> {
  readonly value: T;
  readonly label: string;
  readonly disabled?: boolean;
}
