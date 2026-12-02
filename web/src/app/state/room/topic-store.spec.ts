import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { DataBridge } from '../../data-plane/data-bridge';
import type {
  DataEvent,
  SinceYouWereAwaySummary,
  TopicsSnapshot,
  TopicTreeNodeView,
} from '../../data-plane/protocol.model';
import { ROOM_ID } from './room-context';
import { TopicStore } from './topic-store';

function makeNode(
  path: string,
  overrides: Partial<TopicTreeNodeView> = {}
): TopicTreeNodeView {
  const parts = path.split('/');
  return {
    path,
    slug: parts[parts.length - 1],
    parentPath: parts.length > 1 ? parts.slice(0, -1).join('/') : null,
    depth: parts.length,
    directCount: 1,
    totalCount: 1,
    unreadCount: 0,
    openWorkCount: 0,
    lastActivityAt: 1_700_000_000_000,
    children: [],
    ...overrides,
  };
}

describe('TopicStore', () => {
  function setup(roomId = 'room-1') {
    let sink: ((events: readonly DataEvent[]) => void) | undefined;
    const bridgeStub = {
      registerSink: (s: { applyEvents: (events: readonly DataEvent[]) => void }) => {
        sink = s.applyEvents;
        return () => {
          sink = undefined;
        };
      },
    };
    TestBed.configureTestingModule({
      providers: [
        TopicStore,
        { provide: ROOM_ID, useValue: roomId },
        { provide: DataBridge, useValue: bridgeStub },
      ],
    });
    const store = TestBed.inject(TopicStore);
    return { store, emit: (events: readonly DataEvent[]) => sink?.(events) };
  }

  it('ingests topics.snapshot monotonically per room and resets on room switch', () => {
    const { store, emit } = setup('room-1');
    const child = makeNode('infra/ci', { directCount: 2, totalCount: 2, openWorkCount: 1 });
    const root = makeNode('infra', { directCount: 0, totalCount: 2, openWorkCount: 1, children: [child] });
    const snap: TopicsSnapshot = {
      roots: [root],
      flat: [root, child],
      counts: { totalTopics: 2, taggedItems: 2, untaggedItems: 3, activeFilter: null, activeMatchCount: 5 },
    };

    // Ignores other room
    emit([{ t: 'topics.snapshot', roomId: 'room-other', rev: 1, value: snap }]);
    expect(store.flat()).toEqual([]);

    // Applies rev 2
    emit([{ t: 'topics.snapshot', roomId: 'room-1', rev: 2, value: snap }]);
    expect(store.roots().length).toBe(1);
    expect(store.flat().map(n => n.path)).toEqual(['infra', 'infra/ci']);
    expect(store.counts().taggedItems).toBe(2);

    // Ignores stale rev 1
    emit([
      {
        t: 'topics.snapshot',
        roomId: 'room-1',
        rev: 1,
        value: {
          roots: [],
          flat: [],
          counts: { totalTopics: 0, taggedItems: 0, untaggedItems: 0, activeFilter: null, activeMatchCount: 0 },
        },
      },
    ]);
    expect(store.flat().length).toBe(2);

    // Room switch resets state
    store.setRoomId('room-2');
    expect(store.flat()).toEqual([]);
    expect(store.activeTopic()).toBeNull();
  });

  it('supports setActiveTopic, toggleTopic, prefix-safe matchesActiveTopic, and addDraftTopic', () => {
    const { store, emit } = setup('room-1');
    const child = makeNode('infra/ci', { directCount: 2, totalCount: 2 });
    const root = makeNode('infra', { directCount: 1, totalCount: 3, children: [child] });
    emit([
      {
        t: 'topics.snapshot',
        roomId: 'room-1',
        rev: 1,
        value: {
          roots: [root],
          flat: [root, child],
          counts: { totalTopics: 2, taggedItems: 3, untaggedItems: 1, activeFilter: null, activeMatchCount: 4 },
        },
      },
    ]);

    expect(store.matchesActiveTopic(undefined)).toBe(true);
    store.setActiveTopic('Infra');
    expect(store.activeTopic()).toBe('infra');
    expect(store.counts().activeMatchCount).toBe(3);
    expect(store.matchesActiveTopic('infra')).toBe(true);
    expect(store.matchesActiveTopic('infra/ci')).toBe(true);
    expect(store.matchesActiveTopic('infrastructure')).toBe(false);
    expect(store.matchesActiveTopic(undefined)).toBe(false);

    store.toggleTopic('infra');
    expect(store.activeTopic()).toBeNull();

    // Draft topic appears immediately with implicit parent
    expect(store.addDraftTopic('  Product / Onboarding ')).toBe('product/onboarding');
    expect(store.addDraftTopic('bad/a/b/c')).toBeNull();
    expect(store.flat().map(n => n.path)).toContain('product');
    expect(store.flat().map(n => n.path)).toContain('product/onboarding');
    expect(store.counts().totalTopics).toBe(4);
  });

  it('ingests away.snapshot monotonically and handles dismissAway per sinceAt', () => {
    const { store, emit } = setup('room-1');
    const away1: SinceYouWereAwaySummary = {
      visible: true,
      sinceAt: 1000,
      awayDurationMs: 60_000,
      unreadMessages: 3,
      directMentions: 1,
      newOutcomes: 0,
      pendingDecisions: 1,
      taskUpdates: 0,
      activeTopics: ['infra/ci'],
      highlights: [],
    };
    emit([{ t: 'away.snapshot', roomId: 'room-1', rev: 1, value: away1 }]);
    expect(store.awayVisible()).toBe(true);
    expect(store.awaySummary().unreadMessages).toBe(3);

    store.dismissAway();
    expect(store.awayVisible()).toBe(false);

    // Same sinceAt remains dismissed
    emit([{ t: 'away.snapshot', roomId: 'room-1', rev: 2, value: { ...away1, unreadMessages: 4 } }]);
    expect(store.awayVisible()).toBe(false);

    // New away session (different sinceAt) becomes visible again
    emit([{ t: 'away.snapshot', roomId: 'room-1', rev: 3, value: { ...away1, sinceAt: 2000 } }]);
    expect(store.awayVisible()).toBe(true);
  });
});
