export interface MemberMenuAction {
  readonly id: string;
  readonly label: string;
  readonly tone?: 'default' | 'danger';
  readonly disabled?: boolean;
}

export interface MemberMenuTarget {
  readonly id: string;
  readonly name: string;
}
