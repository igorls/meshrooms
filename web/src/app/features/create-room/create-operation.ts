import { INVITE_ERRORS } from '@domain/browser/protocol';
import type { DataPlane } from '../../data-plane/data-plane';
import type { RoomCommands } from '../../state/rooms/room-commands';

/** A room being made: its id is fixed before the first try, so a retry or a reload makes the same room, not a second. */
export interface PendingCreate {
  readonly id: string;
  readonly name: string;
  readonly title: string;
}

export const PENDING_CREATE_PREF = 'pending-create';

export function isPendingCreate(value: unknown): value is PendingCreate {
  if (!value || typeof value !== 'object') return false;
  return (
    'id' in value &&
    'name' in value &&
    'title' in value &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.title === 'string'
  );
}

/** The error's code, when the room service gave one. */
export function errorCode(err: unknown): string {
  const raw = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
  return typeof raw === 'string' ? raw : '';
}

/** The room service wants an invite code, or turned the one it got down. */
export function isInviteError(err: unknown): boolean {
  return (INVITE_ERRORS as readonly string[]).includes(errorCode(err));
}

/**
 * Asks the room service to make the room. A create whose answer was lost may still have made it: when the room
 * answers for this browser afterwards, that counts as made.
 */
export async function createRoom(
  plane: DataPlane,
  commands: RoomCommands,
  operation: PendingCreate,
  extra: { readonly label: string; readonly invite?: string }
): Promise<void> {
  try {
    await commands.run(operation.id, 'create', {
      name: operation.name,
      title: operation.title,
      label: extra.label,
      ...(extra.invite ? { invite: extra.invite } : {}),
    });
  } catch (err) {
    const recovered = await plane.command(operation.id, 'status', { session: crypto.randomUUID() }).catch(() => null);
    if (!recovered?.memberId) throw err;
  }
}
