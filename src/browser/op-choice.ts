// Which operation a device keeps under one key when its author signed two different ones. Devices keep one operation
// per key (signing device and id, or member and id for topic curation); keeping whichever arrived first would let an
// author who signs two bodies under one key split the room for good, each device folding its own. So the choice goes by
// content: the body whose signed bytes hash lower, the same on every device that has seen both, whatever the order.
import { MAX_TASK_OPS, capLiveTasks, taskOpKey, validTaskBody, withinRevisionJump, type TaskPacket } from './board';
import { validOffers } from './direct';
import { validAttachments } from './files';
import { mergeHistoryMessages } from './history-exchange';
import { maxSeqByDevice, messageKey, validHistoryFields, withinSeqJump, type HistoryPacket } from './history-sync';
import { verify } from './protocol';
import { capReactions, validReactionBody, type ReactionPacket } from './reactions';
import { isRetracted, mayRetract, opKey, retractTargetKey, retractedStub, validRetractBody, type RetractPacket } from './retractions';
import { sha256Hex } from './sha256';
import { validateThreadFields } from './work-threads';
import { isValidTopicTag } from './work-topics';
import type { SavedMessage } from './peers';

/** The bytes a body's signature covers (protocol.ts encode, sign and verify): its JSON as sent. */
const signed = (body: unknown) => JSON.stringify(body);

/**
 * Whether `incoming` (validly signed, under the same key as `held`) replaces `held`: when nothing is held, or its signed
 * body differs and hashes lower. The same body signed again (a new signature over the same bytes) changes nothing.
 */
export function supersedes(held: { body: unknown } | undefined, incoming: { body: unknown }): boolean {
  if (!held) return true;
  const a = signed(held.body), b = signed(incoming.body);
  return a !== b && sha256Hex(b) < sha256Hex(a);
}

/**
 * `incoming` merged into `held` by `key`, one operation per key (supersedes): new keys appended in order, a lower body
 * replacing the one held in place. `changed` lists the operations taken (appended or replacing).
 */
export function chooseByKey<T extends { body: unknown }>(held: readonly T[], incoming: readonly T[], key: (op: T) => string): { next: T[]; changed: T[] } {
  const next = [...held], at = new Map<string, number>(), changed: T[] = [];
  next.forEach((op, i) => at.set(key(op), i));
  for (const op of incoming) {
    const k = key(op), i = at.get(k);
    if (i === undefined) { at.set(k, next.length); next.push(op); changed.push(op); }
    else if (supersedes(next[i], op)) { next[i] = op; changed.push(op); }
  }
  return { next, changed };
}

/**
 * Admits incoming task operations by `(deviceId, id)` (taskOpKey), keeping the lower signed-body hash on equivocation,
 * enforcing `withinRevisionJump` against non-replaced held state, and preserving a held operation if its replacement
 * would itself be dropped by `capLiveTasks`.
 */
export function selectTaskOps<T extends TaskPacket>(
  held: readonly T[],
  incoming: readonly TaskPacket[],
  under: { boundaryFrom?: number } = {},
): { admitted: TaskPacket[]; next: (T | TaskPacket)[] } {
  const { changed } = chooseByKey<TaskPacket>(held, incoming, p => taskOpKey(p.body));
  if (!changed.length) return { admitted: [], next: [...held] };
  const replacing = new Set(changed.map(p => taskOpKey(p.body)));
  const baseHeld = held.filter(p => !replacing.has(taskOpKey(p.body))).map(p => p.body);
  const jumped = withinRevisionJump(baseHeld, changed, under);
  if (!jumped.length) return { admitted: [], next: [...held] };
  const merged = chooseByKey<T | TaskPacket>(held, jumped, p => taskOpKey(p.body)).next;
  const capped = capLiveTasks(merged, under);
  const keptKeys = new Set(capped.map(p => taskOpKey(p.body)));
  const admitted = jumped.filter(p => keptKeys.has(taskOpKey(p.body)));
  if (!admitted.length) return { admitted: [], next: [...held] };
  if (admitted.length === jumped.length) return { admitted, next: capped };
  return { admitted, next: capLiveTasks(chooseByKey<T | TaskPacket>(held, admitted, p => taskOpKey(p.body)).next, under) };
}

/**
 * Merges incoming verified reaction operations into `ready` (held live messages) and `pending` (unknown messages),
 * keeping the lower signed-body hash per `(deviceId, id)` across both sets and enforcing `capReactions`.
 */
