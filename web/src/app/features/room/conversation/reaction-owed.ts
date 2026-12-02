import type { BrowserMember } from '@domain/browser/protocol';
import type { ReactionEmoji } from '@domain/browser/reactions';
import type { ReactionSeen } from '../../../state/prefs/reaction-seen';
import type { ReactionOwed } from '../../../ui/reaction-chip/reaction-chip';
import type { ReactionLanding } from '../../../ui/reaction-chip/reaction-landings';

interface OwedInput {
  readonly roomId: string;
  readonly message: { readonly id: string; readonly at: number };
  readonly chip: { readonly emoji: ReactionEmoji; readonly memberIds: readonly string[] };
  /** What landed on the chip while its row was on screen. */
  readonly landing: ReactionLanding | undefined;
  readonly members: readonly BrowserMember[];
  readonly viewerId: string | undefined;
  readonly seen: ReactionSeen;
}

/**
 * The reactions on a chip whose landing this reader has yet to see: those that arrived while the row was on screen,
 * and those by others that this device has never shown, from when the reader was away. The reader's own count only
 * when they arrive here and now.
 */
export function reactionsOwed({ roomId, message, chip, landing, members, viewerId, seen }: OwedInput): readonly ReactionOwed[] {
  const owed: ReactionOwed[] = [];
  for (const memberId of chip.memberIds) {
    const self = memberId === viewerId;
    const live = landing?.by.includes(memberId) ?? false;
    if (!live && (self || !seen.isUnseen(roomId, message.id, message.at, chip.emoji, memberId))) continue;
    const member = members.find(m => m.id === memberId);
    owed.push({
      token: live && landing ? `${memberId}#${String(landing.beat)}` : memberId,
      memberId,
      name: member?.name ?? '',
      agent: member?.role === 'agent',
      self,
    });
  }
  return owed;
}
