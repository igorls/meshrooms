import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { formatMessageThreadId, formatTaskThreadId } from '@domain/browser/work-threads';
import { parseMarkdown } from '@domain/markdown';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { MessageRowView, SessionCall } from '../../../data-plane/protocol.model';
import { Clock } from '../../../platform/clock';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { ThreadStore } from '../../../state/room/thread-store';
import { WorkThread } from './work-thread';

const ROOM = '22222222-2222-4222-8222-222222222222';
const TASK_THREAD = formatTaskThreadId('11111111-1111-4111-8111-111111111111');
const ANCHOR = '33333333-3333-4333-8333-333333333333';
const MESSAGE_THREAD = formatMessageThreadId(ANCHOR);

type Anchor = Pick<MessageRowView, 'id' | 'memberId' | 'retracted'> | null;

@Component({
  imports: [WorkThread],
  template: `<mr-work-thread [threadId]="threadId()" [anchor]="anchor()" [assigneeId]="assigneeId()" />`,
})
class Host {
  readonly threadId = signal(TASK_THREAD);
  readonly anchor = signal<Anchor>(null);
  readonly assigneeId = signal<string | undefined>(undefined);
}

function row(id: string, memberId: string, extra: Partial<MessageRowView> = {}): MessageRowView {
  const agent = memberId === 'm-2';
  return {
    kind: 'message',
    key: `msg:d:${id}`,
    id,
    memberId,
    deviceId: 'd-2',
    at: Date.now() - 5_000,
    authorName: agent ? 'Scout' : 'Ada',
    authorKnown: true,
    authorRole: agent ? 'agent' : 'human',
    authorAvatar: null,
    operatorId: null,
    operatorName: null,
    runtimeLabel: null,
    mine: memberId === 'm-1',
    ownDevice: false,
    continuation: false,
    forYou: false,
    retracted: false,
    isCanonical: true,
    equivocating: false,
    idCollision: false,
    inStackId: null,
    replyTo: null,
    text: 'hello',
    blocks: parseMarkdown('hello'),
    segments: [],
    attachments: [],
    reactions: [],
    receipts: { show: false, delivered: 0, total: 0, isLocal: false },
    estimate: 48,
    ...extra,
  };
}

