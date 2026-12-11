import { Component, signal, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { vi } from 'vitest';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import type { FilesDelta, MessageRowView } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { MessageRow } from './message-row';

function makeRow(overrides: Partial<MessageRowView> = {}): MessageRowView {
  return {
    kind: 'message',
    key: 'dev-1:m-1',
    id: 'm-1',
    deviceId: 'dev-1',
    memberId: 'u-1',
    authorName: 'Ada',
    authorKnown: true,
    authorRole: 'human',
    authorAvatar: null,
    operatorId: null,
    operatorName: null,
    runtimeLabel: null,
    at: 1_700_000_000_000,
    text: 'Hello world',
    blocks: [{ type: 'paragraph', children: [{ type: 'text', text: 'Hello world' }] }],
    segments: [{ kind: 'text', text: 'Hello world' }],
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
    estimate: 56,
    ...overrides,
  };
}

@Component({
  imports: [MessageRow],
  template: `
    <article
      #msgRow
      mrMessageRow
      [row]="row()"
      [files]="files()"
      [evicted]="evicted()"
      [connectedCount]="connectedCount()"
    ></article>
  `,
})
class MessageRowHost {
  readonly msgRow = viewChild.required<MessageRow>('msgRow');
  readonly row = signal<MessageRowView>(makeRow());
  readonly files = signal<FilesDelta['files']>({});
  readonly evicted = signal<ReadonlySet<string>>(new Set());
  readonly connectedCount = signal<number>(1);
}

describe('MessageRow perf optimizations', () => {
  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
      ],
    });
    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common', 'room']);
  });

  it('lazily mounts header reaction picker on pointerenter and focusin', async () => {
    const fixture = TestBed.createComponent(MessageRowHost);
    await fixture.whenStable();

    const article = fixture.nativeElement.querySelector('article[mrMessageRow]') as HTMLElement;
    expect(article.querySelector('mr-reaction-picker')).toBeNull();

    article.dispatchEvent(new Event('pointerenter'));
    await fixture.whenStable();
    expect(article.querySelector('mr-reaction-picker')).toBeTruthy();

    // Resetting to a different row key resets the lazy reveal until hovered/focused again.
    fixture.componentInstance.row.set(makeRow({ key: 'dev-1:m-2', id: 'm-2' }));
    await fixture.whenStable();
    expect(article.querySelector('mr-reaction-picker')).toBeNull();

    // Keyboard focus inside the row also mounts the header reaction picker.
    const replyBtn = article.querySelector('.mr-message__action-btn') as HTMLElement;
    replyBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await fixture.whenStable();
    expect(article.querySelector('mr-reaction-picker')).toBeTruthy();
  });

  it('short-circuits attachmentItems when row has no attachments', async () => {
    const fixture = TestBed.createComponent(MessageRowHost);
    await fixture.whenStable();

    const instance = fixture.componentInstance.msgRow() as unknown as {
      attachmentItems: () => readonly unknown[];
    };
    const first = instance.attachmentItems();
    expect(first).toEqual([]);

    fixture.componentInstance.files.set({
      abc: { status: 'ready', progress: 1 },
    } as FilesDelta['files']);
    fixture.componentInstance.evicted.set(new Set(['abc']));
    fixture.componentInstance.connectedCount.set(5);
    await fixture.whenStable();

    expect(instance.attachmentItems()).toBe(first);
  });

  it('does not attach touch listeners on desktop non-coarse environments', async () => {
    const addSpy = vi.spyOn(HTMLElement.prototype, 'addEventListener');
    try {
      const fixture = TestBed.createComponent(MessageRowHost);
      await fixture.whenStable();

      const touchCalls = addSpy.mock.calls.filter(([type]) => type.startsWith('touch'));
      expect(touchCalls.length).toBe(0);
    } finally {
      addSpy.mockRestore();
    }
  });

  it('attaches touch gesture listeners on coarse pointer devices', async () => {
    const origDesc = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query === '(pointer: coarse)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    const addSpy = vi.spyOn(HTMLElement.prototype, 'addEventListener');
    try {
      const fixture = TestBed.createComponent(MessageRowHost);
      await fixture.whenStable();

      const touchCalls = addSpy.mock.calls.filter(([type]) => type.startsWith('touch'));
      expect(touchCalls.length).toBe(5);
    } finally {
      addSpy.mockRestore();
      if (origDesc) {
        Object.defineProperty(window, 'matchMedia', origDesc);
      } else {
        delete (window as { matchMedia?: unknown }).matchMedia;
      }
    }
  });
});
