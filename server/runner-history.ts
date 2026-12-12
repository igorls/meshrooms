import { statSync, type BigIntStats } from 'node:fs';
import type { AttachmentRef } from '../src/browser/files';
import type { Stored } from './browser-agent';

type Snapshot = {
  stamp: BigIntStats;
  messages?: Stored[];
  pending?: Stored[];
  references?: Map<string, AttachmentRef>;
};

/**
 * One runner, one messages.json. Idle delivery and file checks need only a small
 * subset of the log. An atomic replacement invalidates all three views together.
 * The pending list is independent of the current peers and roster. Those can
 * change without a write, so delivery must still decide whom to send to each time.
 */
export function runnerHistory(path: string, self: string, load: () => Stored[], now = Date.now) {
  let cached: Snapshot | undefined, lastRead = 0;
  function snapshot(): Snapshot | undefined {
    let stamp: BigIntStats;
    try { stamp = statSync(path, { bigint: true }); }
    catch (error) {
      cached = undefined;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const old = cached?.stamp;
    if (!old || old.ino !== stamp.ino || old.mtimeNs !== stamp.mtimeNs || old.ctimeNs !== stamp.ctimeNs || old.size !== stamp.size) {
      cached = { stamp };
    }
    return cached;
  }
  function full(view: Snapshot): Stored[] {
    lastRead = now();
    return view.messages ??= load();
  }
  return {
    read(): Stored[] {
      const view = snapshot();
      return view ? full(view) : [];
    },
    saved(messages: Stored[]) {
      // Only called after a successful write. Losing a stat race must not fail that write.
      cached = undefined;
      try { cached = { stamp: statSync(path, { bigint: true }), messages }; }
      catch { return; }
      lastRead = now();
    },
    pending(): Stored[] {
      const view = snapshot();
      if (!view) return [];
      return view.pending ??= full(view).filter(m =>
        m.packet.body.deviceId === self && m.targets.some(id => !m.receipts.includes(id)));
    },
    references(): Map<string, AttachmentRef> {
      const view = snapshot();
      if (!view) return new Map();
      if (view.references) return view.references;
      const refs = new Map<string, AttachmentRef>();
      for (const m of full(view)) for (const ref of m.packet.body.attachments ?? []) refs.set(ref.sha256, ref);
      return view.references = refs;
    },
    releaseIdle() {
      // Keep a burst of receipts and history requests cheap. A quiet room can then
      // release the transcript even if unconfirmed sends keep retrying.
      if (cached?.messages && now() - lastRead >= 15_000) cached.messages = undefined;
    },
  };
}
