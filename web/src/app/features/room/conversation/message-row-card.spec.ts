import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { AttachmentRef } from '@domain/browser/files';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { FilesDelta, MessageRowView } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { LayoutState } from '../../../platform/layout-state';
import { delay } from '../../../platform/timers';
import { RoomStore } from '../../../state/room/room-store';
import { CardTrust } from '../../../state/prefs/card-trust';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { MessageRow } from './message-row';

const ROOM = 'room-card-test';
const CARD_FILE: AttachmentRef = { id: 'att-card', name: 'status.html', type: 'text/plain', size: 30, sha256: 'a'.repeat(64) };
const PAGE_FILE: AttachmentRef = { id: 'att-page', name: 'report.html', type: 'text/plain', size: 30, sha256: 'b'.repeat(64) };
const NOTES_FILE: AttachmentRef = { id: 'att-notes', name: 'notes.txt', type: 'text/plain', size: 30, sha256: 'c'.repeat(64) };

function row(overrides: Partial<MessageRowView>): MessageRowView {
  return {
    kind: 'message',
    key: 'dev-agent:m1',
    id: '44444444-4444-4444-8444-444444444444',
    deviceId: 'dev-agent',
    memberId: '33333333-3333-4333-8333-333333333333',
    authorName: 'Build agent',
    authorKnown: true,
    authorRole: 'agent',
    authorAvatar: null,
    operatorId: null,
    operatorName: null,
    runtimeLabel: null,
    at: 1_700_000_000_000,
    text: 'Build 412 passed.',
    blocks: [{ type: 'paragraph', children: [{ type: 'text', text: 'Build 412 passed.' }] }],
    segments: [{ kind: 'text', text: 'Build 412 passed.' }],
    attachments: [],
    replyTo: null,
    reactions: [],
    receipts: { show: false, delivered: 0, total: 0, isLocal: false },
    retracted: false,
    continuation: false,
    forYou: false,
    mine: false,
    ownDevice: false,
    isCanonical: true,
    equivocating: false,
    idCollision: false,
    inStackId: null,
    estimate: 64,
    ...overrides,
  } as MessageRowView;
}

@Component({
  imports: [MessageRow],
  template: `<article mrMessageRow [row]="row()" [roomId]="roomId" [files]="files()" (fetchFile)="fetched.push($event)"></article>`,
})
class Host {
  readonly row = signal<MessageRowView>(row({}));
  readonly files = signal<FilesDelta['files']>({});
  readonly roomId = ROOM;
  readonly fetched: string[] = [];
}

