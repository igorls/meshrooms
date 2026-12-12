import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { Copy } from '../../../platform/i18n/copy';
import { DraftStore } from '../../../state/prefs/draft-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Composer, ConnectionLine, DecisionForm, VisibilityNote } from './composer';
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

  it('shows a paused delivery warning even when another device is connected', async () => {
    const fixture = TestBed.createComponent(ConnectionLine);
    fixture.componentRef.setInput('connectedCount', 2);
    fixture.componentRef.setInput('syncPaused', true);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('Sync paused');
    expect(fixture.nativeElement.querySelector('.is-connected')).toBeNull();
    fixture.componentRef.setInput('syncPaused', false);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.is-connected')).not.toBeNull();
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
    expect((submitted[0] as { multiSelect?: boolean }).multiSelect).toBeUndefined();
  });

  it('toggles multiSelect in DecisionForm choice mode and hides/omits it in plan-review mode', async () => {
    const fixture = TestBed.createComponent(DecisionForm);
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const checkboxes = Array.from(el.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    // First checkbox in choice mode is "Allow multiple choices", second is "Ask agents"
    const multiCheckbox = checkboxes.find(c =>
      c.closest('label')?.textContent?.includes('Allow multiple choices')
    ) as HTMLInputElement;
    expect(multiCheckbox).toBeDefined();
    expect(multiCheckbox.checked).toBe(false);

    multiCheckbox.click();
    await fixture.whenStable();
    expect(multiCheckbox.checked).toBe(true);

    const inputs = Array.from(el.querySelectorAll('input[type="text"]')) as HTMLInputElement[];
    inputs[0].value = 'Pick features';
    inputs[0].dispatchEvent(new Event('input'));
    inputs[1].value = 'Auth';
    inputs[1].dispatchEvent(new Event('input'));
    inputs[2].value = 'Sync';
    inputs[2].dispatchEvent(new Event('input'));
    await fixture.whenStable();

    const submitted: Array<{ mode: string; multiSelect?: boolean }> = [];
    fixture.componentInstance.submitDecision.subscribe(d => submitted.push(d));

    (el.querySelector('button[type="submit"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(submitted[0]).toMatchObject({ mode: 'choice', multiSelect: true });

    // Switching to plan-review hides the multi-select toggle and omits multiSelect from submit
    const planRadio = Array.from(el.querySelectorAll('input[type="radio"]')).find(r =>
      r.closest('label')?.textContent?.includes('Plan review')
    ) as HTMLInputElement;
    planRadio.click();
    await fixture.whenStable();
    const hiddenCheckbox = Array.from(el.querySelectorAll('input[type="checkbox"]')).find(c =>
      c.closest('label')?.textContent?.includes('Allow multiple choices')
    );
    expect(hiddenCheckbox).toBeUndefined();

    (el.querySelector('button[type="submit"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(submitted[1].mode).toBe('plan-review');
    expect(submitted[1].multiSelect).toBeUndefined();
  });

  it('opens # task autocomplete ordered by stage, inserts task:<shortId> or full UUID on collision, and ignores #123 / code spans / active @mention', async () => {
    const roomStore = TestBed.inject(RoomStore);
    roomStore.setRoomId('room-tasks');
    roomStore.applyStatus(1, {
      title: 'Task Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-self',
      requests: [],
      members: [
        { id: 'm-1', name: 'Ada', role: 'human' },
        { id: 'a-1', name: 'Grok', role: 'agent', operatorId: 'm-1' },
      ],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: false,
      repositories: [],
      claims: [],
      agentInvites: [],
      expiresAt: undefined,
      relayUrl: undefined,
    });

    const baseTask = {
      notes: '',
      createdBy: 'm-1',
      updatedBy: 'm-1',
      updatedAt: '2026-01-01T00:00:00.000Z',
      revision: 1,
    };
    const tasks: readonly Task[] = [
      { ...baseTask, id: '1111aaaa-0000-4000-8000-000000000001', title: 'Shipped cleanup', status: 'done' },
      { ...baseTask, id: '2222bbbb-0000-4000-8000-000000000002', title: 'Write docs', status: 'todo' },
      { ...baseTask, id: '4e73cb6e-0000-4000-8000-000000000003', title: 'Composer mentions', status: 'doing' },
      { ...baseTask, id: '3333cccc-0000-4000-8000-000000000004', title: 'Audit chips', status: 'review' },
    ];

    const fixture = TestBed.createComponent(Composer);
    fixture.componentRef.setInput('roomId', 'room-tasks');
    fixture.componentRef.setInput('title', 'Task Room');
    fixture.componentRef.setInput('tasks', tasks);
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const textarea = el.querySelector('textarea') as HTMLTextAreaElement;

    // Typing # opens task picker ordered doing -> review -> todo -> done.
    textarea.focus();
    textarea.value = 'Check #';
    textarea.setSelectionRange(7, 7);
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    const list = el.querySelector('ul[mrTaskMentionList]');
    expect(list).toBeTruthy();
    expect(textarea.getAttribute('aria-expanded')).toBe('true');
    expect(textarea.getAttribute('aria-controls')).toBe(list?.getAttribute('id'));

    const titles = Array.from(el.querySelectorAll('.mr-task-mention-list__title')).map(n =>
      n.textContent?.trim()
    );
    expect(titles).toEqual(['Composer mentions', 'Audit chips', 'Write docs', 'Shipped cleanup']);

    // ArrowDown moves to "Audit chips", Enter inserts task:3333cccc without submitting.
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await fixture.whenStable();
    expect(textarea.getAttribute('aria-activedescendant')).toContain('-option-1');

    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await fixture.whenStable();
    expect(textarea.value).toBe('Check task:3333cccc ');
    expect(sentCalls.length).toBe(0);
    expect(el.querySelector('ul[mrTaskMentionList]')).toBeNull();

    // Tab selection filters by ID prefix and inserts task:4e73cb6e .
    textarea.value = '#4e73';
    textarea.setSelectionRange(5, 5);
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(el.querySelectorAll('ul[mrTaskMentionList] li').length).toBe(1);
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    await fixture.whenStable();
    expect(textarea.value).toBe('task:4e73cb6e ');

    // Unmatched #123 keeps picker closed and Enter sends the message normally.
    textarea.value = 'See PR #123';
    textarea.setSelectionRange(11, 11);
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(el.querySelector('ul[mrTaskMentionList]')).toBeNull();
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await fixture.whenStable();
    expect(sentCalls.at(-1)).toMatchObject({ kind: 'send', text: 'See PR #123' });

    // Inside backtick code span does NOT open picker.
    textarea.value = '`#comp';
    textarea.setSelectionRange(6, 6);
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(el.querySelector('ul[mrTaskMentionList]')).toBeNull();

    // Active @mention suppresses # task picker.
    textarea.value = '#comp @Gr';
    textarea.setSelectionRange(9, 9);
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(el.querySelector('ul[mrMentionList]')).toBeTruthy();
    expect(el.querySelector('ul[mrTaskMentionList]')).toBeNull();

    // Escape closes task picker without cancelling an active reply draft.
    fixture.componentInstance.setReplyTarget('msg-1');
    textarea.value = '#comp';
    textarea.setSelectionRange(5, 5);
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(el.querySelector('ul[mrTaskMentionList]')).toBeTruthy();
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    expect(el.querySelector('ul[mrTaskMentionList]')).toBeNull();
    expect(fixture.componentInstance.replyToId()).toBe('msg-1');

    // Colliding 8-char prefixes insert the full UUID.
    fixture.componentRef.setInput('tasks', [
      { ...baseTask, id: '4e73cb6e-aaaa-4000-8000-000000000001', title: 'Alpha collide', status: 'doing' },
      { ...baseTask, id: '4e73cb6e-bbbb-4000-8000-000000000002', title: 'Beta collide', status: 'doing' },
    ]);
    await fixture.whenStable();
    textarea.value = '#alpha';
    textarea.setSelectionRange(6, 6);
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await fixture.whenStable();
    expect(textarea.value).toBe('task:4e73cb6e-aaaa-4000-8000-000000000001 ');
  });
});
