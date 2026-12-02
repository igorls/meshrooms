import { describe, expect, test } from 'bun:test';
import { HandleSink } from './direct-sinks';

/**
 * A file handle like OPFS's: each writable works on its own copy (the swap file) and replaces the file on close, so
 * two writables open at once lose each other's writes, and a writable used after its close throws.
 */
function fakeHandle(size: number) {
  let file = new Uint8Array(size);
  let opened = 0, open = 0, maxOpen = 0;
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const handle = {
    name: 'fake.bin',
    async createWritable() {
      opened++; open++; maxOpen = Math.max(maxOpen, open);
      await tick();
      let copy = file.slice(), at = 0, closed = false;
      return {
        async truncate(n: number) { await tick(); const next = new Uint8Array(n); next.set(copy.subarray(0, n)); copy = next; },
        async seek(position: number) { if (closed) throw new Error('closed'); await tick(); at = position; },
        async write(data: BufferSource) {
          if (closed) throw new Error('closed');
          if (!(data instanceof Uint8Array)) throw new TypeError('not bytes');
          const bytes = data;
          await tick(); copy.set(bytes, at); at += bytes.length;
        },
        async close() { if (closed) throw new Error('closed twice'); await tick(); closed = true; open--; file = copy; },
        async abort() { if (closed) throw new Error('closed twice'); await tick(); closed = true; open--; },
      };
    },
    async getFile() { return new Blob([file]); },
  };
  return { handle, file: () => file, opened: () => opened, maxOpen: () => maxOpen, open: () => open };
}

describe('HandleSink', () => {
  test('writes, commits and closes arriving at once run in order, so no write is lost', async () => {
    const fake = fakeHandle(16);
    const sink = new HandleSink(fake.handle as never, 16);
    const piece = (n: number) => new Uint8Array(4).fill(n);
    await Promise.all([
      sink.write(0, piece(1)),
      sink.write(4, piece(2)),
      sink.commit(),
      sink.write(8, piece(3)),
      sink.commit(),
      sink.write(12, piece(4)),
      sink.close(),
    ]);
    expect([...fake.file()]).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4]);
    expect(fake.maxOpen()).toBe(1);
    expect(fake.opened()).toBe(3);
    expect(new Uint8Array(await (await sink.file()).arrayBuffer())).toEqual(fake.file());
  });

  test('a failed write rejects for its caller and the next operation still runs', async () => {
    const fake = fakeHandle(8);
    const sink = new HandleSink(fake.handle as never, 8);
    await expect(sink.write(0, 'not bytes' as never)).rejects.toThrow();
    await sink.write(0, new Uint8Array(8).fill(9));
    await sink.close();
    expect([...fake.file()]).toEqual([9, 9, 9, 9, 9, 9, 9, 9]);
  });

  test('abort after writes leaves no writable open, so the file can be removed, and commits nothing', async () => {
    const fake = fakeHandle(8);
    const sink = new HandleSink(fake.handle as never, 8);
    const written = sink.write(0, new Uint8Array(8).fill(7));
    const aborted = sink.abort();
    await Promise.all([written, aborted]);
    expect(fake.open()).toBe(0);
    expect(fake.opened()).toBe(1);
    expect([...fake.file()]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    await sink.abort();
    expect(fake.open()).toBe(0);
  });
});
