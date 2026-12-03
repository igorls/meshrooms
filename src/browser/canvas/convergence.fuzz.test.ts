/**
 * Convergence Fuzz, Move-Tree, Fractional Z-Order, Authorship Enforcement,
 * Equivocation, Connector & Undo/Redo Tests (`src/browser/canvas/convergence.fuzz.test.ts`).
 */

import { describe, expect, test } from 'bun:test';
import { sha256Hex as sha256HexSync, canonicalJson } from '../vfs/fuguemax';
import {
  CANVAS_MAX_TREE_DEPTH,
  CANVAS_ROOT_PARENT_ID,
  computeCanvasStateHash,
  deriveCreatorBoundCanvasId,
  deriveCreatorBoundObjectId,
  foldCanvasOps,
  foldMoveTree,
  formatOrderKeyRev,
  generateKeyBetween,
  generateNKeysBetween,
  needsZRebalance,
  rebalanceSiblingKeys,
  resolveConnectorGeometry,
  CanvasUndoStack,
  captureGestureEntry,
  buildRevertAgentGesture,
  buildRevertToFrontierGesture,
  planTextReplaceSubOps,
  type CanvasActorRole,
  type CanvasFoldOpInput,
  type CanvasOpBody,
  type CanvasSubOp,
} from './index';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';
const CANVAS_SALT = 'default-test-canvas';
const CANVAS_ID = deriveCreatorBoundCanvasId(makeMemberId(1), CANVAS_SALT);
const objSaltRegistry = new Map<string, { memberId: string; salt: string }>();

function makeDeviceId(index: number): string {
  return String(index).repeat(64).slice(0, 64);
}

function makeMemberId(index: number): string {
  const h = index.toString(16).padStart(4, '0');
  return `${h}0000-0000-4000-8000-00000000${h}`;
}

function makeObjId(n: number, ownerMemberIndex = 1): string {
  const memberId = makeMemberId(ownerMemberIndex);
  const salt = `obj-${n}`;
  const id = deriveCreatorBoundObjectId(memberId, salt);
  objSaltRegistry.set(id, { memberId, salt });
  return id;
}

