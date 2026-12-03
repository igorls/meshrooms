/**
 * Local Multi-Writer Undo / Redo & Revert Compiler (`src/browser/canvas/undo.ts`).
 *
 * Implements:
 * - `01-model-and-protocol.md` §9.1 ("undo only your own changes", Stewen & Kleppmann, PaPoC 2024):
 *   Each gesture records the pre-gesture winning values of every register it touched.
 *   Undoing emits forward compensating sub-ops ONLY for registers whose current winning write
 *   still belongs to that gesture; registers overwritten by someone else are skipped and reported.
 * - Redo stack captured at undo time and cleared on any new gesture.
 * - `01` §7.4 **Revert this agent's changes**: single-step batch revert of all ops carrying an agent
 *   call's `gesture` ID, preserving any subsequent human edits (`someKept`).
 * - `01` §7.4 **Restore this version**: forward compensating diff from a target commit's folded state
 *   to current state, preserving offline concurrent edits outside the frontier.
 *
 * Pure TypeScript with zero runtime dependencies.
 */

import type { FugueMaxDoc, FugueSubOp } from '../vfs/fuguemax';
import { CANVAS_UNDO_STACK_MAX } from './constants';
import type {
  CanvasActorRole,
  CanvasFoldOpInput,
  CanvasFoldState,
  CanvasObjectState,
  CanvasRegisterEntry,
  CanvasRegisters,
  CanvasSubOp,
} from './types';
import { foldCanvasOps } from './fold';

export type UndoRegisterRecord = {
  objectId: string;
  register: string;
  beforeValue: unknown;
  afterValue: unknown;
  /** True if the register existed before the gesture; false if created during the gesture. */
  existedBefore: boolean;
};

export type UndoTextRecord = {
  objectId: string;
  beforeText: string;
  afterText: string;
};

export type UndoGestureOwner = {
  memberId?: string;
  authorRole?: CanvasActorRole;
};

export type UndoGestureEntry = {
  gestureId: string;
  /** Optional owner scoping (`01` §7.4 / S7): ensures a reused gesture ID by another actor never matches. */
  ownerMemberId?: string;
  ownerRole?: CanvasActorRole;
  /** Objects newly created in this gesture (undo deletes them unless modified by someone else). */
  createdIds: string[];
  /** Per-register before/after snapshots for objects modified in this gesture. */
  registerChanges: UndoRegisterRecord[];
  /** Canvas-level register changes (title / archived). */
  canvasChanges: Array<{ key: 'title' | 'archived'; beforeValue: unknown; afterValue: unknown }>;
  /** Text changes on text-bearing objects. */
  textChanges: UndoTextRecord[];
  /** Pre-gesture parent/x/y/z for moved objects. */
  moves: Array<{
    objectId: string;
    before: { parent: string; x: number; y: number; z: string };
    after: { parent: string; x: number; y: number; z: string };
  }>;
};

function matchesGestureOwner(
  reg: CanvasRegisterEntry | undefined,
  gestureId: string,
  ownerMemberId?: string,
  ownerRole?: CanvasActorRole,
): boolean {
  if (!reg || reg.gesture !== gestureId) return false;
  if (ownerMemberId !== undefined && reg.memberId !== ownerMemberId) return false;
  if (ownerRole !== undefined && reg.authorRole !== ownerRole) return false;
  return true;
}

export type CompiledCompensation = {
  subs: CanvasSubOp[];
  /** Members whose subsequent writes were preserved instead of overwritten. */
  keptByMembers: string[];
  someKept: boolean;
  /** Inverse entry (for pushing onto redo or undo stack). */
  inverseEntry?: UndoGestureEntry;
};