export function mergeReactionOps(
  ready: readonly ReactionPacket[],
  pending: readonly ReactionPacket[],
  incoming: readonly ReactionPacket[],
  isLive?: (messageId: string) => boolean,
  isRetractedOnly?: (messageId: string) => boolean,
): {
  nextReady: ReactionPacket[];
  readyChanged: boolean;
  remainingPending: ReactionPacket[];
  droppedPendingKeys: string[];
  toPark: ReactionPacket[];
} {
  const workingReady = [...ready];
  const workingPending = [...pending];
  const droppedPendingKeys: string[] = [];
  const toPark: ReactionPacket[] = [];
  let readyChanged = false;
  for (const op of chooseByKey([], incoming, p => opKey(p.body)).next) {
    const k = opKey(op.body);
    const readyIdx = workingReady.findIndex(p => opKey(p.body) === k);
    const pendingIdx = readyIdx >= 0 ? -1 : workingPending.findIndex(p => opKey(p.body) === k);
    const prev = readyIdx >= 0 ? workingReady[readyIdx] : pendingIdx >= 0 ? workingPending[pendingIdx] : undefined;
    if (!supersedes(prev, op)) continue;
    const retractedTarget = !!isRetractedOnly?.(op.body.messageId);
    const liveTarget = !isLive || isLive(op.body.messageId);
    if (liveTarget || retractedTarget) {
      const candidate = [...workingReady];
      if (readyIdx >= 0) candidate[readyIdx] = op;
      else candidate.push(op);
      const capped = capReactions(candidate, undefined, isRetractedOnly);
      if (prev && !capped.some(p => opKey(p.body) === k)) continue;
      if (pendingIdx >= 0) { workingPending.splice(pendingIdx, 1); droppedPendingKeys.push(k); }
      if (readyIdx >= 0) workingReady[readyIdx] = op;
      else workingReady.push(op);
      readyChanged = true;
      continue;
    }
    if (readyIdx >= 0) { workingReady.splice(readyIdx, 1); readyChanged = true; }
    if (pendingIdx >= 0) { workingPending.splice(pendingIdx, 1); droppedPendingKeys.push(k); }
    toPark.push(op);
  }
  const nextReady = readyChanged ? capReactions(workingReady, undefined, isRetractedOnly) : [...ready];
  if (readyChanged && nextReady.length === ready.length && nextReady.every((p, i) => p === ready[i])) {
    readyChanged = false;
  }
  return { nextReady, readyChanged, remainingPending: workingPending, droppedPendingKeys, toPark };
}

type SignerLookup = (deviceId: string, at: number) => { publicKey: string; memberId: string } | undefined;

export async function verifyRetractionSync(
  roomId: string,
  heldOps: readonly RetractPacket[],
  incoming: readonly unknown[],
  messages: readonly { packet: { body: Parameters<typeof mayRetract>[1] } }[] | undefined,
  signerFor: SignerLookup,
): Promise<RetractPacket[]> {
  const accepted: RetractPacket[] = [], seen = new Set<string>();
  const held = new Map(heldOps.map(op => [retractTargetKey(op.body), op]));
  for (const op of incoming as RetractPacket[]) {
    if (!validRetractBody(op?.body, roomId) || typeof op.signature !== 'string') continue;
    const prev = held.get(retractTargetKey(op.body));
    if (!supersedes(prev, op)) continue;
    const raw = JSON.stringify(op.body);
    if (seen.has(raw)) continue;
    const author = signerFor(op.body.deviceId, op.body.at);
    if (!author || op.body.memberId !== author.memberId) continue;
    if (await verify(author.publicKey, op.body, op.signature)) {
      seen.add(raw);
      accepted.push({ body: op.body, signature: op.signature });
    }
  }
  return accepted;
}

export async function verifyReactionSync(
  roomId: string,
  heldOps: readonly ReactionPacket[],
  incoming: readonly unknown[],
  signerFor: SignerLookup,
): Promise<ReactionPacket[]> {
  const accepted: ReactionPacket[] = [];
  const held = new Map(heldOps.map(op => [opKey(op.body), op]));
  for (const op of incoming as ReactionPacket[]) {
    if (!validReactionBody(op?.body, roomId) || typeof op.signature !== 'string') continue;
    const k = opKey(op.body);
    if (!supersedes(held.get(k), op)) continue;
    const author = signerFor(op.body.deviceId, op.body.at);
    if (!author || op.body.memberId !== author.memberId) continue;
    if (await verify(author.publicKey, op.body, op.signature)) {
      const clean = { body: op.body, signature: op.signature };
      held.set(k, clean);
      accepted.push(clean);
    }
  }
  return chooseByKey([], accepted, op => opKey(op.body)).next;
}

