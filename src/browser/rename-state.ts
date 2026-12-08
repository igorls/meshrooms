import { cleanDisplayName, confusableSkeleton, foldDisplayName, isReservedDisplayName, type BrowserMember, type RenameNotice } from './protocol';

/** The longest agent name; the same limit as when an agent joins. */
export const MAX_AGENT_NAME = 64;
/** The longest person name; the same limit as when a person joins. */
export const MAX_PERSON_NAME = 80;
/** The longest room name; the same limit as when the room is made. */
export const MAX_ROOM_TITLE = 80;

/**
 * Whether this person may rename this agent: the host may rename any agent, and a person the agent they operate.
 * An agent can't rename itself. The room service decides again; this only decides what to offer.
 */
export function canRenameAgent(member: BrowserMember, self: BrowserMember | undefined, ownerId: string | undefined): boolean {
  if (!self || member.role !== 'agent' || (self.role ?? 'human') !== 'human') return false;
  return self.id === ownerId || member.operatorId === self.id;
}

/**
 * Whether this person may replace the agent app behind this agent ("Replace agent"): only the person who operates it,
 * the host included only for the agents they operate. The room service decides again; this only decides what to offer.
 */
export function canReplaceAgent(member: BrowserMember, self: BrowserMember | undefined): boolean {
  if (!self || member.role !== 'agent' || (self.role ?? 'human') !== 'human') return false;
  return member.operatorId === self.id;
}

/** Whether this person may rename themselves (people change only their own name). */
export function canRenameSelf(member: BrowserMember, self: BrowserMember | undefined): boolean {
  if (!self || member.role === 'agent' || (self.role ?? 'human') !== 'human') return false;
  return member.id === self.id;
}

/**
 * What is wrong with this name for this member, in words for the person, or undefined when it is fine. These are the
 * room service's rules (cleaned like a joining name, at most 64 chars for agents / 80 for people, unique by case- and
 * width-folded name, and `agents` + viewer pronouns reserved), so the person hears it before asking. A new name that
 * only changes case or spacing of its own is fine. `reserved` lists names the room holds for others, such as unused
 * agent links.
 */
export function renameProblem(raw: string, member: BrowserMember, members: BrowserMember[], reserved: string[] = []): string | undefined {
  const isAgent = member.role === 'agent';
  const max = isAgent ? MAX_AGENT_NAME : MAX_PERSON_NAME;
  const name = cleanDisplayName(raw);
  if (!name) return 'Enter a name.';
  if (name.length > max) return `Use ${max} characters or fewer.`;
  if (foldDisplayName(name) === 'agents' || confusableSkeleton(name) === 'agents') return '“agents” is reserved: @agents addresses every agent. Choose another name.';
  if (isReservedDisplayName(name)) return 'That name is reserved. Choose another name.';
  if (name === member.name) return isAgent ? 'That is already its name.' : 'That is already your name.';
  const folded = foldDisplayName(name);
  const skeleton = confusableSkeleton(name);
  const collides = (other: string) => foldDisplayName(other) === folded || confusableSkeleton(other) === skeleton;
  if (members.some(m => m.id !== member.id && collides(m.name)) || reserved.some(collides)) return 'Someone in this room already uses that name. Choose a different name.';
  return undefined;
}

/**
 * The timeline line for a rename notice (`"You renamed agent “Codex” to “Scout”"`, or `"Morel is now Ana"` for
 * self-renames). `nameOf` gives a member's current name, or nothing once they left.
 */
export function renameLine(notice: RenameNotice, selfId: string | undefined, nameOf: (id: string) => string | undefined): string {
  if (notice.memberId === notice.by) {
    return notice.by === selfId
      ? `You changed your name from “${notice.from}” to “${notice.to}”`
      : `${notice.from} is now ${notice.to}`;
  }
  const by = notice.by === selfId ? 'You' : nameOf(notice.by) ?? 'A former member';
  return `${by} renamed agent “${notice.from}” to “${notice.to}”`;
}