/** Helper to plan minimal FugueMax replacement sub-ops from current doc text to `targetText`. */
export function planTextReplaceSubOps(
  doc: FugueMaxDoc | undefined,
  objectId: string,
  targetText: string,
  deviceId: string,
): { counterStart: number; ops: FugueSubOp[] } | null {
  const current = doc ? doc.getText() : '';
  if (current === targetText) return null;
  const counterStart = doc ? doc.nextCounterFor(deviceId) : 0;
  const ops: FugueSubOp[] = [];
  if (doc && current.length > 0) {
    const delOp = doc.planDeleteAt(0, [...current].length);
    ops.push(delOp);
  }
  if (targetText.length > 0) {
    // Insert at start (parent: null, side: 'R').
    ops.push({
      t: 'ins',
      parent: null,
      side: 'R',
      rightOrigin: null,
      text: targetText,
    });
  }
  if (ops.length === 0) return null;
  return { counterStart, ops };
}

/**
 * Captures an `UndoGestureEntry` by comparing the folded state immediately BEFORE a gesture
 * and the folded state immediately AFTER that gesture.
 */
export function captureGestureEntry(
  gestureId: string,
  beforeState: CanvasFoldState,
  afterState: CanvasFoldState,
  owner?: UndoGestureOwner,
): UndoGestureEntry {
  const ownerMemberId = owner?.memberId;
  const ownerRole = owner?.authorRole;
  const createdIds: string[] = [];
  const registerChanges: UndoRegisterRecord[] = [];
  const canvasChanges: UndoGestureEntry['canvasChanges'] = [];
  const textChanges: UndoTextRecord[] = [];
  const moves: UndoGestureEntry['moves'] = [];

  for (const key of ['title', 'archived'] as const) {
    const afterReg = afterState.canvasRegisters[key];
    if (matchesGestureOwner(afterReg, gestureId, ownerMemberId, ownerRole)) {
      const beforeVal = key === 'title' ? beforeState.title : beforeState.archived;
      const afterVal = key === 'title' ? afterState.title : afterState.archived;
      if (beforeVal !== afterVal) {
        canvasChanges.push({ key, beforeValue: beforeVal, afterValue: afterVal });
      }
    }
  }

  for (const [id, afterObj] of afterState.objects) {
    const beforeObj = beforeState.objects.get(id);
    if (!beforeObj) {
      if (
        matchesGestureOwner(afterObj.registers.parent, gestureId, ownerMemberId, ownerRole)
        || matchesGestureOwner(afterObj.registers.pos, gestureId, ownerMemberId, ownerRole)
      ) {
        createdIds.push(id);
      }
      continue;
    }

    // Track move if parent changed in this gesture.
    if (
      matchesGestureOwner(afterObj.registers.parent, gestureId, ownerMemberId, ownerRole)
      && beforeObj.parent !== afterObj.parent
    ) {
      moves.push({
        objectId: id,
        before: { parent: beforeObj.parent, x: beforeObj.x, y: beforeObj.y, z: beforeObj.zKey },
        after: { parent: afterObj.parent, x: afterObj.x, y: afterObj.y, z: afterObj.zKey },
      });
    }

    for (const [regKey, afterEntry] of Object.entries(afterObj.registers)) {
      if (!matchesGestureOwner(afterEntry, gestureId, ownerMemberId, ownerRole)) continue;
      if (regKey === 'parent') continue; // Handled via `moves`.
      if (regKey === 'text') {
        if (beforeObj.text !== afterObj.text) {
          textChanges.push({ objectId: id, beforeText: beforeObj.text, afterText: afterObj.text });
        }
        continue;
      }
      const beforeEntry = beforeObj.registers[regKey];
      registerChanges.push({
        objectId: id,
        register: regKey,
        beforeValue: beforeEntry?.value,
        afterValue: afterEntry.value,
        existedBefore: beforeEntry !== undefined,
      });
    }
  }

  return {
    gestureId,
    ...(ownerMemberId !== undefined ? { ownerMemberId } : {}),
    ...(ownerRole !== undefined ? { ownerRole } : {}),
    createdIds,
    registerChanges,
    canvasChanges,
    textChanges,
    moves,
  };
}

