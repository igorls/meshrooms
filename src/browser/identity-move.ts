/**
 * Moves this device's keys up to the record of this release's capability level (storage.ts, identityRecord), out of the
 * first page load: storage.ts loads it only while a lower level holds keys.
 */
import { failure, identityRecord, isBaseIdentity, read, update, write, type BaseIdentity } from './storage';

/**
 * The keys at `level`, moved there from the newest lower level that holds them: written in the new place, read back and
 * checked to be the same device, and only then removed from the old one. A move cut short leaves the keys in both
 * places; the next start finds them in the new one and finishes it by removing the old.
 */
export async function moveIdentity(level: number, found: BaseIdentity | undefined): Promise<BaseIdentity | undefined> {
  const here = identityRecord(level);
  for (let lower = level - 1; lower >= 0; lower--) {
    const key = identityRecord(lower);
    const older = await read<BaseIdentity>(key, isBaseIdentity);
    if (!older) continue;
    if (!found) {
      await write(here, older);
      const back = await read<BaseIdentity>(here, isBaseIdentity);
      if (!back || back.id !== older.id || back.publicKey !== older.publicKey) throw failure(undefined); // Reported as any failed save; the next call retries.
      found = back;
    }
    // Only the same device's keys go: another identity there is one an older release made after the move, and its own.
    if (older.id === found.id) await update([], [key]);
  }
  return found;
}
