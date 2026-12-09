import { type Task, type TaskStatus } from '../collab';
import { issueNumberAt } from '../markdown';
import { validRepository } from './protocol';
import { domainError } from './errors';
import { newestPerMember } from './markers';
import { isValidTopicTag } from './work-topics';
import { validStateAudience, type StateAudience } from './audience';

/**
 * Browser-room task board. The room service never sees tasks: each change is a signed operation carrying the task's
 * whole state at one revision, sent between devices like a message. Every device folds the same operations the same
 * way, so boards converge; peers exchange their operations when they connect so later arrivals see current tasks.
 */
/** The statuses a task operation carries. Review travels as `doing` plus `review: true` (see `stageOf`). */
export type TaskWireStatus = 'todo' | 'doing' | 'done';
const WIRE_STATUSES: readonly TaskWireStatus[] = ['todo', 'doing', 'done'];
export type TaskBody = {
  kind: 'task'; roomId: string; id: string; deviceId: string; memberId: string; at: number;
  taskId: string; revision: number; title: string; notes: string; status: TaskWireStatus; assigneeId: string | null; removed?: true;
  /**
   * Finished and waiting on a reviewer; only on a `doing` operation. Devices that predate the Review stage don't know
   * the field: they verify it (it is signed with the rest), keep it, and show the task as in progress. An edit from
   * such a device builds a new operation without it, which moves the task back to Doing.
   */
  review?: true;
  /** A linked GitHub issue or pull request; absent when none. */
  issue?: string;
  /** Optional nested topic tag (`a/b/c`); absent when untagged. */
  topicTag?: string;
} & StateAudience;
export type TaskPacket = { body: TaskBody; signature: string };
/** Unsigned envelope for exchanging a board; every operation inside is verified against its own author's device. */
export type BoardSync = { kind: 'board'; roomId: string; ops: TaskPacket[] };
export type TaskChange = { title?: string; notes?: string; status?: TaskStatus; assigneeId?: string | null; issue?: string | null; topicTag?: string | null };

/** A GitHub issue or pull request link, the only kind of link a task carries. */
export const validIssueLink = (v: unknown): v is string => {
  const parts = typeof v === 'string' && v.length <= 200 && /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/[1-9]\d{0,8}$/.exec(v);
  return !!parts && validRepository(parts[1]);
};
const onGitHub = (url: URL) => url.protocol === 'https:' && ['github.com', 'www.github.com'].includes(url.hostname.toLowerCase());
/**
 * The link a task keeps for a pasted issue or pull request: a GitHub link (its comment anchor, query or tab such as
 * /files dropped) or `owner/name#42`, which GitHub forwards to the pull request when 42 is one.
 */