/**
 * Compiles forward compensating sub-ops to undo `entry` against `currentState`,
 * strictly respecting the "undo only your own changes" rule (`01` §9.1).
 */
export function compileUndoForEntry(
  entry: UndoGestureEntry,
  currentState: CanvasFoldState,
  textDocs: ReadonlyMap<string, FugueMaxDoc>,
  deviceId: string,
  newGestureId: string,
): CompiledCompensation {
  const subs: CanvasSubOp[] = [];
  const keptBy = new Set<string>();
  const redoCreated: string[] = [];
  const redoRegisters: UndoRegisterRecord[] = [];
  const redoCanvas: UndoGestureEntry['canvasChanges'] = [];
  const redoText: UndoTextRecord[] = [];
  const redoMoves: UndoGestureEntry['moves'] = [];

  const isOwned = (reg: CanvasRegisterEntry | undefined): boolean =>
    matchesGestureOwner(reg, entry.gestureId, entry.ownerMemberId, entry.ownerRole);

  // 1. Canvas-level title / archived
  for (const ch of entry.canvasChanges) {
    const cur = currentState.canvasRegisters[ch.key];
    if (cur && !isOwned(cur)) {
      keptBy.add(cur.memberId);
      continue;
    }
    subs.push({
      t: 'canvas',
      set: ch.key === 'title' ? { title: String(ch.beforeValue ?? '') } : { archived: Boolean(ch.beforeValue) },
    });
    redoCanvas.push({ key: ch.key, beforeValue: ch.afterValue, afterValue: ch.beforeValue });
  }

  // 2. Created objects -> emit `del` unless someone else changed them since
  for (const id of entry.createdIds) {
    const curObj = currentState.objects.get(id);
    if (!curObj || curObj.deleted) continue;
    const touchedByOther = Object.values(curObj.registers).some(r => !isOwned(r));
    if (touchedByOther) {
      for (const r of Object.values(curObj.registers)) {
        if (!isOwned(r)) keptBy.add(r.memberId);
      }
      continue;
    }
    subs.push({ t: 'del', id });
    redoRegisters.push({
      objectId: id,
      register: 'deleted',
      beforeValue: false,
      afterValue: true,
      existedBefore: true,
    });
  }

  // 3. Moves -> emit reverse `move` if parent register still owned by gesture
  const movedObjectIds = new Set<string>();
  for (const mv of entry.moves) {
    const curObj = currentState.objects.get(mv.objectId);
    if (!curObj) continue;
    const curParentReg = curObj.registers.parent;
    if (curParentReg && !isOwned(curParentReg)) {
      keptBy.add(curParentReg.memberId);
      continue;
    }
    movedObjectIds.add(mv.objectId);
    subs.push({
      t: 'move',
      id: mv.objectId,
      parent: mv.before.parent,
      x: mv.before.x,
      y: mv.before.y,
      z: mv.before.z,
    });
    redoMoves.push({ objectId: mv.objectId, before: mv.after, after: mv.before });
  }

  // 4. Per-register changes -> restore only if register still won by `entry.gestureId` + owner
  const setByObject = new Map<string, Partial<CanvasRegisters>>();
  for (const rc of entry.registerChanges) {
    const curObj = currentState.objects.get(rc.objectId);
    if (!curObj) continue;
    if (movedObjectIds.has(rc.objectId) && (rc.register === 'pos' || rc.register === 'z')) continue;
    const curReg = curObj.registers[rc.register];
    if (curReg && !isOwned(curReg)) {
      keptBy.add(curReg.memberId);
      continue;
    }
    if (rc.register === 'deleted') {
      const targetDeleted = Boolean(rc.beforeValue);
      subs.push(targetDeleted ? { t: 'del', id: rc.objectId } : { t: 'undel', id: rc.objectId });
      redoRegisters.push({
        objectId: rc.objectId,
        register: 'deleted',
        beforeValue: rc.afterValue,
        afterValue: targetDeleted,
        existedBefore: true,
      });
      continue;
    }
    if (!rc.existedBefore || rc.beforeValue === undefined) continue;
    let bag = setByObject.get(rc.objectId);
    if (!bag) {
      bag = {};
      setByObject.set(rc.objectId, bag);
    }
    (bag as Record<string, unknown>)[rc.register] = rc.beforeValue;
    redoRegisters.push({
      objectId: rc.objectId,
      register: rc.register,
      beforeValue: rc.afterValue,
      afterValue: rc.beforeValue,
      existedBefore: true,
    });
  }
  for (const [id, set] of setByObject) {
    subs.push({ t: 'set', id, set });
  }

  // 5. Text changes -> FugueMax forward inverse only if text register still owned by gesture
  for (const tc of entry.textChanges) {
    const curObj = currentState.objects.get(tc.objectId);
    if (!curObj) continue;
    const curTextReg = curObj.registers.text;
    if (curTextReg && !isOwned(curTextReg)) {
      keptBy.add(curTextReg.memberId);
      continue;
    }
    const planned = planTextReplaceSubOps(textDocs.get(tc.objectId), tc.objectId, tc.beforeText, deviceId);
    if (planned) {
      subs.push({ t: 'text', id: tc.objectId, counterStart: planned.counterStart, ops: planned.ops });
      redoText.push({ objectId: tc.objectId, beforeText: tc.afterText, afterText: tc.beforeText });
    }
  }

  const keptByMembers = [...keptBy].sort((a, b) => (a < b ? -1 : 1));
  return {
    subs,
    keptByMembers,
    someKept: keptByMembers.length > 0,
    inverseEntry: {
      gestureId: newGestureId,
      createdIds: redoCreated,
      registerChanges: redoRegisters,
      canvasChanges: redoCanvas,
      textChanges: redoText,
      moves: redoMoves,
    },
  };
}