describe('WorkThread', () => {
  let pending: { resolve: () => void; reject: (error: Error) => void }[];
  let calls: SessionCall[];

  async function setup(threads: Record<string, readonly MessageRowView[]> = {}) {
    pending = [];
    calls = [];
    const plane = {
      session: (_roomId: string, call: SessionCall) => {
        calls.push(call);
        return new Promise<never>((resolve, reject) => {
          pending.push({ resolve: () => { resolve(undefined as never); }, reject });
        });
      },
      events: () => () => undefined,
      setVisibility: () => undefined,
      setView: () => undefined,
    } as unknown as DataPlane;
    const now = signal(Date.now()).asReadonly();

    TestBed.configureTestingModule({
      imports: [Host],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: plane },
        { provide: ROOM_ID, useValue: ROOM },
        { provide: Clock, useValue: { minute: now, halfMinute: now, second: now, acquireSecond: () => () => undefined } },
        RoomStore,
        ThreadStore,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane']);

    TestBed.inject(RoomStore).applyStatus(1, {
      title: 'Work Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [
        { id: 'm-1', name: 'Ada', role: 'human' },
        { id: 'm-2', name: 'Scout', role: 'agent', operatorId: 'm-1' },
        { id: 'm-3', name: 'Grace Hopper', role: 'agent', operatorId: 'm-1' },
      ],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
    });
    TestBed.inject(ThreadStore).apply(1, { threads, summaries: {} });

    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const textarea = () => el.querySelector('mr-work-thread textarea') as HTMLTextAreaElement;
    const type = async (text: string) => {
      textarea().value = text;
      textarea().dispatchEvent(new Event('input'));
      fixture.detectChanges();
      await fixture.whenStable();
    };
    const send = async () => {
      (el.querySelector('mr-work-thread .mr-composer-core__send') as HTMLButtonElement).click();
      fixture.detectChanges();
      await fixture.whenStable();
    };
    const settle = async () => {
      await Promise.resolve();
      await Promise.resolve();
      fixture.detectChanges();
      await fixture.whenStable();
    };
    return { fixture, host: fixture.componentInstance, el, textarea, type, send, settle };
  }

  it('keeps what is typed while a reply is sending', async () => {
    const { textarea, type, send, settle } = await setup({ [TASK_THREAD]: [row('tm-1', 'm-2')] });

    await type('First reply');
    await send();
    expect(calls).toHaveLength(1);
    expect(textarea().value).toBe('');

    await type('Second draft');
    pending[0]!.resolve();
    await settle();

    expect(calls[0]).toEqual({ kind: 'send', text: 'First reply', threadId: TASK_THREAD, replyTo: 'tm-1' });
    expect(textarea().value).toBe('Second draft');
  });

  it('puts a reply that failed back in the box, ahead of anything typed since', async () => {
    const { el, textarea, type, send, settle } = await setup({ [TASK_THREAD]: [row('tm-1', 'm-2')] });

    await type('Lost reply');
    await send();
    pending[0]!.reject(new Error('offline'));
    await settle();
    expect(textarea().value).toBe('Lost reply');
    expect(el.querySelector('.mr-work-thread__error')).not.toBeNull();

    await send();
    expect(textarea().value).toBe('');
    await type('And more');
    pending[1]!.reject(new Error('offline'));
    await settle();
    expect(textarea().value).toBe('Lost reply\nAnd more');
  });

  it('never answers the writer’s own message, nor a deleted one', async () => {
    const { host, fixture, type, send, settle } = await setup({
      [TASK_THREAD]: [row('tm-1', 'm-2'), row('tm-2', 'm-2', { retracted: true }), row('tm-3', 'm-1')],
      [MESSAGE_THREAD]: [row('tm-4', 'm-1')],
    });

    await type('To Scout');
    await send();
    pending[0]!.resolve();
    await settle();
    expect(calls[0]).toMatchObject({ replyTo: 'tm-1' });

    // A message thread hanging from the writer's own message, with only the writer in it: it answers nobody.
    host.threadId.set(MESSAGE_THREAD);
    host.anchor.set({ id: ANCHOR, memberId: 'm-1', retracted: false });
    fixture.detectChanges();
    await type('Note to self');
    await send();
    pending[1]!.resolve();
    await settle();
    expect(calls[1]).not.toHaveProperty('replyTo');

    // Someone else's anchor is answered, unless it was deleted or the panel can't show it.
    host.anchor.set({ id: ANCHOR, memberId: 'm-2', retracted: false });
    fixture.detectChanges();
    await type('To the anchor');
    await send();
    pending[2]!.resolve();
    await settle();
    expect(calls[2]).toMatchObject({ replyTo: ANCHOR });

    host.anchor.set({ id: ANCHOR, memberId: 'm-2', retracted: true });
    fixture.detectChanges();
    await type('To a deleted anchor');
    await send();
    pending[3]!.resolve();
    await settle();
    expect(calls[3]).not.toHaveProperty('replyTo');

    host.anchor.set(null);
    fixture.detectChanges();
    await type('To an anchor not shown');
    await send();
    pending[4]!.resolve();
    await settle();
    expect(calls[4]).not.toHaveProperty('replyTo');
  });

  it('addresses a task’s assignee by name while the thread answers nobody, and keeps the @ for the next reply', async () => {
    const { host, fixture, textarea, type, send, settle } = await setup();
    host.assigneeId.set('m-3');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(textarea().value).toBe('@Grace Hopper ');

    await type('@Grace Hopper please start');
    await send();
    expect(textarea().value).toBe('@Grace Hopper ');
    pending[0]!.resolve();
    await settle();
    expect(calls[0]).toEqual({ kind: 'send', text: '@Grace Hopper please start', threadId: TASK_THREAD });
    expect(textarea().value).toBe('@Grace Hopper ');

    // Once someone else speaks in the thread, the reply answers them and the untouched @ goes.
    TestBed.inject(ThreadStore).apply(2, { threads: { [TASK_THREAD]: [row('tm-9', 'm-3')] }, summaries: {} });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(textarea().value).toBe('');
  });

  it('moves an untouched @ to the new assignee when the task is handed on, and leaves one already written after', async () => {
    const { host, fixture, textarea, type } = await setup();
    host.assigneeId.set('m-2');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(textarea().value).toBe('@Scout ');

    host.assigneeId.set('m-3');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(textarea().value).toBe('@Grace Hopper ');

    // Handed to the writer: nobody to name.
    host.assigneeId.set('m-1');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(textarea().value).toBe('');

    host.assigneeId.set('m-2');
    fixture.detectChanges();
    await fixture.whenStable();
    await type('@Scout one question');
    host.assigneeId.set('m-3');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(textarea().value).toBe('@Scout one question');
  });

  it('writes no @ for the writer’s own task, nor over a draft already begun', async () => {
    const { host, fixture, textarea, type } = await setup();
    host.assigneeId.set('m-1');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(textarea().value).toBe('');

    await type('Already writing');
    host.assigneeId.set('m-3');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(textarea().value).toBe('Already writing');
  });

  it('offers the room’s members after an @, as the room’s composer does', async () => {
    const { el, type } = await setup();
    await type('@');
    const options = Array.from(el.querySelectorAll('mr-work-thread [role="option"]')).map(o => o.textContent ?? '');
    expect(options.some(o => o.includes('Scout'))).toBe(true);
    expect(options.some(o => o.includes('Grace Hopper'))).toBe(true);
  });
});