describe('MessageRow cards (#407)', () => {
  async function setup(view: MessageRowView) {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en', 'pt-BR'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
        { provide: DATA_PLANE, useValue: { isLocal: false, label: 'test', events: () => () => undefined, setVisibility: () => undefined } as unknown as DataPlane },
        { provide: ROOM_ID, useValue: ROOM },
        { provide: LayoutState, useValue: { paneBeside: signal(true), coarse: signal(false) } },
        RoomStore,
        BoardStore,
        DecisionsStore,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room']);
    TestBed.inject(RoomStore).applyStatus(1, { trust: { unconfirmed: [], waiting: false, deviceAdmissions: { 'dev-agent': 10 } } });
    TestBed.inject(CardTrust).setAlways(ROOM, 'dev-agent', 10, false);
    const fixture = TestBed.createComponent(Host);
    fixture.componentInstance.row.set(view);
    const settle = async () => {
      for (let i = 0; i < 5; i++) {
        await delay(0);
        await fixture.whenStable();
        fixture.detectChanges();
      }
    };
    await settle();
    const el = fixture.nativeElement as HTMLElement;
    return { fixture, el, settle, cards: () => [...el.querySelectorAll('mr-agent-card')] };
  }

  it('shows a valid card as a title and a Show button, with the message text still there and no frame', async () => {
    const t = await setup(row({ attachments: [CARD_FILE], card: { attachment: 'att-card', title: 'Build 412', frame: 'card' } }));
    expect(t.cards()).toHaveLength(1);
    const card = t.cards()[0];
    expect(card.textContent).toContain('Build 412');
    expect(card.textContent).toContain('Card from Build agent.');
    expect(card.textContent).toContain('Always show cards from Build agent');
    expect(card.querySelector('button')?.textContent.trim()).toBe('Show');
    expect(t.el.querySelector('iframe')).toBeNull();
    expect(t.el.textContent).toContain('Build 412 passed.');
  });

  it('shows no card when the card fails its checks, and keeps the message', async () => {
    for (const card of [
      { attachment: 'att-missing', title: 'Build 412', frame: 'card' },
      { attachment: 'att-card', title: '', frame: 'card' },
      { attachment: 'att-card', title: 'Build 412', frame: 'window' },
      { attachment: 'att-card', title: 'Build 412', frame: 'card', height: 5000 },
      'att-card',
    ]) {
      TestBed.resetTestingModule();
      const t = await setup(row({ attachments: [NOTES_FILE, { ...CARD_FILE, name: 'status.txt' }], card }));
      expect(t.cards()).toHaveLength(0);
      expect(t.el.textContent).toContain('Build 412 passed.');
    }
  });

  it('keeps Show available and asks again when the signing device has a new admission', async () => {
    const t = await setup(row({ attachments: [CARD_FILE], card: { attachment: 'att-card', title: 'Build', frame: 'card' } }));
    const store = TestBed.inject(RoomStore);
    TestBed.inject(CardTrust).setAlways(ROOM, 'dev-agent', 10, true);
    store.applyStatus(2, { trust: { unconfirmed: [], waiting: true } });
    await t.settle();
    expect(t.cards()[0].querySelector('input[type="checkbox"]')).toBeNull();
    expect(t.cards()[0].querySelector('button')?.textContent.trim()).toBe('Show');
    store.applyStatus(3, { trust: { unconfirmed: [], waiting: false, deviceAdmissions: { 'dev-agent': 25 } } });
    await t.settle();
    expect(t.cards()[0].querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
    expect(t.el.querySelector('iframe')).toBeNull();
  });

  it('offers a Preview for a plain .html file, without the always choice, and none for other files', async () => {
    const t = await setup(row({ attachments: [NOTES_FILE, PAGE_FILE] }));
    expect(t.cards()).toHaveLength(1);
    const preview = t.cards()[0];
    expect(preview.textContent).toContain('report.html');
    expect(preview.textContent).toContain('HTML file from Build agent.');
    expect(preview.querySelector('button')?.textContent.trim()).toBe('Preview');
    expect(preview.querySelector('input[type="checkbox"]')).toBeNull();
    expect(t.el.querySelector('iframe')).toBeNull();
  });

  it('asks the room for the file on Show, and remembers the always choice by the signing device', async () => {
    const t = await setup(row({ attachments: [CARD_FILE], card: { attachment: 'att-card', title: 'Build 412', frame: 'bleed' } }));
    t.cards()[0].querySelector('button')?.click();
    await t.settle();
    expect(t.fixture.componentInstance.fetched).toEqual([CARD_FILE.sha256]);

    t.cards()[0].querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
    await t.settle();
    const trust = TestBed.inject(CardTrust);
    expect(trust.always(ROOM, 'dev-agent', 10)).toBe(true);
    expect(trust.always(ROOM, 'dev-other', 10)).toBe(false);
    expect(t.cards()[0].querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
    trust.setAlways(ROOM, 'dev-agent', 10, false);
  });

  it('shows no card on a deleted message', async () => {
    const t = await setup(row({ retracted: true, attachments: [CARD_FILE], card: { attachment: 'att-card', title: 'Build 412', frame: 'card' } }));
    expect(t.cards()).toHaveLength(0);
  });
});