/**
 * Local in-memory undo/redo stack (up to 100 gestures, `01` §9.1).
 */
export class CanvasUndoStack {
  private undoEntries: UndoGestureEntry[] = [];
  private redoEntries: UndoGestureEntry[] = [];
  constructor(private readonly maxDepth = CANVAS_UNDO_STACK_MAX) {}

  get canUndo(): boolean {
    return this.undoEntries.length > 0;
  }

  get canRedo(): boolean {
    return this.redoEntries.length > 0;
  }

  get undoCount(): number {
    return this.undoEntries.length;
  }

  get redoCount(): number {
    return this.redoEntries.length;
  }

  /** Records a new local gesture and clears the redo stack (`01` §9.1). */
  push(entry: UndoGestureEntry): void {
    this.undoEntries.push(entry);
    if (this.undoEntries.length > this.maxDepth) {
      this.undoEntries.shift();
    }
    this.redoEntries = [];
  }

  /** Pops the latest gesture and compiles forward undo sub-ops; pushes inverse onto redo stack. */
  undo(
    currentState: CanvasFoldState,
    textDocs: ReadonlyMap<string, FugueMaxDoc>,
    deviceId: string,
    undoGestureId: string,
  ): CompiledCompensation | null {
    const entry = this.undoEntries.pop();
    if (!entry) return null;
    const compiled = compileUndoForEntry(entry, currentState, textDocs, deviceId, undoGestureId);
    if (compiled.inverseEntry && compiled.subs.length > 0) {
      this.redoEntries.push(compiled.inverseEntry);
      if (this.redoEntries.length > this.maxDepth) this.redoEntries.shift();
    }
    return compiled;
  }

  /** Pops the latest redo entry and compiles forward redo sub-ops; pushes inverse onto undo stack. */
  redo(
    currentState: CanvasFoldState,
    textDocs: ReadonlyMap<string, FugueMaxDoc>,
    deviceId: string,
    redoGestureId: string,
  ): CompiledCompensation | null {
    const entry = this.redoEntries.pop();
    if (!entry) return null;
    const compiled = compileUndoForEntry(entry, currentState, textDocs, deviceId, redoGestureId);
    if (compiled.inverseEntry && compiled.subs.length > 0) {
      this.undoEntries.push(compiled.inverseEntry);
      if (this.undoEntries.length > this.maxDepth) this.undoEntries.shift();
    }
    return compiled;
  }