export async function verifyBoardSync(
  roomId: string,
  heldOps: readonly TaskPacket[],
  incoming: readonly unknown[],
  signerFor: SignerLookup,
): Promise<TaskPacket[]> {
  const accepted: TaskPacket[] = [];
  const held = new Map(heldOps.map(op => [taskOpKey(op.body), op]));
  for (const op of incoming as TaskPacket[]) {
    if (!validTaskBody(op?.body, roomId) || typeof op.signature !== 'string') continue;
    const k = taskOpKey(op.body), prev = held.get(k);
    if (!prev && held.size >= MAX_TASK_OPS) continue;
    if (!supersedes(prev, op)) continue;
    const author = signerFor(op.body.deviceId, op.body.at);
    if (!author || op.body.memberId !== author.memberId) continue;
    if (await verify(author.publicKey, op.body, op.signature)) {
      const clean = { body: op.body, signature: op.signature };
      held.set(k, clean);
      accepted.push(clean);
    }
  }
  return chooseByKey([], accepted, op => taskOpKey(op.body)).next;
}

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export async function verifyAndMergeHistory(
  roomId: string,
  messages: readonly SavedMessage[],
  retractOps: readonly RetractPacket[],
  packet: HistoryPacket,
  now: () => number,
  signerFor: (deviceId: string, at: number, memberId: string) => { publicKey: string; memberId: string } | undefined,
  allowHistory: (memberId: string) => boolean,
): Promise<{ merged: SavedMessage[]; added: SavedMessage[]; hadConflict: boolean; droppedByQuota: boolean }> {
  const held = new Map(messages.map(m => [messageKey(m.packet.body.deviceId, m.packet.body.id), m]));
  const conflicted = new Set<string>();
  const baseMaxSeq = maxSeqByDevice(messages);
  const batchAnchor = new Map<string, number>();
  const accepted: SavedMessage[] = [];
  let droppedByQuota = false;
  for (const entry of packet.entries) {
    const b = entry?.body;
    if (!b || b.kind !== 'message' || b.roomId !== roomId || !UUID_RE.test(b.id) || typeof b.deviceId !== 'string') continue;
    const key = messageKey(b.deviceId, b.id), prev = held.get(key);
    if (prev && (isRetracted(prev) || prev.conflict || conflicted.has(key) || JSON.stringify(prev.packet.body) === JSON.stringify(b))) continue;
    if (typeof entry.signature !== 'string') continue;
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 4000 || !Number.isSafeInteger(b.at) || b.at < 0 || b.at > 8_640_000_000_000_000) continue;
    if (b.replyTo !== undefined && !UUID_RE.test(b.replyTo)) continue;
    if (b.attachments !== undefined && !validAttachments(b.attachments)) continue;
    if (b.offers !== undefined && !validOffers(b.offers)) continue;
    if (!validHistoryFields(b)) continue;
    if (!validateThreadFields({ id: b.id, threadId: b.threadId, surface: b.surface })) continue;
    if (b.topicTag !== undefined && !isValidTopicTag(b.topicTag)) continue;
    const maxHeld = baseMaxSeq.get(b.deviceId) ?? batchAnchor.get(b.deviceId) ?? 0;
    if (!withinSeqJump(b.seq, maxHeld)) continue;
    const author = signerFor(b.deviceId, b.at, b.memberId);
    if (!author || b.memberId !== author.memberId) continue;
    if (!await verify(author.publicKey, b, entry.signature)) continue;
    if (!allowHistory(b.memberId)) {
      droppedByQuota = true;
      continue;
    }
    const rawSaved: SavedMessage = { packet: { body: b as SavedMessage['packet']['body'], signature: entry.signature }, targets: [], receipts: [], receivedAt: now(), replicated: true };
    const saved = retractOps.some(op => mayRetract(op.body, b)) ? retractedStub(rawSaved) : rawSaved;
    if (prev) {
      if (isRetracted(saved)) continue;
      conflicted.add(key);
    } else {
      held.set(key, saved);
    }
    if (typeof b.seq === 'number' && !baseMaxSeq.has(b.deviceId) && !batchAnchor.has(b.deviceId)) batchAnchor.set(b.deviceId, b.seq);
    accepted.push(saved);
  }
  if (!accepted.length) return { merged: [...messages], added: [], hadConflict: false, droppedByQuota };
  const { messages: merged, added, conflicted: hadConflict } = mergeHistoryMessages(messages, accepted);
  return { merged, added, hadConflict, droppedByQuota };
}
