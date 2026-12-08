import { describe, expect, it } from 'vitest';
import { TimelineProjector, statusPartsOf } from './projection';
import { makeRoomStatus, makeSavedMessage } from './data-plane.contract';
import type { MessageRowView } from './protocol.model';

describe('authorCompany on a message row', () => {
  it('is the person’s own company, an agent’s operator’s and never its own, cleaned of hidden characters', () => {
    const status = statusPartsOf(makeRoomStatus({
      members: [
        { id: 'm-ana', name: 'Ana', role: 'human', company: { id: 'c-1', name: 'Bright\u200bwater \u202eSoftware' } },
        { id: 'm-sam', name: 'Sam', role: 'human' },
        { id: 'a-ana', name: 'Helper', role: 'agent', operatorId: 'm-ana', company: { id: 'c-2', name: 'Claimed Corp' } },
        { id: 'a-sam', name: 'Other', role: 'agent', operatorId: 'm-sam', company: { id: 'c-2', name: 'Claimed Corp' } },
      ],
    }));
    const snap = new TimelineProjector().projectSnapshot({
      messages: ['m-ana', 'a-ana', 'm-sam', 'a-sam'].map((memberId, i) =>
        makeSavedMessage({ id: `msg-${String(i)}`, memberId, at: 1000 + i * 600_000, text: `hello ${String(i)}` })
      ),
      tasks: [],
      taskOps: [],
      decisionOps: [],
      status,
      reactions: [],
      retractions: [],
      readPosition: undefined,
      view: { zoom: 'full', expandedStacks: [], expandedFolds: [] },
      hasOlder: false,
      loadingOlder: false,
      isLocal: false,
    });
    const rows = snap
      .materialize(0, snap.totalRows)
      .filter((r): r is MessageRowView => r.kind === 'message')
      .map(r => [r.memberId, r.authorCompany]);
    expect(rows).toEqual([
      ['m-ana', 'Brightwater Software'],
      ['a-ana', 'Brightwater Software'],
      ['m-sam', null],
      ['a-sam', null],
    ]);
  });
});