  clear(): void {
    this.undoEntries = [];
    this.redoEntries = [];
  }
}

/**
 * Compiles **"Revert this agent's changes"** (`01` §7.4):
 * Computes the state just before `agentGestureId` (by folding all ops excluding that gesture's ops
 * that are <= its highest order key), then emits forward compensating ops only for registers/objects
 * still won by `agentGestureId`, keeping any changes people made since.
 */
export function buildRevertAgentGesture(
  canvasId: string,
  allOps: readonly CanvasFoldOpInput[],
  agentGestureId: string,
  deviceId: string,
  revertGestureId: string,
  agentMemberId?: string,
): CompiledCompensation {
  // R2-N1 / R3-N2: Always scope to ONE concrete agent member (`agentMemberId` when supplied, else the
  // earliest agent op carrying `agentGestureId` so a later agent reusing the gesture UUID cannot hijack the revert).
  let resolvedMemberId = agentMemberId;
  if (resolvedMemberId === undefined) {
    let earliest: CanvasFoldOpInput | undefined;
    for (const op of allOps) {
      if (op.authorRole !== 'agent' || op.body.gesture !== agentGestureId) continue;
      if (
        !earliest
        || op.body.lamport < earliest.body.lamport
        || (op.body.lamport === earliest.body.lamport && op.opHash < earliest.opHash)
      ) {
        earliest = op;
      }
    }
    resolvedMemberId = earliest?.body.memberId;
  }

  const isTargetAgentOp = (op: CanvasFoldOpInput): boolean =>
    op.authorRole === 'agent'
    && op.body.gesture === agentGestureId
    && (resolvedMemberId === undefined || op.body.memberId === resolvedMemberId);

  const beforeOps = allOps.filter(op => !isTargetAgentOp(op));
  const { state: withoutAgent } = foldCanvasOps(canvasId, beforeOps);
  const { state: currentState, textDocs } = foldCanvasOps(canvasId, allOps);
  const owner: UndoGestureOwner = {
    authorRole: 'agent',
    ...(resolvedMemberId !== undefined ? { memberId: resolvedMemberId } : {}),
  };
  const entry = captureGestureEntry(agentGestureId, withoutAgent, currentState, owner);
  return compileUndoForEntry(entry, currentState, textDocs, deviceId, revertGestureId);
}

/**
 * Compiles **"Restore this version"** (`01` §7.4):
 * Folds the target commit's `targetFrontier`, diffs it against `currentState`,
 * and emits forward compensating ops (`set`, `move`, `del`, `undel`, `text`, `canvas`).
 * Also detects any concurrent ops outside `currentFrontier` (`concurrentEditsDuringRevert`).
 */
