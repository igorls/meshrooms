import { TestBed } from '@angular/core/testing';
import type { BrowserMember } from '@domain/browser/protocol';
import { ReactionSeen } from '../../../state/prefs/reaction-seen';
import { reactionsOwed } from './reaction-owed';

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLAUDE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const members: BrowserMember[] = [
  { id: ADA, name: 'Ada', role: 'human' },
  { id: CLAUDE, name: 'Claude', role: 'agent' },
];

describe('reactionsOwed', () => {
  let seen: ReactionSeen;
  let ROOM: string;
  const message = { id: '99999999-9999-4999-8999-999999999999', at: Date.now() + 60_000 };
  const old = { ...message, at: Date.now() - 60_000 };
  const chip = { emoji: '👍' as const, memberIds: [ADA, CLAUDE] };

  beforeEach(() => {
    ROOM = crypto.randomUUID();
    seen = TestBed.inject(ReactionSeen);
    seen.isUnseen(ROOM, message.id, 0, '👍', ADA);
  });

  it('owes another member\'s reaction this device never showed, and never the reader\'s own', () => {
    const owed = reactionsOwed({ roomId: ROOM, message, chip, landing: undefined, members, viewerId: ADA, seen });
    expect(owed).toEqual([{ token: CLAUDE, memberId: CLAUDE, name: 'Claude', agent: true, self: false }]);

    seen.mark(ROOM, message.id, message.at, '👍', [CLAUDE]);
    expect(reactionsOwed({ roomId: ROOM, message, chip, landing: undefined, members, viewerId: ADA, seen })).toEqual([]);
  });

  it('owes what lands while the row is on screen, the reader\'s own included, even on an old message', () => {
    const landing = { beat: 2, by: [ADA, CLAUDE] };
    const owed = reactionsOwed({ roomId: ROOM, message: old, chip, landing, members, viewerId: ADA, seen });
    expect(owed.map(o => [o.token, o.self])).toEqual([
      [`${ADA}#2`, true],
      [`${CLAUDE}#2`, false],
    ]);
  });

  it('owes nothing on a message from before the room was first shown here', () => {
    expect(reactionsOwed({ roomId: ROOM, message: old, chip, landing: undefined, members, viewerId: ADA, seen })).toEqual([]);
  });
});
