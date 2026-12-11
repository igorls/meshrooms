export type AvatarSize = 'xs' | 'sm' | 'md' | 'lg';
export type MemberRole = 'human' | 'agent';
export type MemberPresenceState = 'online' | 'idle' | 'working' | 'relay' | 'offline';

export interface MemberView {
  readonly id: string;
  readonly name: string;
  readonly role: MemberRole;
  readonly avatarUrl?: string | null;
  readonly avatarBlob?: Blob | null;
  readonly avatarHash?: string | null;
  readonly status?: MemberPresenceState;
  readonly quiet?: boolean;
}
