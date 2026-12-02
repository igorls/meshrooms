import { TestBed } from '@angular/core/testing';
import { STORAGE_PREFIXES } from './storage-names';
import { ReactionSeen } from './reaction-seen';

const ROOM = '11111111-1111-4111-8111-111111111111';
const message = (n: number) => `${String(n).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
const CLAUDE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CODEX = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

describe('ReactionSeen', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_PREFIXES.reactionsSeen + ROOM);
    TestBed.resetTestingModule();
  });

  it('counts everything from before the room was first shown as seen', () => {
    const seen = TestBed.inject(ReactionSeen);
    expect(seen.isUnseen(ROOM, message(1), Date.now() - 60_000, '👍', CLAUDE)).toBe(false);
    expect(seen.isUnseen(ROOM, message(2), Date.now() + 60_000, '👍', CLAUDE)).toBe(true);
  });

  it('remembers what was marked, per member and emoji, across page loads', () => {
    const later = Date.now() + 60_000;
    const first = TestBed.inject(ReactionSeen);
    expect(first.isUnseen(ROOM, message(1), later, '🎉', CLAUDE)).toBe(true);
    first.mark(ROOM, message(1), later, '🎉', [CLAUDE]);
    expect(first.isUnseen(ROOM, message(1), later, '🎉', CLAUDE)).toBe(false);
    expect(first.isUnseen(ROOM, message(1), later, '🎉', CODEX)).toBe(true);
    expect(first.isUnseen(ROOM, message(1), later, '👀', CLAUDE)).toBe(true);

    TestBed.resetTestingModule();
    const second = TestBed.inject(ReactionSeen);
    expect(second.isUnseen(ROOM, message(1), later, '🎉', CLAUDE)).toBe(false);
    expect(second.isUnseen(ROOM, message(1), later, '🎉', CODEX)).toBe(true);
  });

  it('stays bounded by counting the oldest messages as seen', () => {
    const base = Date.now() + 60_000;
    const seen = TestBed.inject(ReactionSeen);
    seen.isUnseen(ROOM, message(0), base, '👍', CLAUDE);
    for (let n = 1; n <= 401; n++) seen.mark(ROOM, message(n), base + n, '👍', [CLAUDE]);

    const stored = JSON.parse(localStorage.getItem(STORAGE_PREFIXES.reactionsSeen + ROOM) ?? '{}') as { seen: unknown[] };
    expect(stored.seen.length).toBe(301);
    expect(seen.isUnseen(ROOM, message(50), base + 50, '👍', CODEX)).toBe(false);
    expect(seen.isUnseen(ROOM, message(300), base + 300, '👍', CODEX)).toBe(true);
    expect(seen.isUnseen(ROOM, message(300), base + 300, '👍', CLAUDE)).toBe(false);
  });

  it('has nothing to say without a room', () => {
    expect(TestBed.inject(ReactionSeen).isUnseen('', message(1), Date.now() + 60_000, '👍', CLAUDE)).toBe(false);
  });
});
