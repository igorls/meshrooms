import type { DirectOffer, DirectSink } from './direct';

/**
 * Where a direct download is written. On Chromium the person picks the file first and pieces go straight into it;
 * elsewhere they go to the browser's private storage (OPFS) and Save hands over the finished file. Either way a
 * writable keeps changes in a temporary copy until `close()`, so the engine commits (closes and reopens) at
 * checkpoints, and pieces count as held only after the commit that saved them.
 */
export type SinkPlace = { kind: 'picked'; handle: FileSystemFileHandle } | { kind: 'private'; name: string };

type Writable = { seek(position: number): Promise<void>; write(data: BufferSource): Promise<void>; close(): Promise<void>; abort?(): Promise<void>; truncate?(size: number): Promise<void> };
type Handle = FileSystemFileHandle & {
  createWritable(options?: { keepExistingData?: boolean }): Promise<Writable>;
  queryPermission?(options: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission?(options: { mode: 'readwrite' }): Promise<PermissionState>;
};

export const canPickSaveFile = () => typeof window !== 'undefined' && 'showSaveFilePicker' in window;
export const canSavePrivately = () => typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory;

/**
 * Writes into a file handle. The engine verifies several pieces at once, so writes, commits and closes arrive
 * concurrently: they run one at a time, in order. Otherwise two writes could each open a writable (one swap file
 * replacing the other's on close), or a commit could close the writable under a write still using it.
 */
export class HandleSink implements DirectSink {
  private writable?: Writable;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private handle: Handle, private size: number) {}
  private run<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op, op);
    this.queue = next.catch(() => undefined);
    return next;
  }
  private async open() {
    if (!this.writable) {
      this.writable = await this.handle.createWritable({ keepExistingData: true });
      await this.writable.truncate?.(this.size);
    }
    return this.writable;
  }
  private async commitNow() { const w = this.writable; this.writable = undefined; await w?.close(); }
  write(offset: number, bytes: Uint8Array) {
    return this.run(async () => { const w = await this.open(); await w.seek(offset); await w.write(bytes as BufferSource); });
  }
  commit() { return this.run(() => this.commitNow()); }
  close() { return this.run(() => this.commitNow()); }
  /**
   * Cancel: after the writes already queued, drops the open writable and its temporary copy without committing it.
   * An open writable would otherwise keep the file locked, so removing it would fail and leave it behind.
   */
  abort() {
    return this.run(async () => {
      const w = this.writable; this.writable = undefined;
      try { await (w?.abort ? w.abort() : w?.close()); } catch { /* Already closed. */ }
    });
  }
  file() { return this.run(() => this.handle.getFile()); }
}

/** Asks where to save (Chromium), or makes a private file. Call from a click: the picker needs the gesture. */
export async function newSink(offer: DirectOffer): Promise<{ sink: DirectSink; place: SinkPlace } | undefined> {
  if (canPickSaveFile()) {
    let handle: Handle;
    try { handle = await (window as unknown as { showSaveFilePicker(o: unknown): Promise<Handle> }).showSaveFilePicker({ suggestedName: offer.name }); }
    catch (e) { if ((e as DOMException)?.name === 'AbortError') return undefined; throw e; }
    return { sink: new HandleSink(handle, offer.size), place: { kind: 'picked', handle } };
  }
  if (!canSavePrivately()) throw new Error('This browser can’t receive large files directly. Try Chrome, Edge, Firefox or Safari 17 or later.');
  const estimate = await navigator.storage.estimate?.().catch(() => undefined);
  if (estimate?.quota !== undefined && estimate.usage !== undefined && estimate.quota - estimate.usage < offer.size) {
    throw new Error(`Not enough room in this browser for ${offer.name}. Free some space and try again.`);
  }
  // Asked, not awaited: Firefox answers only once the person responds to its prompt, and the file can be written meanwhile.
  void navigator.storage.persist?.().catch(() => false);
  const name = `${offer.manifest}.part`;
  return { sink: new HandleSink(await privateHandle(name), offer.size), place: { kind: 'private', name } };
}

/** Opens a saved place again to resume. A picked file may need the person's permission again: call from a click. */
export async function reopenSink(place: SinkPlace, offer: DirectOffer): Promise<DirectSink> {
  if (place.kind === 'private') return new HandleSink(await privateHandle(place.name), offer.size);
  const handle = place.handle as Handle;
  if (handle.queryPermission && await handle.queryPermission({ mode: 'readwrite' }) !== 'granted'
    && await handle.requestPermission?.({ mode: 'readwrite' }) !== 'granted') throw new Error('Meshrooms needs permission to keep writing that file.');
  return new HandleSink(handle, offer.size);
}

async function privateHandle(name: string) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('direct', { create: true });
  const handle = await dir.getFileHandle(name, { create: true }) as Handle;
  if (typeof handle.createWritable !== 'function') throw new Error('This browser can’t write large files yet. Try Chrome, Edge or Firefox.');
  return handle;
}

/** Hands a finished private file to the person as a download, streamed from disk. */
export async function saveFile(file: Blob, name: string) {
  const url = URL.createObjectURL(file);
  const link = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
/**
 * A finished download's file, read from where it was written. After a reload nothing else holds it: Save reads the
 * private file (or the picked one) again. A private file that is gone or incomplete is an error, never an empty save.
 */
export async function placeFile(place: SinkPlace, offer: DirectOffer): Promise<Blob> {
  let file: Blob | undefined;
  if (place.kind === 'picked') file = await place.handle.getFile();
  else {
    try { file = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle('direct')).getFileHandle(place.name)).getFile(); }
    catch { /* Gone: reported below. */ }
  }
  if (!file || file.size !== offer.size) throw new Error(`${offer.name} is no longer in this browser. Remove it and download it again.`);
  return file;
}
/** Lets go of a private file: a partial one after Cancel, a finished one once it is removed or its message is deleted. */
export async function dropPrivate(place: SinkPlace) {
  if (place.kind !== 'private') return;
  try { const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('direct'); await dir.removeEntry(place.name); } catch { /* Already gone. */ }
}
