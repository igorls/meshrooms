export type StepStatus = 'done' | 'now' | 'todo' | 'bad';

export interface StepItem {
  readonly status: StepStatus;
  readonly label: string;
  readonly note?: string;
}