export function issueLinkFrom(text: string): string | undefined {
  const value = text.trim(), short = /^([^\s/#]+\/[^\s/#]+)#([1-9]\d{0,8})$/.exec(value);
  if (short) return validRepository(short[1]) ? `https://github.com/${short[1]}/issues/${short[2]}` : undefined;
  let url: URL; try { url = new URL(value); } catch { return undefined; }
  if (!onGitHub(url)) return undefined;
  const [owner, name, kind, number] = url.pathname.split('/').filter(Boolean), link = `https://github.com/${owner}/${name}/${kind}/${number}`;
  return validIssueLink(link) ? link : undefined;
}
/** `owner/name` from a typed name or any GitHub link inside the repository. */
export function repositoryFrom(text: string): string | undefined {
  const value = text.trim().replace(/\.git$/, '');
  if (validRepository(value)) return value;
  let url: URL; try { url = new URL(value); } catch { return undefined; }
  if (!onGitHub(url)) return undefined;
  const [owner, name = ''] = url.pathname.split('/').filter(Boolean), repository = `${owner}/${name.replace(/\.git$/, '')}`;
  return validRepository(repository) ? repository : undefined;
}
/** GitHub repositories people linked in the conversation, most recently mentioned first. */
export function mentionedRepositories(texts: string[], limit = 5): string[] {
  const found: string[] = [];
  for (const text of [...texts].reverse()) {
    for (const [link] of text.matchAll(/https:\/\/(?:www\.)?github\.com\/[^\s)>\]"'`]+/gi)) {
      const repository = repositoryFrom(link.replace(/[.,;:!?]+$/, ''));
      if (repository && !found.some(r => r.toLowerCase() === repository.toLowerCase())) found.push(repository);
      if (found.length >= limit) return found;
    }
  }
  return found;
}
/** The room's pinned repository when it pins exactly one; with none or several, a bare `#42` is ambiguous. */
export function soleRepository(repositories: readonly string[] | undefined): string | undefined {
  return repositories?.length === 1 && validRepository(repositories[0]) ? repositories[0] : undefined;
}
/**
 * The issue a task title refers to with a bare `#42`, in the room's one pinned repository. Undefined when the room pins
 * no repository or several, or the title has no such reference (see issueNumberAt: `owner/name#42` and `#42abc` are not
 * bare references, and a web link is ignored). With several references the first one counts.
 */
export function issueFromTitle(title: string, repositories: readonly string[] | undefined): string | undefined {
  const repository = soleRepository(repositories);
  if (!repository) return undefined;
  const text = title.replace(/[a-z][a-z\d+.-]*:\/\/\S*/gi, ' ');
  for (let at = text.indexOf('#'); at >= 0; at = text.indexOf('#', at + 1)) {
    const number = issueNumberAt(text, at);
    if (number) return `https://github.com/${repository}/issues/${number}`;
  }
  return undefined;
}
/** `owner/name#42` for a linked issue or pull request. */
export function issueLabel(link: string) {
  const [, owner, name, , number] = new URL(link).pathname.split('/');
  return `${owner}/${name}#${number}`;
}
/** GitHub's own new-issue page, prefilled; the person submits it with their own account, so Meshrooms holds no token. */
export function newIssueUrl(repository: string, title: string, body: string) {
  if (!validRepository(repository)) throw domainError('board-invalid-repository', 'Link a repository as owner/name first.');
  const query = new URLSearchParams({ title, body });
  return `https://github.com/${repository}/issues/new?${query}`;
}

/**
 * The latest time a Date can hold. A signed `at` past it is refused: `toISOString` throws on it, and one such
 * operation, once stored, would stop the room from loading on every device.
 */
export const MAX_TIME = 8_640_000_000_000_000;
export const MAX_TASK_OPS = 5000;
/**
 * Devices compact their board past this many operations, keeping it well under MAX_TASK_OPS and
 * below 0.2.0-beta.18's 2000-op cap until the minimum bridge version advances.
 */
export const COMPACT_AT = 1000;
/** Data channel messages over 20,000 characters are dropped, so exchanged boards are split well below that. */
export const SYNC_CHUNK_CHARS = 15_000;
const id = (value: unknown) => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);

export function validTaskBody(b: any, roomId: string): b is TaskBody {
  return !!b && b.kind === 'task' && b.roomId === roomId && id(b.id) && id(b.taskId) && id(b.memberId)
    && typeof b.deviceId === 'string' && /^[a-f0-9]{64}$/.test(b.deviceId)
    && Number.isSafeInteger(b.at) && b.at > 0 && b.at <= MAX_TIME && Number.isSafeInteger(b.revision) && b.revision >= 1 && b.revision <= 1_000_000
    && typeof b.title === 'string' && !!b.title.trim() && b.title.length <= 120 && typeof b.notes === 'string' && b.notes.length <= 2000
    && WIRE_STATUSES.includes(b.status)
    && (b.assigneeId === null || id(b.assigneeId)) && (b.removed === undefined || b.removed === true)
    && (b.issue === undefined || validIssueLink(b.issue))
    && (b.topicTag === undefined || isValidTopicTag(b.topicTag)) && validStateAudience(b);
}

/**
 * What a device keeps task operations apart by: the signing device and the operation's id, so one member's operation
 * never shadows another's that reuses the same id.
 */
export const taskOpKey = (b: Pick<TaskBody, 'deviceId' | 'id'>) => `${b.deviceId}:${b.id}`;

/**
 * Operations of one task in the order every device applies them: revision, operation id, then signing device. Device
 * clocks never decide a conflict, so a skewed clock cannot win; `at` is shown to people only.
 */
function compare(a: TaskBody, b: TaskBody) {
  return a.revision - b.revision || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0);
}

/**
 * The operations that decide a task, in order: at each revision only its winner counts, so a losing concurrent edit
 * cannot change who is credited with the assignment.
 */
function chain(list: TaskBody[]) {
  const sorted = [...list].sort(compare);
  return sorted.filter((op, i) => sorted[i + 1]?.revision !== op.revision);
}
/** Where the current assignee was set: the chain position after the last operation with a different assignee. */
function assignmentIndex(steps: TaskBody[]) {
  const final = steps.at(-1)!.assigneeId;
  let index = steps.length - 1;
  while (index > 0 && steps[index - 1].assigneeId === final) index--;
  return index;
}
/**
 * The board stage an operation puts its task in: `doing` with the review mark is Review. Any other mark is ignored, not
 * refused, so a device accepts exactly the operations an older one does and every board folds the same.
 */
