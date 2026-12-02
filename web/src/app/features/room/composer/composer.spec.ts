import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { Copy } from '../../../platform/i18n/copy';
import { DraftStore } from '../../../state/prefs/draft-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Composer, DecisionForm, VisibilityNote } from './composer';
import { TopicStore } from '../../../state/room/topic-store';

const EMPTY_WINDOW = { hasOlder: false, hasNewer: false, newerUnread: 0 };

describe('Room composer', () => {
  let rejectNextSend = false;
  const sentCalls: unknown[] = [];

  function makePlane(): DataPlane {
    return {
      isLocal: false,
      label: 'Meshrooms',
      start: async () => ({ deviceId: 'd-self', recent: [], name: 'Ada' }),
      health: async () => ({}),
      roomInfo: async () => ({ title: 'Compose Room' }),
      roomOrigin: () => 'http://localhost',
      open: async () => undefined,
      close: async () => undefined,
      leave: () => undefined,
      forget: async () => [],
      setView: () => undefined,
      page: async () => ({ ops: [], window: EMPTY_WINDOW }),
      command: async () => ({}),
      session: async (_roomId, call) => {
        if (call.kind === 'send') {
          if (rejectNextSend) {
            rejectNextSend = false;
            throw new Error('offline');
          }
          sentCalls.push(call);
        }
        return undefined as never;
      },
      avatars: { acquire: () => '', release: () => undefined },
      livePort: async () => new MessageChannel().port1,
      setVisibility: () => undefined,
      events: () => () => undefined,
    };
  }

  beforeEach(async () => {
    if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: (query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        }),
      });
    }
    rejectNextSend = false;
    sentCalls.length = 0;

    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: makePlane() },
        RoomStore,
        TimelineStore,
        PresenceStore,
        DecisionsStore,
        TopicStore,
      ],
    });
    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common', 'room']);
    TestBed.inject(Copy);
  });

  it('saves draft synchronously on input and restores text + reply on send failure', async () => {
    const roomStore = TestBed.inject(RoomStore);
    const draftStore = TestBed.inject(DraftStore);
    draftStore.clear('d-self', 'room-draft');
    roomStore.setRoomId('room-draft');
    roomStore.applyStatus(1, {
      title: 'Compose Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-self',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: { ...DEFAULT_ROOM_SETTINGS, historyForNewcomers: true },
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
      expiresAt: undefined,
      relayUrl: undefined,
    });

    const fixture = TestBed.createComponent(Composer);
    fixture.componentRef.setInput('roomId', 'room-draft');
    fixture.componentRef.setInput('title', 'Compose Room');
    await fixture.whenStable();

    const textarea = fixture.nativeElement.querySelector('textarea') as HTMLTextAreaElement;
    textarea.value = 'Draft message';
    textarea.dispatchEvent(new Event('input'));
    fixture.componentInstance.setReplyTarget('msg-prev');
    await fixture.whenStable();

    expect(draftStore.read('d-self', 'room-draft')).toEqual({
      text: 'Draft message',
      replyId: 'msg-prev',
    });

    rejectNextSend = true;
    const sendBtn = fixture.nativeElement.querySelector('button[type="submit"]') as HTMLButtonElement;
    sendBtn.click();
    await fixture.whenStable();

    expect(textarea.value).toBe('Draft message');
    expect(fixture.componentInstance.replyToId()).toBe('msg-prev');
    expect(sentCalls.length).toBe(0);
  });

  it('tags what it sends with the topic shown, or the one picked instead', async () => {
    const roomStore = TestBed.inject(RoomStore);
    roomStore.setRoomId('room-topic');
    const topics = TestBed.inject(TopicStore);
    topics.setActiveTopic('room-ui/spec');

    const fixture = TestBed.createComponent(Composer);
    fixture.componentRef.setInput('roomId', 'room-topic');
    fixture.componentRef.setInput('title', 'Compose Room');
    await fixture.whenStable();

    const textarea = fixture.nativeElement.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea.placeholder).toContain('#room-ui › spec');
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-topic-picker]')?.textContent).toContain('room-ui › spec');

    textarea.value = 'Tagged';
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    (fixture.nativeElement.querySelector('button[type="submit"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(sentCalls.at(-1)).toMatchObject({ kind: 'send', text: 'Tagged', topicTag: 'room-ui/spec' });

    // Showing the whole room again sends untagged.
    topics.setActiveTopic(null);
    await fixture.whenStable();
    textarea.value = 'Plain';
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    (fixture.nativeElement.querySelector('button[type="submit"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(sentCalls.at(-1)).toMatchObject({ kind: 'send', text: 'Plain' });
    expect(sentCalls.at(-1)).not.toHaveProperty('topicTag');
  });

  it('renders VisibilityNote when historyForNewcomers is enabled (#151)', async () => {
    const fixture = TestBed.createComponent(VisibilityNote);
    fixture.componentRef.setInput('visible', true);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('New members will see this');

    fixture.componentRef.setInput('visible', false);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent?.trim()).toBe('');
  });

  it('submits DecisionForm choice draft with options', async () => {
    const fixture = TestBed.createComponent(DecisionForm);
    await fixture.whenStable();

    const submitted: unknown[] = [];
    fixture.componentInstance.submitDecision.subscribe(d => submitted.push(d));

    const inputs = Array.from(fixture.nativeElement.querySelectorAll('input[type="text"]')) as HTMLInputElement[];
    inputs[0].value = 'Which transport?';
    inputs[0].dispatchEvent(new Event('input'));
    inputs[1].value = 'WebSocket';
    inputs[1].dispatchEvent(new Event('input'));
    inputs[2].value = 'SSE';
    inputs[2].dispatchEvent(new Event('input'));
    await fixture.whenStable();

    const submit = fixture.nativeElement.querySelector('button[type="submit"]') as HTMLButtonElement;
    submit.click();
    await fixture.whenStable();

    expect(submitted.length).toBe(1);
    expect(submitted[0]).toMatchObject({
      question: 'Which transport?',
      mode: 'choice',
      options: ['WebSocket', 'SSE'],
    });
  });
});
