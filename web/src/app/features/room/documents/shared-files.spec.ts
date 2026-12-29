import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { FilesStore } from '../../../state/room/files-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { RoomImages } from '../room-images';
import { SharedFiles, type SharedMessageSource } from './shared-files';

const ROOM = '44444444-4444-4444-8444-444444444444';

const plane = {
  isLocal: false,
  label: 'Test plane',
  roomOrigin: () => 'http://localhost',
  setView: () => undefined,
  page: () => Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
  command: () => Promise.resolve({}),
  session: () => Promise.resolve(undefined as never),
  avatars: { acquire: () => '', release: () => undefined },
  setVisibility: () => undefined,
  events: () => () => undefined,
} as unknown as DataPlane;

const message = (n: number, text = ''): SharedMessageSource => ({
  id: `msg-${String(n)}`,
  memberId: 'm-1',
  authorName: 'Ada',
  at: n,
  text,
  attachments: [{ id: `file-${String(n)}`, sha256: `hash-${String(n)}`, name: `notes-${String(n)}.pdf`, type: 'application/pdf', size: 2048 }],
  retracted: false,
});

async function render(messages: readonly SharedMessageSource[]) {
  TestBed.configureTestingModule({
    imports: [SharedFiles],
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
      RoomStore,
      TimelineStore,
      FilesStore,
      RoomImages,
    ],
  });
  await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane']);
  TestBed.inject(RoomStore).applyStatus(1, {
    memberId: 'm-1',
    ownerId: 'm-1',
    members: [{ id: 'm-1', name: 'Ada', role: 'human' }],
    settings: DEFAULT_ROOM_SETTINGS,
    repositories: ['wormdb/meshrooms'],
  });
  const fixture = TestBed.createComponent(SharedFiles);
  fixture.componentRef.setInput('messagesOverride', messages);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  return { fixture, el, names: () => Array.from(el.querySelectorAll('.mr-shared-files__file strong')).map(n => n.textContent) };
}

describe('SharedFiles: what was shared in the chat, under the room documents', () => {
  it('lists files newest first with the message they came with, the room images, and its repositories', async () => {
    const { fixture, el, names } = await render([
      message(1, 'Check https://github.com/angular/angular for updates'),
      message(2),
    ]);
    const shown: string[] = [];
    fixture.componentInstance.showMessage.subscribe(id => shown.push(id));
    expect(names()).toEqual(['notes-2.pdf', 'notes-1.pdf']);
    el.querySelector<HTMLButtonElement>('.mr-shared-files__file button')!.click();
    expect(shown).toEqual(['msg-2']);
    expect(el.querySelector('.mr-shared-images__heading')?.textContent).toContain('Images');
    expect(el.querySelector('.mr-shared-images__empty')).toBeTruthy();
    expect(el.textContent).toContain('wormdb/meshrooms');
    expect(el.textContent).toContain('Pin angular/angular');
  });

  it('shows five files and the rest on request, and only what matches while Files is searched', async () => {
    const { fixture, el, names } = await render(Array.from({ length: 8 }, (_, i) => message(i + 1)));
    expect(names().length).toBe(5);
    const more = el.querySelector<HTMLButtonElement>('.mr-shared-files__more')!;
    expect(more.textContent?.trim()).toBe('Show 3 more');
    more.click();
    await fixture.whenStable();
    expect(names().length).toBe(8);

    fixture.componentRef.setInput('query', 'NOTES-7');
    await fixture.whenStable();
    expect(names()).toEqual(['notes-7.pdf']);
    expect(el.textContent).not.toContain('wormdb/meshrooms');
  });
});