export const stageOf = (op: Pick<TaskBody, 'status' | 'review'>): TaskStatus => (op.status === 'doing' && op.review === true ? 'review' : op.status);
/** How a stage travels: Review as `doing` plus the mark, which devices that predate it ignore. */
const wireOf = (stage: TaskStatus): Pick<TaskBody, 'status' | 'review'> => (stage === 'review' ? { status: 'doing', review: true } : { status: stage });
/** Where a done task became done: the first of the operations at its end that all say done. */
function finishIndex(steps: TaskBody[]) {
  let index = steps.length - 1;
  while (index > 0 && steps[index - 1].status === 'done') index--;
  return index;
}
/** Where a task in review was handed in: the first of the operations at its end that are all in review. */
function submitIndex(steps: TaskBody[]) {
  let index = steps.length - 1;
  while (index > 0 && stageOf(steps[index - 1]) === 'review') index--;
  return index;
}
function group(ops: TaskBody[]) {
  const byTask = new Map<string, TaskBody[]>();
  for (const op of ops) byTask.set(op.taskId, [...(byTask.get(op.taskId) || []), op]);
  return byTask;
}

/**
 * The current board. The last operation of each task wins, but a removal always wins: once anyone removes a task,
 * a concurrent or later edit made without seeing the removal does not bring it back. Oldest tasks first.
 */
export function foldBoard(ops: TaskBody[]): Task[] {
  const tasks: (Task & { createdAt: number })[] = [];
  for (const [taskId, list] of group(ops)) {
    if (list.some(op => op.removed)) continue;
    const steps = chain(list), last = steps.at(-1)!, assigned = steps[assignmentIndex(steps)];
    const finished = last.status === 'done' ? steps[finishIndex(steps)] : undefined;
    const submitted = stageOf(last) === 'review' ? steps[submitIndex(steps)] : undefined;
    const record = (op: TaskBody) => ({ by: op.memberId, at: new Date(Math.min(op.at, MAX_TIME)).toISOString(), revision: op.revision });
    tasks.push({ id: taskId, title: last.title, notes: last.notes, status: stageOf(last), ...(last.issue ? { issue: last.issue } : {}),
      ...(last.topicTag ? { topicTag: last.topicTag } : {}),
      ...(last.assigneeId ? { assigneeId: last.assigneeId, assignedBy: assigned.memberId, assignedRevision: assigned.revision } : {}),
      ...(finished ? { finished: record(finished) } : {}),
      ...(submitted ? { submitted: record(submitted) } : {}),
      // Who created it is known only from its first revision: a member admitted later may hold a task from a later one on
      // (state-boundary.ts), and its first holder there is not its creator.
      ...(steps[0].revision === 1 ? { createdBy: steps[0].memberId } : {}), updatedBy: last.memberId, updatedAt: new Date(Math.min(last.at, MAX_TIME)).toISOString(), revision: last.revision, createdAt: steps[0].at });
  }
  return tasks.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)).map(({ createdAt: _, ...task }) => task);
}

/** Late edits trail a task by a few revisions; this many recent steps per task keep deciding them after compaction. */
const KEPT_TAIL = 32;

/**
 * One line of task history for the conversation, as of `at`. A field is set only when it changed; a null assignee
 * means unassigned. `updated` stands for a change whose previous state is no longer known.
 */
export type TaskEvent = {
  id: string; deviceId?: string; taskId: string; memberId: string; at: number; title: string;
  created?: true; removed?: true; updated?: true; renamedFrom?: string; status?: TaskStatus; assigneeId?: string | null; notes?: true;
  /** The issue the change linked, or null when it unlinked one. */
  issue?: string | null;
};
/** Composite `(deviceId, id)` key for a task timeline event, falling back to bare `id` when `deviceId` is absent. */
export const taskEventKey = (ev: { id: string; deviceId?: string }) => ev.deviceId ? `${ev.deviceId}:${ev.id}` : ev.id;
/** Consecutive changes by one person to one task within this window read as one line. */
export const TASK_EVENT_WINDOW = 120_000;

/**
 * Task history, one line per change that decided the board: each winning operation compared with the one before it.
 * A run of quick changes by the same person becomes one line describing the net change. Compaction drops operations,
 * so a change whose predecessor is gone is reported only as an update, and its intermediate steps not at all.
 */