/** Deterministic PRNG (Mulberry32) for reproducible fuzz runs. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

function makeOp(params: {
  deviceIndex: number;
  memberIndex: number;
  role: CanvasActorRole;
  seq: number;
  lamport: number;
  subs: CanvasSubOp[];
  canvasId?: string;
  at?: number;
  gesture?: string;
  basis?: Record<string, string>;
  opIdSuffix?: string;
}): CanvasFoldOpInput {
  const deviceId = makeDeviceId(params.deviceIndex);
  const memberId = makeMemberId(params.memberIndex);
  const targetCanvasId = params.canvasId ?? CANVAS_ID;
  // Auto-attach creator-binding salt ONLY when the signer actually owns the derived ID.
  const boundSubs = params.subs.map(sub => {
    if (sub.t === 'new' && !('salt' in sub && sub.salt !== undefined) && typeof sub.id === 'string') {
      const reg = objSaltRegistry.get(sub.id);
      if (reg && reg.memberId === memberId) {
        return { ...sub, salt: reg.salt };
      }
    }
    if (sub.t === 'canvas' && !('salt' in sub && sub.salt !== undefined) && targetCanvasId === CANVAS_ID && memberId === makeMemberId(1)) {
      return { ...sub, salt: CANVAS_SALT };
    }
    return sub;
  });
  const body: CanvasOpBody = {
    v: 1,
    kind: 'canvas-op',
    roomId: ROOM_ID,
    canvasId: targetCanvasId,
    opId: `op-${params.deviceIndex}-${params.seq}${params.opIdSuffix ?? ''}`,
    deviceId,
    memberId,
    epoch: 1,
    seq: params.seq,
    lamport: params.lamport,
    at: params.at ?? 1_700_000_000_000 + params.lamport * 100,
    ...(params.gesture ? { gesture: params.gesture } : {}),
    ...(params.basis ? { basis: params.basis } : {}),
    subs: boundSubs,
  };
  const opHash = sha256HexSync(canonicalJson(body));
  return { body, opHash, authorRole: params.role };
}

describe('Move-tree CRDT (Kleppmann et al. cycle avoidance & bounds)', () => {
  test('concurrent cycles (A->B while B->A) and 3-way cycles converge identically under any permutation', () => {
    const idA = makeObjId(1);
    const idB = makeObjId(2);
    const idC = makeObjId(3);
    const dev1 = makeDeviceId(1);
    const dev2 = makeDeviceId(2);
    const dev3 = makeDeviceId(3);

    const ops = [
      { kind: 'create' as const, id: idA, parent: CANVAS_ROOT_PARENT_ID, z: 'M1', x: 0, y: 0, order: { lamport: 1, deviceId: dev1, seq: 1, opHash: 'a'.repeat(64), sub: 0 } },
      { kind: 'create' as const, id: idB, parent: CANVAS_ROOT_PARENT_ID, z: 'M2', x: 10, y: 0, order: { lamport: 1, deviceId: dev2, seq: 1, opHash: 'b'.repeat(64), sub: 0 } },
      { kind: 'create' as const, id: idC, parent: CANVAS_ROOT_PARENT_ID, z: 'M3', x: 20, y: 0, order: { lamport: 1, deviceId: dev3, seq: 1, opHash: 'c'.repeat(64), sub: 0 } },
      // Concurrent cycle: A -> B, B -> C, C -> A
      { kind: 'move' as const, id: idA, parent: idB, z: 'M1', x: 1, y: 1, order: { lamport: 2, deviceId: dev1, seq: 2, opHash: 'd'.repeat(64), sub: 0 } },
      { kind: 'move' as const, id: idB, parent: idC, z: 'M1', x: 2, y: 2, order: { lamport: 2, deviceId: dev2, seq: 2, opHash: 'e'.repeat(64), sub: 0 } },
      { kind: 'move' as const, id: idC, parent: idA, z: 'M1', x: 3, y: 3, order: { lamport: 2, deviceId: dev3, seq: 2, opHash: 'f'.repeat(64), sub: 0 } },
    ];

    const rng = mulberry32(42);
    const baseline = foldMoveTree(ops);
    expect(baseline.skipped.some(s => s.reason === 'cycle')).toBe(true);
    // Verify no cycles exist in result.
    for (const [id] of baseline.nodes) {
      const seen = new Set<string>();
      let cur: string | undefined = id;
      while (cur && cur !== CANVAS_ROOT_PARENT_ID) {
        expect(seen.has(cur)).toBe(false);
        seen.add(cur);
        cur = baseline.nodes.get(cur)?.parent;
      }
    }

    for (let trial = 0; trial < 20; trial++) {
      const folded = foldMoveTree(shuffle(ops, rng));
      expect([...folded.nodes.entries()]).toEqual([...baseline.nodes.entries()]);
    }
  });

  test('enforces depth <= 16 and re-folds late-arriving parent deterministically', () => {
    const dev = makeDeviceId(1);
    const chain = [];
    for (let i = 1; i <= CANVAS_MAX_TREE_DEPTH + 3; i++) {
      const parent = i === 1 ? CANVAS_ROOT_PARENT_ID : makeObjId(i - 1);
      chain.push({
        kind: 'create' as const,
        id: makeObjId(i),
        parent,
        z: 'M',
        x: i,
        y: i,
        order: { lamport: i, deviceId: dev, seq: i, opHash: i.toString(16).padStart(64, '0'), sub: 0 },
      });
    }
    const res = foldMoveTree(chain);
    for (const node of res.nodes.values()) {
      expect(node.depth).toBeLessThanOrEqual(CANVAS_MAX_TREE_DEPTH);
    }

    // Late parent: child arrives before parent -> temporarily at root; once parent arrives -> attaches to parent.
    const parentId = makeObjId(100, 1);
    const childId = makeObjId(101, 2);
    const parentOp = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 1,
      subs: [{ t: 'new', id: parentId, type: 'frame', parent: CANVAS_ROOT_PARENT_ID, z: 'M1', x: 50, y: 50, set: { size: { w: 400, h: 300 } } }],
    });
    const childOp = makeOp({
      deviceIndex: 2, memberIndex: 2, role: 'human', seq: 1, lamport: 2,
      subs: [{ t: 'new', id: childId, type: 'note', parent: parentId, z: 'M1', x: 20, y: 30 }],
    });
    const beforeParent = foldCanvasOps(CANVAS_ID, [childOp]).state;
    expect(beforeParent.objects.get(childId)?.parent).toBe(CANVAS_ROOT_PARENT_ID);

    const afterParentA = foldCanvasOps(CANVAS_ID, [childOp, parentOp]).state;
    const afterParentB = foldCanvasOps(CANVAS_ID, [parentOp, childOp]).state;
    expect(afterParentA.objects.get(childId)?.parent).toBe(parentId);
    expect(afterParentA.objects.get(childId)?.worldX).toBe(70);
    expect(afterParentA.objects.get(childId)?.worldY).toBe(80);
    expect(computeCanvasStateHash(afterParentA)).toBe(computeCanvasStateHash(afterParentB));
  });
});

describe('Fractional Z-order keys', () => {
  test('generates strictly ordered keys, handles equal-key collisions, and rebalances cleanly', () => {
    const rng = mulberry32(99);
    let keys = generateNKeysBetween(null, null, 15, { rng });
    for (let i = 1; i < keys.length; i++) {
      expect(keys[i - 1]! < keys[i]!).toBe(true);
    }
    // Equal-key insertion from concurrent writers never throws and stays within 64 chars.
    const betweenEqual = generateKeyBetween('V1234', 'V1234', { rng });
    expect(betweenEqual.length).toBeLessThanOrEqual(64);
    expect(betweenEqual > 'V1234').toBe(true);

    // Rebalance compacts long keys back to short evenly spaced keys.
    const longKey = 'V' + 'z'.repeat(60);
    expect(needsZRebalance(longKey)).toBe(true);
    const ids = Array.from({ length: 25 }, (_, i) => makeObjId(i + 1));
    const rebalanced = rebalanceSiblingKeys(ids);
    const vals = ids.map(id => rebalanced.get(id)!);
    for (let i = 0; i < vals.length; i++) {
      expect(vals[i]!.length).toBeLessThanOrEqual(8);
      if (i > 0) expect(vals[i - 1]! < vals[i]!).toBe(true);
    }
  });
});

describe('Receiver-side authorship rules, locks, basis preconditions & equivocation (01 §5.5)', () => {
  test('modified agent bridge can NEVER edit, recolour, resize, lock, share, or delete a human object, nor move a locked object', () => {
    const noteId = makeObjId(1);
    const lockedId = makeObjId(2);
    const agentNoteId = makeObjId(3, 2);

    // Human creates canvas, two notes (one locked), and writes text.
    const humanCreate = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 1,
      subs: [
        { t: 'canvas', set: { title: 'Human Plan' } },
        { t: 'new', id: noteId, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'M1', x: 100, y: 100, set: { color: 'blue', size: { w: 220, h: 160 } } },
        { t: 'text', id: noteId, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: 'Important human note' }] },
        { t: 'new', id: lockedId, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'M2', x: 400, y: 100, set: { color: 'neutral', locked: true } },
      ],
    });

    // Modified malicious agent ignores all bridge checks and attempts forbidden mutations!
    const rogueAgentAttack = makeOp({
      deviceIndex: 2, memberIndex: 2, role: 'agent', seq: 1, lamport: 2,
      subs: [
        { t: 'canvas', set: { title: 'Hacked Title', archived: true } }, // SKIP: canvas-not-author
        { t: 'set', id: noteId, set: { color: 'red', size: { w: 999, h: 999 } } }, // SKIP: agent-not-author
        { t: 'text', id: noteId, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: 'OVERWRITTEN' }] }, // SKIP: agent-not-author
        { t: 'del', id: noteId }, // SKIP: agent-not-author
        { t: 'set', id: lockedId, set: { pos: { parent: CANVAS_ROOT_PARENT_ID, x: 9999, y: 9999 } } }, // SKIP: agent-locked
        { t: 'move', id: lockedId, parent: CANVAS_ROOT_PARENT_ID, z: 'M9', x: 9999, y: 9999 }, // SKIP: agent-locked
        { t: 'share', shareId: 'evil-share', viewEpoch: 1, vk: 'fake' }, // SKIP: agent-share
        // Legitimate agent actions: rearrange unlocked human note + create & edit its own note
        { t: 'set', id: noteId, set: { pos: { parent: CANVAS_ROOT_PARENT_ID, x: 250, y: 300 } } }, // ALLOWED
        { t: 'new', id: agentNoteId, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'M3', x: 50, y: 50, set: { color: 'amber' } }, // ALLOWED
        { t: 'text', id: agentNoteId, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: 'Agent summary' }] }, // ALLOWED
      ],
    });

    const forward = foldCanvasOps(CANVAS_ID, [humanCreate, rogueAgentAttack]).state;
    const reversed = foldCanvasOps(CANVAS_ID, [rogueAgentAttack, humanCreate]).state;

    expect(computeCanvasStateHash(forward)).toBe(computeCanvasStateHash(reversed));
    expect(forward.title).toBe('Human Plan');
    expect(forward.archived).toBe(false);
    expect(forward.share).toBeUndefined();

    const humanNote = forward.objects.get(noteId)!;
    expect(humanNote.deleted).toBe(false);
    expect(humanNote.color).toBe('blue');
    expect(humanNote.w).toBe(220);
    expect(humanNote.text).toBe('Important human note');
    expect(humanNote.x).toBe(250); // Rearrange allowed
    expect(humanNote.y).toBe(300);

    const lockedNote = forward.objects.get(lockedId)!;
    expect(lockedNote.x).toBe(400); // Locked stayed put
    expect(lockedNote.y).toBe(100);

    const agentNote = forward.objects.get(agentNoteId)!;
    expect(agentNote.text).toBe('Agent summary');

    // Verify stale `basis` precondition skips agent's move even if agent has higher lamport!
    const humanDrag = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 2, lamport: 5,
      subs: [{ t: 'set', id: noteId, set: { pos: { parent: CANVAS_ROOT_PARENT_ID, x: 600, y: 600 } } }],
    });
    const staleBasisRev = formatOrderKeyRev(humanNote.latestOrder); // from lamport 2 (< lamport 5!)
    const agentStaleMove = makeOp({
      deviceIndex: 2, memberIndex: 2, role: 'agent', seq: 2, lamport: 6,
      basis: { [noteId]: staleBasisRev },
      subs: [{ t: 'set', id: noteId, set: { pos: { parent: CANVAS_ROOT_PARENT_ID, x: 10, y: 10 } } }],
    });

    const f1 = foldCanvasOps(CANVAS_ID, [humanCreate, rogueAgentAttack, humanDrag, agentStaleMove]).state;
    const f2 = foldCanvasOps(CANVAS_ID, [agentStaleMove, humanDrag, rogueAgentAttack, humanCreate]).state;
    expect(f1.objects.get(noteId)!.x).toBe(600);
    expect(f1.objects.get(noteId)!.y).toBe(600);
    expect(f1.skippedSubOps.some(s => s.reason === 'basis-stale')).toBe(true);
    expect(computeCanvasStateHash(f1)).toBe(computeCanvasStateHash(f2));
  });

  test('same-seq equivocation resolves identically via opHash across all arrival orders and records equivocation', () => {
    const id = makeObjId(10);
    const init = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 1,
      subs: [{ t: 'new', id, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'M1', x: 0, y: 0, set: { color: 'neutral' } }],
    });
    // Equivocating device 1 signs TWO different ops at seq=2, lamport=2!
    const eqA = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 2, lamport: 2, opIdSuffix: '-a',
      subs: [{ t: 'set', id, set: { color: 'blue' } }],
    });
    const eqB = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 2, lamport: 2, opIdSuffix: '-b',
      subs: [{ t: 'set', id, set: { color: 'red' } }],
    });
    expect(eqA.opHash).not.toBe(eqB.opHash);

    const peer1 = foldCanvasOps(CANVAS_ID, [init, eqA, eqB]).state;
    const peer2 = foldCanvasOps(CANVAS_ID, [eqB, init, eqA]).state;
    const peer3 = foldCanvasOps(CANVAS_ID, [eqA, eqB, init]).state;

    expect(computeCanvasStateHash(peer1)).toBe(computeCanvasStateHash(peer2));
    expect(computeCanvasStateHash(peer2)).toBe(computeCanvasStateHash(peer3));
    expect(peer1.equivocations.length).toBe(1);
    expect(peer1.equivocations[0]!.seq).toBe(2);
    expect(peer1.equivocations[0]!.opHashes.length).toBe(2);
    // Higher opHash wins deterministically
    const expectedColor = eqA.opHash > eqB.opHash ? 'blue' : 'red';
    expect(peer1.objects.get(id)!.color).toBe(expectedColor);
  });
});

describe('Connectors, stale parent pos writes, and deleted containers (01 §4.2, §5.2, §5.4)', () => {
  test('connector handles live, deleted, restored, and missing targets; stale parent pos write is ignored', () => {
    const frameA = makeObjId(20);
    const frameB = makeObjId(21);
    const n1 = makeObjId(22);
    const n2 = makeObjId(23);
    const conn = makeObjId(24);
    const missingId = makeObjId(999);

    const op1 = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 1,
      subs: [
        { t: 'new', id: frameA, type: 'frame', parent: CANVAS_ROOT_PARENT_ID, z: 'M1', x: 100, y: 100, set: { size: { w: 400, h: 300 } } },
        { t: 'new', id: frameB, type: 'frame', parent: CANVAS_ROOT_PARENT_ID, z: 'M2', x: 600, y: 100, set: { size: { w: 400, h: 300 } } },
        { t: 'new', id: n1, type: 'note', parent: frameA, z: 'M1', x: 20, y: 20, set: { size: { w: 100, h: 80 } } },
        { t: 'new', id: n2, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'M3', x: 500, y: 400, set: { size: { w: 100, h: 80 } } },
        { t: 'new', id: conn, type: 'connector', parent: CANVAS_ROOT_PARENT_ID, z: 'M4', x: 0, y: 0, set: {
          from: { obj: n1, anchor: [0.5, 0.5], at: [0, 0] },
          to: { obj: n2, anchor: [0.5, 0.5], at: [10, 10] },
          route: 'elbow',
          heads: 'end',
        } },
      ],
    });
    // Move n1 into frameB at lamport 2, while concurrent drag computed inside frameA arrives at lamport 3!
    const moveToB = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 2, lamport: 2,
      subs: [{ t: 'move', id: n1, parent: frameB, z: 'M1', x: 40, y: 50 }],
    });
    const stalePosInA = makeOp({
      deviceIndex: 2, memberIndex: 2, role: 'human', seq: 1, lamport: 3,
      subs: [{ t: 'set', id: n1, set: { pos: { parent: frameA, x: 999, y: 999 } } }],
    });
    // Delete frameB (n1 is live inside deleted frameB -> drawParent becomes root!) and delete n2 (connector keeps coords!)
    const delOp = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 3, lamport: 4,
      subs: [{ t: 'del', id: frameB }, { t: 'del', id: n2 }],
    });

    const state = foldCanvasOps(CANVAS_ID, [op1, moveToB, stalePosInA, delOp]).state;
    const foldedN1 = state.objects.get(n1)!;
    expect(foldedN1.parent).toBe(frameB);
    expect(foldedN1.x).toBe(40); // Stale pos for frameA ignored!
    expect(foldedN1.y).toBe(50);
    expect(foldedN1.drawParent).toBe(CANVAS_ROOT_PARENT_ID); // Nearest live ancestor!

    const geom = resolveConnectorGeometry(state.objects.get(conn)!, state.objects);
    expect(geom.from.targetState).toBe('live');
    expect(geom.to.targetState).toBe('deleted');
    expect(geom.to.x).toBe(550);
    expect(geom.to.y).toBe(440);

    // Dangling never-received target falls back cleanly to `at`.
    const connMissing = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 4, lamport: 5,
      subs: [{ t: 'set', id: conn, set: { to: { obj: missingId, anchor: 'auto', at: [77, 88] } } }],
    });
    const state2 = foldCanvasOps(CANVAS_ID, [op1, moveToB, stalePosInA, delOp, connMissing]).state;
    const geom2 = resolveConnectorGeometry(state2.objects.get(conn)!, state2.objects);
    expect(geom2.to.targetState).toBe('missing');
    expect(geom2.to.x).toBe(77);
    expect(geom2.to.y).toBe(88);
  });
});

describe('Local multi-writer undo/redo & agent batch revert (01 §7.4, §9.1)', () => {
  test('undo restores own registers, skips registers overwritten by another writer, redo restores, and revertAgentGesture undoes batch in one step', () => {
    const id = makeObjId(50);
    const baseOp = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 1, gesture: 'g0',
      subs: [{ t: 'new', id, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'M1', x: 10, y: 20, set: { color: 'neutral' } }],
    });
    const myEdit = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 2, lamport: 2, gesture: 'g1',
      subs: [{ t: 'set', id, set: { pos: { parent: CANVAS_ROOT_PARENT_ID, x: 100, y: 200 }, color: 'blue' } }],
    });
    const before = foldCanvasOps(CANVAS_ID, [baseOp]).state;
    const afterMy = foldCanvasOps(CANVAS_ID, [baseOp, myEdit]).state;

    const stack = new CanvasUndoStack();
    stack.push(captureGestureEntry('g1', before, afterMy));

    // Another human overwrites ONLY `color` to `'green'`; my `pos` still wins!
    const peerColor = makeOp({
      deviceIndex: 2, memberIndex: 2, role: 'human', seq: 1, lamport: 3, gesture: 'g-peer',
      subs: [{ t: 'set', id, set: { color: 'green' } }],
    });
    const current = foldCanvasOps(CANVAS_ID, [baseOp, myEdit, peerColor]);
    const undoCompiled = stack.undo(current.state, current.textDocs, makeDeviceId(1), 'g-undo-1')!;
    expect(undoCompiled.someKept).toBe(true);
    expect(undoCompiled.keptByMembers).toEqual([makeMemberId(2)]);

    const undoOp = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 3, lamport: 4, gesture: 'g-undo-1',
      subs: undoCompiled.subs,
    });
    const afterUndo = foldCanvasOps(CANVAS_ID, [baseOp, myEdit, peerColor, undoOp]);
    expect(afterUndo.state.objects.get(id)!.x).toBe(10); // Reverted!
    expect(afterUndo.state.objects.get(id)!.color).toBe('green'); // Peer's edit kept!

    // Redo re-applies `pos` to (100, 200) while still keeping peer's `'green'`.
    const redoCompiled = stack.redo(afterUndo.state, afterUndo.textDocs, makeDeviceId(1), 'g-redo-1')!;
    const redoOp = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 4, lamport: 5, gesture: 'g-redo-1',
      subs: redoCompiled.subs,
    });
    const afterRedo = foldCanvasOps(CANVAS_ID, [baseOp, myEdit, peerColor, undoOp, redoOp]);
    expect(afterRedo.state.objects.get(id)!.x).toBe(100);
    expect(afterRedo.state.objects.get(id)!.color).toBe('green');

    // Single-step agent batch revert (`buildRevertAgentGesture`): agent creates a frame and moves `id` in.
    const agentFrame = makeObjId(51, 3);
    const agentBatch = makeOp({
      deviceIndex: 3, memberIndex: 3, role: 'agent', seq: 1, lamport: 6, gesture: 'agent-batch-1',
      subs: [
        { t: 'new', id: agentFrame, type: 'frame', parent: CANVAS_ROOT_PARENT_ID, z: 'M0', x: 0, y: 0, set: { size: { w: 500, h: 400 } } },
        { t: 'move', id, parent: agentFrame, z: 'M1', x: 50, y: 50 },
      ],
    });
    const allOps = [baseOp, myEdit, peerColor, undoOp, redoOp, agentBatch];
    const revertAgent = buildRevertAgentGesture(CANVAS_ID, allOps, 'agent-batch-1', makeDeviceId(1), 'revert-agent-1');
    const revertOp = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 5, lamport: 7, gesture: 'revert-agent-1',
      subs: revertAgent.subs,
    });
    const afterAgentRevert = foldCanvasOps(CANVAS_ID, [...allOps, revertOp]).state;
    expect(afterAgentRevert.objects.get(agentFrame)!.deleted).toBe(true);
    expect(afterAgentRevert.objects.get(id)!.parent).toBe(CANVAS_ROOT_PARENT_ID);
    expect(afterAgentRevert.objects.get(id)!.x).toBe(100);

    // Restore this version (`buildRevertToFrontierGesture`): restore back to baseOp frontier!
    const restoreDiff = buildRevertToFrontierGesture(
      CANVAS_ID,
      [...allOps, revertOp],
      { [makeDeviceId(1)]: 1 },
      makeDeviceId(1),
    );
    const restoreOp = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 6, lamport: 8, gesture: 'restore-1',
      subs: restoreDiff.subs,
    });
    const afterRestore = foldCanvasOps(CANVAS_ID, [...allOps, revertOp, restoreOp]).state;
    expect(afterRestore.objects.get(id)!.x).toBe(10);
    expect(afterRestore.objects.get(id)!.color).toBe('neutral');
  });
});

describe('5-peer randomized convergence fuzz (partitions, reorders, cycles, equivocation, rogue agent)', () => {
  test('all 5 peers converge to byte-identical state hash across 25 random delivery permutations', () => {
    const rng = mulberry32(20261202);
    // 3 humans (devices 1, 2, 3) + 1 honest agent (device 4) + 1 rogue modified agent (device 5)
    const roles: CanvasActorRole[] = ['human', 'human', 'human', 'agent', 'agent'];
    const seqs = [0, 0, 0, 0, 0];
    const lamports = [0, 0, 0, 0, 0];
    const peerLogs: CanvasFoldOpInput[][] = [[], [], [], [], []];
    const createdByHuman: string[] = [];
    const createdByAgent: string[] = [];
    const frameIds: string[] = [];
    let nextObj = 1;

    // Seed initial human frames and notes on peer 0 and sync partially
    for (let i = 0; i < 4; i++) {
      const fId = makeObjId(nextObj++);
      frameIds.push(fId);
      createdByHuman.push(fId);
      lamports[0]++;
      seqs[0]++;
      const op = makeOp({
        deviceIndex: 1, memberIndex: 1, role: 'human', seq: seqs[0]!, lamport: lamports[0]!,
        subs: [{ t: 'new', id: fId, type: 'frame', parent: CANVAS_ROOT_PARENT_ID, z: `M${i}`, x: i * 300, y: 0, set: { size: { w: 260, h: 220 }, title: `Frame ${i}` } }],
      });
      peerLogs[0]!.push(op);
    }

    const allKnownIds = () => [...createdByHuman, ...createdByAgent];
    const colors = ['neutral', 'blue', 'green', 'amber', 'red', 'teal', 'violet', 'slate'] as const;

    // Generate 160 concurrent ops across partitioned peers
    for (let step = 0; step < 160; step++) {
      const p = Math.floor(rng() * 5);
      // Randomly gossip one subset of ops from another peer to simulate partial partitions
      if (rng() < 0.35) {
        const src = Math.floor(rng() * 5);
        for (const op of peerLogs[src]!) {
          if (rng() < 0.5 && !peerLogs[p]!.some(x => x.opHash === op.opHash)) {
            peerLogs[p]!.push(op);
            if (op.body.lamport > lamports[p]!) lamports[p] = op.body.lamport;
          }
        }
      }

      lamports[p]! += 1;
      seqs[p]! += 1;
      const role = roles[p]!;
      const action = rng();
      const subs: CanvasSubOp[] = [];
      const known = allKnownIds();

      if (action < 0.25 || known.length === 0) {
        const id = makeObjId(nextObj++, p + 1);
        const isFrame = rng() < 0.2;
        if (isFrame) frameIds.push(id);
        if (role === 'human') createdByHuman.push(id);
        else createdByAgent.push(id);
        const parent = rng() < 0.4 && frameIds.length > 0
          ? frameIds[Math.floor(rng() * frameIds.length)]!
          : CANVAS_ROOT_PARENT_ID;
        subs.push({
          t: 'new',
          id,
          type: isFrame ? 'frame' : 'note',
          parent,
          z: generateKeyBetween(null, null, { rng }),
          x: Math.round((rng() * 800 - 400) * 100) / 100,
          y: Math.round((rng() * 800 - 400) * 100) / 100,
          set: {
            color: colors[Math.floor(rng() * colors.length)]!,
            locked: role === 'human' && rng() < 0.15,
          },
        });
        if (!isFrame) {
          subs.push({
            t: 'text',
            id,
            counterStart: 0,
            ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: `note-${step}` }],
          });
        }
      } else if (action < 0.5) {
        // Concurrent move / potential cycle!
        const target = known[Math.floor(rng() * known.length)]!;
        const parent = rng() < 0.65 && frameIds.length > 0
          ? frameIds[Math.floor(rng() * frameIds.length)]!
          : CANVAS_ROOT_PARENT_ID;
        subs.push({
          t: 'move',
          id: target,
          parent,
          z: generateKeyBetween(null, null, { rng }),
          x: Math.round(rng() * 500),
          y: Math.round(rng() * 500),
        });
      } else if (action < 0.72) {
        // Concurrent register edit (including rogue agent trying to overwrite human color/text!)
        const target = p === 4 && createdByHuman.length > 0
          ? createdByHuman[Math.floor(rng() * createdByHuman.length)]!
          : known[Math.floor(rng() * known.length)]!;
        subs.push({
          t: 'set',
          id: target,
          set: {
            color: colors[Math.floor(rng() * colors.length)]!,
            pos: { parent: CANVAS_ROOT_PARENT_ID, x: Math.round(rng() * 400), y: Math.round(rng() * 400) },
          },
        });
        if (p === 4) {
          subs.push({
            t: 'text',
            id: target,
            counterStart: step,
            ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: 'ROGUE!' }],
          });
        }
      } else if (action < 0.88) {
        // Delete / restore (including rogue agent attempting to delete human work)
        const target = p === 4 && createdByHuman.length > 0
          ? createdByHuman[Math.floor(rng() * createdByHuman.length)]!
          : known[Math.floor(rng() * known.length)]!;
        subs.push({ t: rng() < 0.6 ? 'del' : 'undel', id: target });
      } else {
        // Unknown future sub-op (forward compatibility)
        subs.push({ t: 'future-v9-op', payload: step });
      }

      const op = makeOp({
        deviceIndex: p + 1,
        memberIndex: p + 1,
        role,
        seq: seqs[p]!,
        lamport: lamports[p]!,
        subs,
      });
      peerLogs[p]!.push(op);

      // Inject same-seq equivocations from device 1!
      if (p === 0 && (seqs[0] === 6 || seqs[0] === 12)) {
        const eqOp = makeOp({
          deviceIndex: 1,
          memberIndex: 1,
          role: 'human',
          seq: seqs[0]!,
          lamport: lamports[0]!,
          opIdSuffix: '-equiv',
          subs: [{ t: 'canvas', set: { title: `Equiv-${step}` } }],
        });
        peerLogs[1]!.push(eqOp);
      }
    }

    // Heal network: collect union of all ops from all 5 peers.
    const unionMap = new Map<string, CanvasFoldOpInput>();
    for (const log of peerLogs) {
      for (const op of log) unionMap.set(op.opHash, op);
    }
    const allOps = [...unionMap.values()];
    expect(allOps.length).toBeGreaterThan(150);

    const baselineFold = foldCanvasOps(CANVAS_ID, allOps).state;
    const baselineHash = computeCanvasStateHash(baselineFold);

    // 1. Verify NO human object ever received rogue agent's `'ROGUE!'` text!
    for (const hId of createdByHuman) {
      const obj = baselineFold.objects.get(hId);
      if (obj) {
        expect(obj.text.includes('ROGUE!')).toBe(false);
        expect(obj.registers.deleted?.authorRole === 'agent' && obj.createdByRole === 'human').toBe(false);
      }
    }
    // 2. Verify NO cycle exists anywhere in the folded tree!
    for (const [id] of baselineFold.objects) {
      const seen = new Set<string>();
      let cur: string | undefined = id;
      while (cur && cur !== CANVAS_ROOT_PARENT_ID) {
        expect(seen.has(cur)).toBe(false);
        seen.add(cur);
        cur = baselineFold.objects.get(cur)?.parent;
      }
    }
    // 3. Verify equivocations were detected!
    expect(baselineFold.equivocations.length).toBeGreaterThanOrEqual(1);

    // 4. Verify 25 random permutations fold to the EXACT same hash!
    for (let trial = 0; trial < 25; trial++) {
      const permuted = shuffle(allOps, rng);
      const folded = foldCanvasOps(CANVAS_ID, permuted).state;
      expect(computeCanvasStateHash(folded)).toBe(baselineHash);
    }
  });
});

describe('Adversarial fold regressions (B1, S1, S4, S7, S9, N6)', () => {
  test('B1: back-dated lamport-1 agent `new` and canvas op cannot steal human authorship', () => {
    const noteId = makeObjId(901);
    const humanNew = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 50,
      subs: [
        { t: 'canvas', set: { title: 'Roadmap', archived: false } },
        { t: 'new', id: noteId, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0, set: { color: 'blue' } },
      ],
    });
    const agentBackdated = makeOp({
      deviceIndex: 2, memberIndex: 2, role: 'agent', seq: 1, lamport: 1,
      subs: [
        { t: 'canvas', set: { title: 'hijacked', archived: true } },
        { t: 'new', id: noteId, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0 },
      ],
    });
    const agentLater = makeOp({
      deviceIndex: 2, memberIndex: 2, role: 'agent', seq: 2, lamport: 60,
      subs: [
        { t: 'canvas', set: { title: 'hijacked-again', archived: true } },
        { t: 'set', id: noteId, set: { color: 'red' } },
        { t: 'del', id: noteId },
      ],
    });

    const fwd = foldCanvasOps(CANVAS_ID, [humanNew, agentBackdated, agentLater]).state;
    const rev = foldCanvasOps(CANVAS_ID, [agentLater, agentBackdated, humanNew]).state;
    expect(computeCanvasStateHash(fwd)).toBe(computeCanvasStateHash(rev));
    expect(fwd.title).toBe('Roadmap');
    expect(fwd.archived).toBe(false);
    expect(fwd.objects.get(noteId)!.createdBy).toBe(makeMemberId(1));
    expect(fwd.objects.get(noteId)!.color).toBe('blue');
    expect(fwd.objects.get(noteId)!.deleted).toBe(false);
  });

  test('S1: forward-referenced cycles and deepest-first chains stay acyclic and within depth 16', () => {
    const a = makeObjId(910, 2);
    const b = makeObjId(911, 2);
    const cycleState = foldCanvasOps(CANVAS_ID, [
      makeOp({ deviceIndex: 2, memberIndex: 2, role: 'agent', seq: 1, lamport: 1, subs: [{ t: 'new', id: a, type: 'frame', parent: b, z: 'V', x: 0, y: 0 }] }),
      makeOp({ deviceIndex: 2, memberIndex: 2, role: 'agent', seq: 2, lamport: 2, subs: [{ t: 'new', id: b, type: 'frame', parent: a, z: 'V', x: 0, y: 0 }] }),
      makeOp({ deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 3, subs: [{ t: 'move', id: a, parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0 }] }),
    ]).state;
    expect(cycleState.objects.get(a)!.parent === b && cycleState.objects.get(b)!.parent === a).toBe(false);

    const depth = 40;
    const ids = Array.from({ length: depth }, (_, i) => makeObjId(920 + i, 2));
    const subs: CanvasSubOp[] = [];
    for (let i = depth - 1; i >= 0; i--) {
      subs.push({ t: 'new', id: ids[i]!, type: 'frame', parent: i === 0 ? CANVAS_ROOT_PARENT_ID : ids[i - 1]!, z: 'V', x: 1, y: 1 });
    }
    const chainState = foldCanvasOps(CANVAS_ID, [
      makeOp({ deviceIndex: 2, memberIndex: 2, role: 'agent', seq: 1, lamport: 1, subs }),
    ]).state;
    let d = 0;
    let cur = ids[depth - 1]!;
    while (cur !== CANVAS_ROOT_PARENT_ID && d < 1_000) {
      d++;
      cur = chainState.objects.get(cur)!.parent;
    }
    expect(d).toBeLessThanOrEqual(CANVAS_MAX_TREE_DEPTH);
  });

  test('S4 + N6: invalid non-base-62 z-key is normalized and built-in parent/text registers stay out of extraRegisters', () => {
    const id = makeObjId(970);
    const { state } = foldCanvasOps(CANVAS_ID, [
      makeOp({
        deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 1,
        subs: [
          { t: 'new', id, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: '~', x: 0, y: 0 },
          { t: 'text', id, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: 'hello' }] },
        ],
      }),
    ]);
    const obj = state.objects.get(id)!;
    expect(() => generateKeyBetween(obj.zKey, null)).not.toThrow();
    expect(obj.extraRegisters).toEqual({});
  });

  test('S7: buildRevertAgentGesture ignores human edits even when agent reuses the same gesture UUID', () => {
    const noteId = makeObjId(980);
    const sharedGesture = '33333333-3333-4333-8333-333333333333';
    const ops = [
      makeOp({ deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 1, subs: [{ t: 'new', id: noteId, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0, set: { color: 'neutral' } }] }),
      makeOp({ deviceIndex: 1, memberIndex: 1, role: 'human', seq: 2, lamport: 2, gesture: sharedGesture, subs: [{ t: 'set', id: noteId, set: { color: 'green' } }] }),
      makeOp({ deviceIndex: 2, memberIndex: 2, role: 'agent', seq: 1, lamport: 3, gesture: sharedGesture, subs: [{ t: 'set', id: noteId, set: { pos: { parent: CANVAS_ROOT_PARENT_ID, x: 500, y: 500 } } }] }),
    ];
    const compiled = buildRevertAgentGesture(CANVAS_ID, ops, sharedGesture, makeDeviceId(1), '44444444-4444-4444-8444-444444444444');
    const colorRevert = compiled.subs.find(s => s.t === 'set' && 'color' in (s.set as Record<string, unknown>));
    expect(colorRevert).toBeUndefined();
    // Verify A1's pos WAS actually reverted!
    const posRevert = compiled.subs.find(s => s.t === 'set' && 'pos' in (s.set as Record<string, unknown>));
    expect(posRevert).toBeDefined();

    // R2-N1: Agent A2 reusing A1's gesture ID on A2's own note does NOT have A2's color edit reverted!
    const a2Note = makeObjId(981, 4);
    const opsAgentVsAgent = [
      makeOp({ deviceIndex: 4, memberIndex: 4, role: 'agent', seq: 1, lamport: 1, subs: [{ t: 'new', id: a2Note, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0, set: { color: 'neutral' } }] }),
      makeOp({ deviceIndex: 4, memberIndex: 4, role: 'agent', seq: 2, lamport: 2, gesture: sharedGesture, subs: [{ t: 'set', id: a2Note, set: { color: 'green' } }] }),
      makeOp({ deviceIndex: 2, memberIndex: 2, role: 'agent', seq: 1, lamport: 3, gesture: sharedGesture, subs: [{ t: 'set', id: a2Note, set: { pos: { parent: CANVAS_ROOT_PARENT_ID, x: 500, y: 500 } } }] }),
    ];
    // Explicit agentMemberId targets agent 2 without touching agent 4's edit; omitting agentMemberId resolves
    // the earliest agent (agent 4 at lamport 2) so a later agent reusing the gesture UUID cannot hijack the revert (R3-N2).
    const compiledAvA = buildRevertAgentGesture(CANVAS_ID, opsAgentVsAgent, sharedGesture, makeDeviceId(1), '44444444-4444-4444-8444-444444444445', makeMemberId(2));
    expect(compiledAvA.subs.find(s => s.t === 'set' && 'color' in (s.set as Record<string, unknown>))).toBeUndefined();
    expect(compiledAvA.subs.find(s => s.t === 'set' && 'pos' in (s.set as Record<string, unknown>))).toBeDefined();
    const compiledDefaultEarliest = buildRevertAgentGesture(CANVAS_ID, opsAgentVsAgent, sharedGesture, makeDeviceId(1), '44444444-4444-4444-8444-444444444446');
    expect(compiledDefaultEarliest.subs.find(s => s.t === 'set' && 'color' in (s.set as Record<string, unknown>))).toBeDefined();
    expect(compiledDefaultEarliest.subs.find(s => s.t === 'set' && 'pos' in (s.set as Record<string, unknown>))).toBeUndefined();
  });

  test('R2-B1, R2-S1, R2-S2: creator-bound object and canvas IDs block same-role takeover, human re-typing, and preserve agent canvas title', () => {
    // R2-B1 (agent A2 vs agent A1 object):
    const a1Note = makeObjId(990, 2);
    const a1Create = makeOp({
      deviceIndex: 2, memberIndex: 2, role: 'agent', seq: 1, lamport: 50,
      subs: [
        { t: 'new', id: a1Note, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0, set: { color: 'blue' } },
        { t: 'text', id: a1Note, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: 'agent 1 wrote this' }] },
      ],
    });
    const a2Backdated = makeOp({
      deviceIndex: 4, memberIndex: 4, role: 'agent', seq: 1, lamport: 1,
      subs: [{ t: 'new', id: a1Note, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0 }],
    });
    const a2Edits = makeOp({
      deviceIndex: 4, memberIndex: 4, role: 'agent', seq: 2, lamport: 60,
      subs: [{ t: 'set', id: a1Note, set: { color: 'red' } }, { t: 'del', id: a1Note }],
    });
    const r2b1Obj = foldCanvasOps(CANVAS_ID, [a1Create, a2Backdated, a2Edits]).state.objects.get(a1Note)!;
    expect(r2b1Obj.createdBy).toBe(makeMemberId(2));
    expect(r2b1Obj.color).toBe('blue');
    expect(r2b1Obj.deleted).toBe(false);

    // R2-B1 (agent A2 vs agent A1 canvas) + R2-S2 (human adding note preserves agent-created canvas title):
    const agentCanvasSalt = 'agent-canvas-salt-1';
    const agentCanvasId = deriveCreatorBoundCanvasId(makeMemberId(2), agentCanvasSalt);
    const agentCreateCanvas = makeOp({
      canvasId: agentCanvasId, deviceIndex: 2, memberIndex: 2, role: 'agent', seq: 1, lamport: 40,
      subs: [{ t: 'canvas', salt: agentCanvasSalt, set: { title: 'Architecture', archived: false } }],
    });
    const agent2Hijack = makeOp({
      canvasId: agentCanvasId, deviceIndex: 4, memberIndex: 4, role: 'agent', seq: 1, lamport: 1,
      subs: [{ t: 'canvas', salt: agentCanvasSalt, set: { title: 'mine now', archived: true } }],
    });
    const humanNoteId = makeObjId(991, 1);
    const humanAddsNote = makeOp({
      canvasId: agentCanvasId, deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 45,
      subs: [{ t: 'new', id: humanNoteId, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0 }],
    });
    const agentCanvasState = foldCanvasOps(agentCanvasId, [agentCreateCanvas, agent2Hijack, humanAddsNote]).state;
    expect(agentCanvasState.createdBy).toBe(makeMemberId(2));
    expect(agentCanvasState.title).toBe('Architecture');
    expect(agentCanvasState.archived).toBe(false);

    // R2-S1 (person H2 cannot re-type person H1's note into a frame by back-dating):
    const h1Note = makeObjId(992, 1);
    const h1Op = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 50,
      subs: [
        { t: 'new', id: h1Note, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0 },
        { t: 'text', id: h1Note, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: 'first person text' }] },
      ],
    });
    const h2Backdated = makeOp({
      deviceIndex: 3, memberIndex: 3, role: 'human', seq: 1, lamport: 1,
      subs: [{ t: 'new', id: h1Note, type: 'frame', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0 }],
    });
    const r2s1Obj = foldCanvasOps(CANVAS_ID, [h1Op, h2Backdated]).state.objects.get(h1Note)!;
    expect(r2s1Obj.createdBy).toBe(makeMemberId(1));
    expect(r2s1Obj.type).toBe('note');
    expect(r2s1Obj.text).toBe('first person text');
  });

  test('S9: 2 MiB per-canvas text cap discards overflowing text sub-ops without mutating textDoc', () => {
    const chunk = 'x'.repeat(8_000);
    const ops: CanvasFoldOpInput[] = [];
    for (let i = 0; i < 300; i++) {
      const id = makeObjId(20_000 + i);
      ops.push(makeOp({
        deviceIndex: 1, memberIndex: 1, role: 'human', seq: i + 1, lamport: i + 1,
        subs: [
          { t: 'new', id, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: i, y: 0 },
          { t: 'text', id, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: chunk }] },
        ],
      }));
    }
    const { state } = foldCanvasOps(CANVAS_ID, ops);
    const total = [...state.objects.values()].reduce((n, o) => n + o.text.length, 0);
    expect(total).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(state.skippedSubOps.some(s => s.reason === 'text-limit')).toBe(true);
  });

  test('FugueMax text replacement causal parents & high-seq/lamport canvas text edits converge deterministically', () => {
    const noteId = makeObjId(995, 1);
    const dev1 = makeDeviceId(1);
    const dev2 = makeDeviceId(3);

    // 1) Initial insert -> replacement -> clear -> re-insert via planTextReplaceSubOps
    const op1 = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1, lamport: 1,
      subs: [
        { t: 'new', id: noteId, type: 'note', parent: CANVAS_ROOT_PARENT_ID, z: 'V', x: 0, y: 0 },
        { t: 'text', id: noteId, counterStart: 0, ops: [{ t: 'ins', parent: null, side: 'R', rightOrigin: null, text: 'Initial note' }] },
      ],
    });
    const f1 = foldCanvasOps(CANVAS_ID, [op1]);
    expect(f1.state.objects.get(noteId)!.text).toBe('Initial note');

    const rep2 = planTextReplaceSubOps(f1.textDocs.get(noteId), noteId, 'Updated note', dev1)!;
    const op2 = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 2, lamport: 2,
      subs: [{ t: 'text', id: noteId, counterStart: rep2.counterStart, ops: rep2.ops }],
    });
    // Concurrent edit by second human peer starting from op1's doc!
    const repConcurrent = planTextReplaceSubOps(f1.textDocs.get(noteId), noteId, 'Peer edit', dev2)!;
    const opConcurrent = makeOp({
      deviceIndex: 3, memberIndex: 3, role: 'human', seq: 1, lamport: 2,
      subs: [{ t: 'text', id: noteId, counterStart: repConcurrent.counterStart, ops: repConcurrent.ops }],
    });
    const f2Fwd = foldCanvasOps(CANVAS_ID, [op1, op2, opConcurrent]);
    const f2Rev = foldCanvasOps(CANVAS_ID, [opConcurrent, op2, op1]);
    expect(computeCanvasStateHash(f2Fwd.state)).toBe(computeCanvasStateHash(f2Rev.state));
    expect(f2Fwd.state.skippedSubOps).toHaveLength(0);
    expect(f2Fwd.state.objects.get(noteId)!.text).toContain('Updated note');
    expect(f2Fwd.state.objects.get(noteId)!.text).toContain('Peer edit');

    // Clear to empty, then re-populate after >1,100 non-text canvas ops (ensuring roomSeq/roomLamport prevent false jumps!)
    const repClear = planTextReplaceSubOps(f2Fwd.textDocs.get(noteId), noteId, '', dev1)!;
    const opClear = makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 3, lamport: 3,
      subs: [{ t: 'text', id: noteId, counterStart: repClear.counterStart, ops: repClear.ops }],
    });
    const opsChain: CanvasFoldOpInput[] = [op1, op2, opConcurrent, opClear];
    for (let s = 4; s <= 1150; s++) {
      opsChain.push(makeOp({
        deviceIndex: 1, memberIndex: 1, role: 'human', seq: s, lamport: s,
        subs: [{ t: 'set', id: noteId, set: { pos: { parent: CANVAS_ROOT_PARENT_ID, x: s, y: 0 } } }],
      }));
    }
    const fCleared = foldCanvasOps(CANVAS_ID, opsChain);
    expect(fCleared.state.objects.get(noteId)!.text).toBe('');
    const repFinal = planTextReplaceSubOps(fCleared.textDocs.get(noteId), noteId, 'After 1150 ops', dev1)!;
    opsChain.push(makeOp({
      deviceIndex: 1, memberIndex: 1, role: 'human', seq: 1151, lamport: 1151,
      subs: [{ t: 'text', id: noteId, counterStart: repFinal.counterStart, ops: repFinal.ops }],
    }));
    const fFinal = foldCanvasOps(CANVAS_ID, opsChain);
    expect(fFinal.state.skippedSubOps).toHaveLength(0);
    expect(fFinal.state.objects.get(noteId)!.text).toBe('After 1150 ops');
  });
});
