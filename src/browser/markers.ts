/**
 * Removal markers: the operation that says a task was removed or a reaction taken back. A device keeps one so that a
 * device which missed the removal can't bring the task or reaction back, and markers used to be kept for good. One
 * member could then fill a room's task or reaction log with create-and-remove pairs, after which nobody could add
 * either. Compaction now keeps each member's newest markers only.
 *
 * The cost, accepted: once a member has made more removals than their share, a device that still holds one of the
 * forgotten items (it was away when the item was removed, and has held it since) can bring it back when it reconnects,
 * until someone removes it again. Only that member's oldest removals are exposed.
 */

/** Composite `(deviceId, id)` key when `deviceId` is present, falling back to `id`. */
export const markerKey = (item: { id: string; deviceId?: string }) => (item.deviceId ? `${item.deviceId}:${item.id}` : item.id);

/** The keys of each member's newest `max` items: newest by `at`, then by id and device, so every device picks the same ones. */
export function newestPerMember(items: readonly { id: string; memberId: string; at: number; deviceId?: string }[], max: number): Set<string> {
  const byMember = new Map<string, { key: string; id: string; deviceId: string; at: number }[]>();
  for (const item of items) {
    const entry = { key: markerKey(item), id: item.id, deviceId: item.deviceId ?? '', at: item.at };
    const list = byMember.get(item.memberId);
    if (list) list.push(entry); else byMember.set(item.memberId, [entry]);
  }
  const kept = new Set<string>();
  for (const list of byMember.values()) {
    list.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) || (a.deviceId < b.deviceId ? 1 : a.deviceId > b.deviceId ? -1 : 0));
    for (const item of list.slice(0, max)) kept.add(item.key);
  }
  return kept;
}