export function taskTimeline(ops: TaskBody[]): TaskEvent[] {
  const events: TaskEvent[] = [];
  for (const list of group(ops).values()) {
    const sorted = [...list].sort(compare), removal = sorted.find(op => op.removed);
    const steps = chain(sorted.filter(op => !op.removed && (!removal || compare(op, removal) < 0)));
    const lines: TaskEvent[] = [];
    let start = 0;
    steps.forEach((last, i) => {
      const next = steps[i + 1];
      if (next && next.memberId === last.memberId && next.revision === last.revision + 1 && next.at - last.at <= TASK_EVENT_WINDOW) return;
      const first = steps[start], before = steps[start - 1]; start = i + 1;
      const line: TaskEvent = { id: last.id, deviceId: last.deviceId, taskId: last.taskId, memberId: last.memberId, at: last.at, title: last.title };
      if (!before) Object.assign(line, first.revision === 1 ? { created: true } : { updated: true }, first.revision === 1 && last.status !== 'todo' ? { status: stageOf(last) } : {}, first.revision === 1 && last.assigneeId ? { assigneeId: last.assigneeId } : {},
        first.revision === 1 && last.issue ? { issue: last.issue } : {});
      else if (before.revision + 1 !== first.revision) line.updated = true;
      else {
        if (before.title !== last.title) line.renamedFrom = before.title;
        if (stageOf(before) !== stageOf(last)) line.status = stageOf(last);
        if (before.assigneeId !== last.assigneeId) line.assigneeId = last.assigneeId;
        if (before.notes !== last.notes) line.notes = true;
        if ((before.issue ?? null) !== (last.issue ?? null)) line.issue = last.issue ?? null;
        if (Object.keys(line).length === 6) return; // Changed and changed back.
      }
      lines.push(line);
    });
    if (removal) {
      const previous = lines.at(-1);
      if (previous?.memberId === removal.memberId && removal.at - previous.at <= TASK_EVENT_WINDOW) lines.pop();
      lines.push({ id: removal.id, deviceId: removal.deviceId, taskId: removal.taskId, memberId: removal.memberId, at: removal.at, title: removal.title, removed: true });
    }
    events.push(...lines);
  }
  return events.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || ((a.deviceId ?? '') < (b.deviceId ?? '') ? -1 : (a.deviceId ?? '') > (b.deviceId ?? '') ? 1 : 0) || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
}

/**
 * Removal markers each member keeps on a board after compaction (see markers.ts). A board holds at most MAX_TASK_OPS
 * operations, so this is small enough that twenty-five members at their share leave room for the live tasks.
 */
export const MAX_REMOVALS_PER_MEMBER = 100;

/**
 * Drops operations no longer needed to fold the same board, so a busy room stays under MAX_TASK_OPS. Per task it keeps
 * the first chain step, the steps around the assignment and the last KEPT_TAIL steps; a removed task keeps those of its
 * removals that are among their own members' newest `maxRemovals`, and goes with its last remembered removal. Operations are only dropped, never rewritten, so every signature still verifies. A late edit at a kept revision
 * wins or loses exactly as it would against the full history, so task content always converges; assignment credit
 * converges too unless an edit arrives more than KEPT_TAIL revisions late. Callers compact only when the board grows large.
 */
export function compactBoard<T extends { body: TaskBody }>(packets: T[], maxRemovals = MAX_REMOVALS_PER_MEMBER): T[] {
  const keep = new Set<string>(), removals: TaskBody[] = [];
  for (const list of group(packets.map(p => p.body)).values()) {
    // Every removal of a task counts against the member who signed it. Keeping only one per task would let anyone sign
    // another removal of someone else's removed task that sorts first, have it counted against their own share, and
    // so make that person's removal forgettable on purpose.
    const removed = list.filter(op => op.removed);
    if (removed.length) { removals.push(...removed); continue; }
    const steps = chain(list), at = assignmentIndex(steps);
    for (const index of [0, at - 1, at]) if (index >= 0) keep.add(taskOpKey(steps[index]));
    for (let index = Math.max(at, steps.length - KEPT_TAIL); index < steps.length; index++) keep.add(taskOpKey(steps[index]));
  }
  for (const key of newestPerMember(removals, maxRemovals)) keep.add(key);
  return packets.filter(p => keep.has(taskOpKey(p.body)));
}

