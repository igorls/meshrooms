/**
 * Lightweight shared error types, hunk types, and `concurrent-edit-during-revert`
 * inspection extracted from `./patch` so `VfsRoomEngine` can lazy-load heavy
 * Myers diff / patch / revert builders without bloating the core VFS chunk.
 */

import { VfsError } from './constants';
import type { FugueAppliedOpRecord, FugueMaxDoc } from './fuguemax';

export type VfsEditHunk =
  | { op: 'replace'; old: string; new: string; before?: string; after?: string }
  | { op: 'insert_after'; anchor: string; text: string; before?: string; after?: string }
  | { op: 'insert_before'; anchor: string; text: string; before?: string; after?: string }
  | { op: 'append'; text: string }
  | { op: 'prepend'; text: string };

export type VfsConflictReason =
  | 'base-rev-unknown'
  | 'anchor-not-found'
  | 'anchor-ambiguous'
  | 'overlapping-hunks'
  | 'tombstoned'
  | 'mid-span-insertion'
  | 'seam-insertion'
  | 'boundary-changed'
  | 'invalid-hunk'
  | 'doc-deleted';

export interface VfsPatchConflict {
  readonly hunkIndex: number;
  readonly reason: VfsConflictReason;
  readonly message: string;
  readonly candidateLines?: number[];
  readonly currentExcerpt?: string;
}

export class VfsConflictError extends VfsError {
  override readonly code = 'VFS_CONFLICT' as const;
  readonly baseRev: string;
  readonly currentRev: string;
  readonly reason: VfsConflictReason;
  readonly conflicts: VfsPatchConflict[];

  constructor(baseRev: string, currentRev: string, conflicts: VfsPatchConflict[], message?: string) {
    const primary = conflicts[0];
    const reason = primary?.reason ?? 'invalid-hunk';
    super('VFS_CONFLICT', message ?? primary?.message ?? 'VFS patch conflict.', {
      status: 409,
      details: { baseRev, currentRev, reason, conflicts },
    });
    Object.defineProperty(this, 'name', { value: 'VfsConflictError', configurable: true });
    this.baseRev = baseRev;
    this.currentRev = currentRev;
    this.reason = reason;
    this.conflicts = conflicts;
  }
}

export interface ConcurrentEditDuringRevert {
  readonly kind: 'concurrent-edit-during-revert';
  readonly revertOpId: string;
  readonly revertOpHash: string;
  readonly revertsCommit: string;
  readonly concurrentOpIds: string[];
  readonly concurrentOpHashes: string[];
  readonly concurrentAuthors: Array<{ readonly memberId: string; readonly deviceId: string }>;
}

/**
 * Inspects applied revert ops in `doc` (or a specific revert op identified by
 * `revertOpHashOrId`) and returns structured `concurrent-edit-during-revert`
 * warnings for every revert that has one or more causally concurrent ops.
 */
export function detectConcurrentEditsDuringRevert(
  doc: FugueMaxDoc,
  revertOpHashOrId?: string,
): ConcurrentEditDuringRevert[] {
  const allOps = doc.getAppliedOps();

  const revertOps: FugueAppliedOpRecord[] = allOps.filter((rec) => {
    if (rec.op.revertsCommit === undefined) return false;
    if (revertOpHashOrId === undefined) return true;
    return rec.opHash === revertOpHashOrId || rec.op.opId === revertOpHashOrId;
  });

  const warnings: ConcurrentEditDuringRevert[] = [];

  for (const revRec of revertOps) {
    const revertParentCone = doc.causalCone(revRec.op.parents);
    const concurrentOps: FugueAppliedOpRecord[] = [];

    for (const candidate of allOps) {
      if (candidate.opHash === revRec.opHash) continue;
      if (revertParentCone.has(candidate.opHash)) continue;
      const candidateCone = doc.causalCone([candidate.opHash]);
      if (candidateCone.has(revRec.opHash)) continue;
      concurrentOps.push(candidate);
    }

    if (concurrentOps.length === 0) continue;

    // Sort deterministically by opHash
    concurrentOps.sort((a, b) => (a.opHash < b.opHash ? -1 : a.opHash > b.opHash ? 1 : 0));

    const seenAuthors = new Set<string>();
    const concurrentAuthors: Array<{ readonly memberId: string; readonly deviceId: string }> = [];
    for (const rec of concurrentOps) {
      const key = `${rec.op.memberId}:${rec.op.deviceId}`;
      if (!seenAuthors.has(key)) {
        seenAuthors.add(key);
        concurrentAuthors.push({ memberId: rec.op.memberId, deviceId: rec.op.deviceId });
      }
    }

    warnings.push({
      kind: 'concurrent-edit-during-revert',
      revertOpId: revRec.op.opId,
      revertOpHash: revRec.opHash,
      revertsCommit: revRec.op.revertsCommit!,
      concurrentOpIds: concurrentOps.map((c) => c.op.opId),
      concurrentOpHashes: concurrentOps.map((c) => c.opHash),
      concurrentAuthors,
    });
  }

  return warnings;
}