export function buildRevertToFrontierGesture(
  canvasId: string,
  allOps: readonly CanvasFoldOpInput[],
  targetFrontier: Readonly<Record<string, number>>,
  deviceId: string,
): {
  subs: CanvasSubOp[];
  counts: { added: number; changed: number; removed: number };
} {
  const targetOps = allOps.filter(op => {
    const maxSeq = targetFrontier[op.body.deviceId] ?? 0;
    return op.body.seq <= maxSeq;
  });

  const { state: targetState } = foldCanvasOps(canvasId, targetOps);
  const { state: currentState, textDocs } = foldCanvasOps(canvasId, allOps);

  const subs: CanvasSubOp[] = [];
  let added = 0;
  let changed = 0;
  let removed = 0;

  // Canvas-level title / archived
  const canvasSet: { title?: string; archived?: boolean } = {};
  if (currentState.title !== targetState.title) canvasSet.title = targetState.title;
  if (currentState.archived !== targetState.archived) canvasSet.archived = targetState.archived;
  if (Object.keys(canvasSet).length > 0) {
    subs.push({ t: 'canvas', set: canvasSet });
    changed++;
  }

  const allIds = new Set<string>([...targetState.objects.keys(), ...currentState.objects.keys()]);
  for (const id of [...allIds].sort((a, b) => (a < b ? -1 : 1))) {
    const tObj = targetState.objects.get(id);
    const cObj = currentState.objects.get(id);

    if (!tObj && cObj) {
      // Object created after target commit -> soft-delete it.
      if (!cObj.deleted) {
        subs.push({ t: 'del', id });
        removed++;
      }
      continue;
    }

    if (tObj && !cObj) {
      // Shouldn't happen when targetOps ⊆ allOps, but handle gracefully.
      continue;
    }

    if (tObj && cObj) {
      let objChanged = false;
      // Existence
      if (tObj.deleted !== cObj.deleted) {
        subs.push(tObj.deleted ? { t: 'del', id } : { t: 'undel', id });
        if (tObj.deleted) removed++;
        else added++;
        objChanged = true;
      }

      // Parent / position / z
      if (tObj.parent !== cObj.parent) {
        subs.push({ t: 'move', id, parent: tObj.parent, x: tObj.x, y: tObj.y, z: tObj.zKey });
        objChanged = true;
      } else {
        const setBag: Partial<CanvasRegisters> = {};
        if (tObj.x !== cObj.x || tObj.y !== cObj.y) {
          setBag.pos = { parent: tObj.parent, x: tObj.x, y: tObj.y };
        }
        if (tObj.zKey !== cObj.zKey) {
          setBag.z = { parent: tObj.parent, key: tObj.zKey };
        }
        diffObjectScalarRegisters(tObj, cObj, setBag);
        if (Object.keys(setBag).length > 0) {
          subs.push({ t: 'set', id, set: setBag });
          objChanged = true;
        }
      }

      if (tObj.parent !== cObj.parent) {
        const setBag: Partial<CanvasRegisters> = {};
        diffObjectScalarRegisters(tObj, cObj, setBag);
        if (Object.keys(setBag).length > 0) {
          subs.push({ t: 'set', id, set: setBag });
        }
      }

      if (tObj.text !== cObj.text) {
        const planned = planTextReplaceSubOps(textDocs.get(id), id, tObj.text, deviceId);
        if (planned) {
          subs.push({ t: 'text', id, counterStart: planned.counterStart, ops: planned.ops });
          objChanged = true;
        }
      }

      if (objChanged && tObj.deleted === cObj.deleted) changed++;
    }
  }

  return { subs, counts: { added, changed, removed } };
}

function diffObjectScalarRegisters(
  target: CanvasObjectState,
  current: CanvasObjectState,
  out: Partial<CanvasRegisters>,
): void {
  if (target.w !== current.w || target.h !== current.h) {
    if (target.w !== undefined && target.h !== undefined) out.size = { w: target.w, h: target.h };
  }
  if (target.color !== current.color && target.color !== undefined) out.color = target.color;
  if (target.textSize !== current.textSize && target.textSize !== undefined) out.textSize = target.textSize;
  if (target.shape !== current.shape && target.shape !== undefined) out.shape = target.shape;
  if (target.route !== current.route && target.route !== undefined) out.route = target.route;
  if (target.heads !== current.heads && target.heads !== undefined) out.heads = target.heads;
  if (target.title !== current.title && target.title !== undefined) out.title = target.title;
  if (target.ref !== current.ref && target.ref !== undefined) out.ref = target.ref;
  if (target.locked !== current.locked) out.locked = target.locked;
  if (target.lang !== current.lang && target.lang !== undefined) out.lang = target.lang;
  if (JSON.stringify(target.from) !== JSON.stringify(current.from) && target.from !== undefined) out.from = target.from;
  if (JSON.stringify(target.to) !== JSON.stringify(current.to) && target.to !== undefined) out.to = target.to;
}