/** Live (non-removed) tasks one member may hold on a board (see capLiveTasks). */
export const MAX_LIVE_TASKS_PER_MEMBER = 200;

/**
 * How far past the highest revision a device holds for a task an incoming operation may be. Revisions are capped at
 * 1,000,000 (validTaskBody), so an operation signed near the cap would freeze the task: nobody could sign the next one.
 * An honest device always signs its current revision + 1, so a receiver sees a larger step only across edits it missed
 * or that compaction dropped; compaction keeps each task's first step, its assignment and its last 32 steps, so a gap
 * over 1,000 needs a single task edited more than 1,000 times between kept steps. Contiguous 1-step chains (`rev <= prev + 1`)
 * in a batch are always allowed, while non-contiguous jumps are bounded against the pre-batch baseline so stepping
 * +1,000 repeatedly inside a single sync envelope cannot freeze a task.
 */
export const MAX_REVISION_JUMP = 1000;

/** The highest revision a task this device holds nothing of may start from under a newcomer boundary (withinRevisionJump). */
export const MAX_FIRST_SEEN_REVISION = 1_000_000 - MAX_REVISION_JUMP;

/**
 * The incoming operations whose revisions stay contiguous or within MAX_REVISION_JUMP of the pre-batch baseline: the
 * highest revision held for the task, or 0 for a task this device holds nothing of.
 *
 * `boundaryFrom`: this device's member is under the newcomer boundary (state-boundary.ts): history for newcomers is off
 * in its verified roster and the roster records its join time, given here. It is handed a task only from the operations
 * written since it joined, which may start far past revision 1, so a task it holds nothing of takes as its baseline the
 * lowest incoming revision dated at or after that time and at most MAX_FIRST_SEEN_REVISION, less one. An operation dated
 * before the member joined was not held back by the boundary and sets no baseline; nor does one so near the cap that the
 * task could not be edited after it. Every other device keeps the baseline 0.
 */
export function withinRevisionJump<T extends { body: TaskBody }>(held: TaskBody[], incoming: T[], options: { boundaryFrom?: number } = {}): T[] {
  const baseHighest = new Map<string, number>();
  for (const op of held) baseHighest.set(op.taskId, Math.max(baseHighest.get(op.taskId) ?? 0, op.revision));
  const firstSeen = new Map<string, number>();
  for (const { body: b } of incoming) {
    if (b.at >= (options.boundaryFrom ?? Infinity) && b.revision <= MAX_FIRST_SEEN_REVISION) firstSeen.set(b.taskId, Math.min(firstSeen.get(b.taskId) ?? b.revision, b.revision));
  }
  const highest = new Map(baseHighest);
  const accepted = new Set<T>();
  for (const op of [...incoming].sort((a, b) => compare(a.body, b.body))) {
    const base = baseHighest.get(op.body.taskId) ?? (firstSeen.get(op.body.taskId) ?? 1) - 1;
    const current = highest.get(op.body.taskId) ?? 0;
    if (op.body.revision > current + 1 && op.body.revision > base + MAX_REVISION_JUMP) continue;
    highest.set(op.body.taskId, Math.max(current, op.body.revision)); accepted.add(op);
  }
  return incoming.filter(op => accepted.has(op));
}

/**
 * The operations of a board that keep each member to `cap` live (non-removed) tasks, so one member can't fill
 * MAX_TASK_OPS alone. A live task counts against the member who signed its first chain step; each member keeps their
 * oldest `cap` (by that step's time, then id) and the rest of their live tasks are dropped whole. The rule depends only
 * on the operations, never on the order they arrived in, so devices holding the same operations keep the same tasks,
 * and a task kept from a larger set is kept from every smaller one: a device that dropped a task gets it back from the
 * next exchange if it is among its member's oldest after all. Anyone may remove any task, so whoever signs a task's
 * first step gains nothing a removal wouldn't give them. Removed tasks don't count (MAX_REMOVALS_PER_MEMBER bounds them).
 *
 * Under a newcomer boundary (`boundaryFrom`, as withinRevisionJump takes it), a task whose first held step is not its
 * first revision and is dated at or after the boundary counts against nobody: a member admitted after the task was
 * created holds it from a later edit, whose signer is not its creator. Only MAX_TASK_OPS bounds those. On every other
 * device, and for every other task, the task counts against whoever signed its first held step.
 */
