import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import type {
  DataEvent,
  MessageRowView,
  SessionCall,
  ThreadSummaryView,
  ThreadsSnapshot,
} from '../../data-plane/protocol.model';
import { ROOM_ID } from './room-context';
import { ThreadStore } from './thread-store';

function makeMessageRow(id: string, threadId: string, surface?: string): MessageRowView {
  return {
    kind: 'message',
    key: `dev-1:${id}`,
    id,
    deviceId: 'dev-1',
    memberId: 'm-1',
    authorName: 'Alex',
    authorKnown: true,
    authorRole: 'human',
    authorAvatar: null,
    operatorId: null,
    operatorName: null,
    runtimeLabel: null,
    at: 1_700_000_000_000,
    text: 'Thread update',
    blocks: [],
    segments: [],
    attachments: [],
    replyTo: null,
    reactions: [],
    receipts: { show: false, delivered: 0, total: 0, isLocal: false },
    retracted: false,
    continuation: false,
    forYou: false,
    mine: true,
    ownDevice: true,
    isCanonical: true,
    equivocating: false,
    idCollision: false,
    inStackId: null,
    threadId,
    ...(surface ? { surface } : {}),
    estimate: 48,
  };
}

describe('ThreadStore', () => {
  it('ingests threads.snapshot monotonically per room and exposes messagesFor/summaryFor', () => {
    let sink: ((events: readonly DataEvent[]) => void) | undefined;
    const bridgeStub = {
      registerSink: (s: { applyEvents: (events: readonly DataEvent[]) => void }) => {
        sink = s.applyEvents;
        return () => {
          sink = undefined;
        };
      },
    };
    const sessionCalls: Array<{ roomId: string; call: SessionCall }> = [];
    const dataPlaneStub = {
      session: vi.fn((roomId: string, call: SessionCall) => {
        sessionCalls.push({ roomId, call });
        return Promise.resolve(undefined);
      }),
    } as unknown as DataPlane;

    TestBed.configureTestingModule({
      providers: [
        ThreadStore,
        { provide: ROOM_ID, useValue: 'room-1' },
        { provide: DataBridge, useValue: bridgeStub },
        { provide: DATA_PLANE, useValue: dataPlaneStub },
      ],
    });
    const store = TestBed.inject(ThreadStore);
    const tid = 'task:11111111-2222-3333-4444-555555555555';
    const row = makeMessageRow('m-1', tid, 'needs-human');
    const summary: ThreadSummaryView = {
      threadId: tid,
      count: 1,
      participantIds: ['m-1'],
      lastAt: row.at,
      needsHumanCount: 1,
      hasOutcome: false,
    };
    const snap1: ThreadsSnapshot = {
      threads: { [tid]: [row] },
      summaries: { [tid]: summary },
    };

    // Ignores events for other rooms
    sink?.([{ t: 'threads.snapshot', roomId: 'room-other', rev: 1, value: snap1 }]);
    expect(store.messagesFor(tid)).toEqual([]);
    expect(store.summaryFor(tid)).toBeUndefined();

    // Applies rev 2 for active room
    sink?.([{ t: 'threads.snapshot', roomId: 'room-1', rev: 2, value: snap1 }]);
    expect(store.messagesFor(tid)).toEqual([row]);
    expect(store.summaryFor(tid)).toEqual(summary);

    // Ignores stale rev 1
    sink?.([{ t: 'threads.snapshot', roomId: 'room-1', rev: 1, value: { threads: {}, summaries: {} } }]);
    expect(store.messagesFor(tid)).toEqual([row]);

    // Switching room resets state
    store.setRoomId('room-2');
    expect(store.messagesFor(tid)).toEqual([]);
    expect(store.summaryFor(tid)).toBeUndefined();
  });

  it('sendToThread forwards threadId, non-default surface, and tracks sending/error state', async () => {
    const calls: Array<{ roomId: string; call: SessionCall }> = [];
    const dataPlaneStub = {
      session: vi.fn((roomId: string, call: SessionCall) => {
        calls.push({ roomId, call });
        return Promise.resolve(undefined);
      }),
    } as unknown as DataPlane;

    TestBed.configureTestingModule({
      providers: [
        ThreadStore,
        { provide: ROOM_ID, useValue: 'room-1' },
        {
          provide: DataBridge,
          useValue: { registerSink: () => () => undefined },
        },
        { provide: DATA_PLANE, useValue: dataPlaneStub },
      ],
    });
    const store = TestBed.inject(ThreadStore);
    const tid = 'task:11111111-2222-3333-4444-555555555555';

    // Default 'thread' surface omits surface key for compact packets
    await store.sendToThread(tid, 'Working on it', 'thread');
    expect(calls[0]).toEqual({
      roomId: 'room-1',
      call: { kind: 'send', text: 'Working on it', threadId: tid },
    });
    expect(store.sending()).toBe(false);
    expect(store.error()).toBeNull();

    // Explicit 'needs-human' or 'outcome' surface is forwarded
    await store.sendToThread(tid, 'Ready to review', 'outcome', { replyTo: 'm-0' });
    expect(calls[1]).toEqual({
      roomId: 'room-1',
      call: {
        kind: 'send',
        text: 'Ready to review',
        threadId: tid,
        surface: 'outcome',
        replyTo: 'm-0',
      },
    });
  });
});
