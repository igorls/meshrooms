import { expect, test } from 'bun:test';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { readCompleteLines, readPostedNotices } = require('./desktop-smoke-log.mjs') as {
  readCompleteLines(path: string): string[];
  readPostedNotices(path: string): unknown[];
};

test('a smoke reader sees each notification after the desktop finishes its line', () => {
  const file = join(tmpdir(), 'meshrooms-notices-' + crypto.randomUUID());
  try {
    expect(readPostedNotices(file)).toEqual([]);
    writeFileSync(file, '{"title":"First"}\n{"title":"Sec');
    expect(readPostedNotices(file)).toEqual([{ title: 'First' }]);
    appendFileSync(file, 'ond"}');
    expect(readPostedNotices(file)).toEqual([{ title: 'First' }]);
    appendFileSync(file, Buffer.from([0x0d, 0x0a]));
    expect(readPostedNotices(file)).toEqual([{ title: 'First' }, { title: 'Second' }]);
    appendFileSync(file, '{"withdraw":"previous"}\n{"title":"Approval","target":{"kind":"app"}}\n');
    expect(readPostedNotices(file)).toEqual([{ title: 'First' }, { title: 'Second' }, { title: 'Approval', target: { kind: 'app' } }]);
    appendFileSync(file, 'invalid\n');
    expect(() => readPostedNotices(file)).toThrow(SyntaxError);
  } finally {
    rmSync(file, { force: true });
  }
});

test('the click smoke waits for the complete URL before opening it', () => {
  const file = join(tmpdir(), 'meshrooms-opened-' + crypto.randomUUID());
  try {
    writeFileSync(file, 'http://127.0.0.1:');
    expect(readCompleteLines(file)).toEqual([]);
    appendFileSync(file, '12345/room\n');
    expect(readCompleteLines(file)).toEqual(['http://127.0.0.1:12345/room']);
  } finally {
    rmSync(file, { force: true });
  }
});