export function capLiveTasks<T extends { body: TaskBody }>(ops: T[], options: { boundaryFrom?: number; cap?: number } = {}): T[] {
  const cap = options.cap ?? MAX_LIVE_TASKS_PER_MEMBER;
  const byMember = new Map<string, { taskId: string; first: TaskBody }[]>();
  for (const [taskId, list] of group(ops.map(op => op.body))) {
    if (list.some(op => op.removed)) continue;
    const first = chain(list)[0], tasks = byMember.get(first.memberId);
    if (first.revision > 1 && first.at >= (options.boundaryFrom ?? Infinity)) continue;
    if (tasks) tasks.push({ taskId, first }); else byMember.set(first.memberId, [{ taskId, first }]);
  }
  const dropped = new Set<string>();
  for (const tasks of byMember.values()) {
    if (tasks.length <= cap) continue;
    tasks.sort((a, b) => a.first.at - b.first.at || (a.first.id < b.first.id ? -1 : a.first.id > b.first.id ? 1 : 0)
      || (a.first.deviceId < b.first.deviceId ? -1 : a.first.deviceId > b.first.deviceId ? 1 : 0)
      || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
    for (const { taskId } of tasks.slice(cap)) dropped.add(taskId);
  }
  return dropped.size ? ops.filter(op => !dropped.has(op.body.taskId)) : ops;
}

/** Whether `body`, signed by this device, leaves its member within MAX_LIVE_TASKS_PER_MEMBER on the board `held`. */
export function mayAddTask(held: TaskBody[], body: TaskBody, cap = MAX_LIVE_TASKS_PER_MEMBER): boolean {
  return capLiveTasks([...held, body].map(b => ({ body: b })), { cap }).some(op => op.body === body);
}

/**
 * The unsigned body for creating (no current task) or changing a task; the caller signs and sends it.
 *
 * `repositories` are the room's pinned ones. A task created, or retitled, with a bare `#42` in its title links that
 * issue when the room pins exactly one repository (issueFromTitle), unless the change sets `issue` itself or the task
 * already links one. A retitle links only a reference its old title didn't have, so a link someone removed stays removed.
 */
export function taskBody(input: { roomId: string; deviceId: string; memberId: string; current?: Task; taskId?: string; change: TaskChange; removed?: boolean; repositories?: readonly string[] }): TaskBody {
  const { current, change } = input;
  const title = (change.title ?? current?.title ?? '').trim(), notes = (change.notes ?? current?.notes ?? '').trim();
  if (!title || title.length > 120) throw domainError('task-title-invalid', 'Give the task a title of up to 120 characters.');
  if (notes.length > 2000) throw domainError('task-notes-too-long', 'Keep task notes to 2,000 characters.');
  let issue = change.issue !== undefined ? change.issue : current?.issue ?? null;
  if (change.issue === undefined && !issue && change.title !== undefined && !input.removed) {
    const found = issueFromTitle(title, input.repositories);
    if (found && (!current || found !== issueFromTitle(current.title, input.repositories))) issue = found;
  }
  if (issue !== null && !validIssueLink(issue)) throw domainError('task-issue-invalid', 'Link a GitHub issue or pull request, like https://github.com/owner/name/issues/42.');
  const topicTag = change.topicTag !== undefined ? change.topicTag : current?.topicTag ?? null;
  if (topicTag !== null && !isValidTopicTag(topicTag)) throw new Error('Invalid topic tag.');
  return { kind: 'task', roomId: input.roomId, id: crypto.randomUUID(), deviceId: input.deviceId, memberId: input.memberId, at: Date.now(),
    taskId: current?.id ?? input.taskId ?? crypto.randomUUID(), revision: (current?.revision ?? 0) + 1, title, notes,
    ...wireOf(change.status ?? current?.status ?? 'todo'), assigneeId: change.assigneeId !== undefined ? change.assigneeId : current?.assigneeId ?? null,
    ...(issue ? { issue } : {}), ...(topicTag ? { topicTag } : {}), ...(input.removed ? { removed: true as const } : {}) };
}

/** Split a board into sync envelopes that stay under the data channel limit. */
export function syncChunks(roomId: string, ops: TaskPacket[]): BoardSync[] {
  const chunks: BoardSync[] = []; let current: TaskPacket[] = [], size = 0;
  for (const op of ops) {
    const length = JSON.stringify(op).length;
    if (current.length && size + length > SYNC_CHUNK_CHARS) { chunks.push({ kind: 'board', roomId, ops: current }); current = []; size = 0; }
    current.push(op); size += length;
  }
  if (current.length) chunks.push({ kind: 'board', roomId, ops: current });
  return chunks;
}
