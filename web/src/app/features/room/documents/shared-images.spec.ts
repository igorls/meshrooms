import { Component } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { AttachmentRef } from '@domain/browser/files';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { collectSharedFilesView } from '../../../data-plane/projection';
import type { FilesDelta, SessionCall } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { FilesStore } from '../../../state/room/files-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { DialogService } from '../../../ui/dialog/dialog';
import type { ImageViewerData, ImageViewerResult } from '../../../ui/image-viewer/image-viewer';
import { RoomImages } from '../room-images';
import { IMAGE_SEARCH_MS, SharedImages } from './shared-images';

type SavedMessage = Parameters<typeof collectSharedFilesView>[0][number];
type FileView = FilesDelta['files'][string];

const ROOM = '44444444-4444-4444-8444-444444444444';
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const png = (sha: string, name: string): AttachmentRef => ({
  id: `id-${sha}`,
  name,
  type: 'image/png',
  size: 1200,
  sha256: sha,
  width: 640,
  height: 480,
});

function message(
  id: string,
  memberId: string,
  at: number,
  attachments: AttachmentRef[],
  retracted = false
): SavedMessage {
  return {
    packet: { body: { id, memberId, at, text: '', attachments } },
    targets: [],
    receipts: [],
    ...(retracted ? { retracted: true } : {}),
  } as unknown as SavedMessage;
}

const MEMBERS = [
  { id: 'm-ada', name: 'Ada', role: 'human' as const },
  { id: 'm-bia', name: 'Bia', role: 'human' as const },
];

@Component({
  imports: [SharedImages],
  template: `<section mrSharedImages></section>`,
})
class Host {}

describe('SharedImages (Work, Files: the room’s images)', () => {
  let sessionCalls: SessionCall[];
  let opened: { data: ImageViewerData; result: ImageViewerResult | undefined }[];
  let nextResult: ImageViewerResult | undefined;

  async function setup(messages: SavedMessage[], files: Record<string, FileView>, connected: string[] = []) {
    sessionCalls = [];
    opened = [];
    nextResult = undefined;
    const plane = {
      isLocal: false,
      session: (_roomId: string, call: SessionCall) => {
        sessionCalls.push(call);
        return Promise.resolve(undefined);
      },
      events: () => () => undefined,
      setVisibility: () => undefined,
    } as unknown as DataPlane;
    const dialogs = {
      open: (_component: unknown, options: { data: ImageViewerData }) => {
        const entry = { data: options.data, result: nextResult };
        opened.push(entry);
        return { close: () => undefined, afterClosed: () => Promise.resolve(entry.result) };
      },
    };

    TestBed.resetTestingModule();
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
        { provide: DialogService, useValue: dialogs },
        FilesStore,
        PresenceStore,
        RoomStore,
        RoomImages,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane']);

    const filesStore = TestBed.inject(FilesStore);
    filesStore.apply(1, { files, evicted: [], sharedFiles: collectSharedFilesView(messages, MEMBERS) });
    const presence = TestBed.inject(PresenceStore);
    presence.apply(1, { connected, activity: {} });

    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    await fixture.whenStable();
    return { fixture, filesStore, presence, el: fixture.nativeElement as HTMLElement };
  }

  const tiles = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('.mr-shared-images__tile'));

  async function settle(fixture: ComponentFixture<Host>): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists every image of the room newest first, across messages, and leaves out files that are not images', async () => {
    const messages = [
      message('m1', 'm-ada', 1_000, [png('a1', 'first.png'), { ...png('pdf', 'notes.pdf'), type: 'application/pdf' }]),
      message('m2', 'm-bia', 2_000, [png('b1', 'second.png'), png('b2', 'third.png')]),
      message('m3', 'm-ada', 3_000, [png('a1', 'first.png')]),
      message('m4', 'm-ada', 4_000, [png('c1', 'fourth.png')]),
    ];
    const files: Record<string, FileView> = {
      a1: { url: PIXEL, type: 'image/png' },
      b1: { url: PIXEL, type: 'image/png' },
      b2: { url: PIXEL, type: 'image/png' },
      c1: { url: PIXEL, type: 'image/png' },
    };
    const { el } = await setup(messages, files);

    const heading = el.querySelector('.mr-shared-images__heading')?.textContent ?? '';
    expect(heading).toContain('Images');
    expect(heading).toContain('4');
    // The same picture shared twice shows once, at its newest message.
    const names = Array.from(el.querySelectorAll('img')).map(img => img.getAttribute('alt'));
    expect(names).toEqual(['fourth.png', 'first.png', 'second.png', 'third.png']);
    expect(tiles(el)[2]?.getAttribute('aria-label')).toBe('Open second.png, shared by Bia');
    expect(el.textContent).not.toContain('notes.pdf');
  });

  it('leaves out the images of a retracted message', async () => {
    const messages = [
      message('m1', 'm-ada', 1_000, [png('kept', 'kept.png')]),
      message('m2', 'm-bia', 2_000, [png('gone', 'gone.png')], true),
    ];
    const files: Record<string, FileView> = {
      kept: { url: PIXEL, type: 'image/png' },
      gone: { url: PIXEL, type: 'image/png' },
    };
    const { el } = await setup(messages, files);

    expect(tiles(el)).toHaveLength(1);
    expect(el.querySelector('img')?.getAttribute('alt')).toBe('kept.png');
    expect(el.textContent).not.toContain('gone.png');
  });

  it('shows an empty line when the room has no images', async () => {
    const { el } = await setup([message('m1', 'm-ada', 1_000, [])], {});
    expect(el.querySelector('.mr-shared-images__grid')).toBeNull();
    expect(el.querySelector('.mr-shared-images__empty')?.textContent).toContain('Images shared in this room appear here.');
  });

  it('says an image is offline when no device that holds it is connected, and never stays on Fetching', async () => {
    vi.useFakeTimers();
    const messages = [message('m1', 'm-ada', 1_000, [png('w1', 'waiting.png')])];
    const { fixture, el, presence } = await setup(messages, { w1: { transfer: { state: 'waiting' } } });

    // Nobody connected: offline at once.
    let tile = tiles(el)[0]!;
    expect(tile.classList.contains('is-offline')).toBe(true);
    expect(tile.getAttribute('role')).toBe('img');
    expect(tile.textContent).toContain('Offline');
    expect(tile.getAttribute('aria-label')).toBe(
      'waiting.png, shared by Ada: Available when a device that has it connects'
    );
    expect(el.querySelector('button')).toBeNull();

    // Devices connect: it is looked for, then reads as offline when none of them has it.
    presence.apply(2, { connected: ['d-other'], activity: {} });
    await settle(fixture);
    tile = tiles(el)[0]!;
    expect(tile.classList.contains('is-fetching')).toBe(true);
    expect(tile.getAttribute('aria-busy')).toBe('true');

    vi.advanceTimersByTime(IMAGE_SEARCH_MS + 10);
    await settle(fixture);
    tile = tiles(el)[0]!;
    expect(tile.classList.contains('is-offline')).toBe(true);
    expect(tile.getAttribute('aria-busy')).toBeNull();
  });

  it('shows the transfer once a device that holds it sends it', async () => {
    const messages = [message('m1', 'm-ada', 1_000, [png('f1', 'coming.png')])];
    const { fixture, el, filesStore } = await setup(messages, {
      f1: { transfer: { state: 'fetching', received: 600, size: 1200 } },
    }, ['d-other']);

    const tile = tiles(el)[0]!;
    expect(tile.classList.contains('is-fetching')).toBe(true);
    expect(tile.querySelector('.mr-shared-images__bar')?.classList.contains('is-indeterminate')).toBe(false);

    filesStore.apply(2, {
      files: { f1: { url: PIXEL, type: 'image/png' } },
      evicted: [],
      sharedFiles: filesStore.sharedFiles(),
    });
    await settle(fixture);
    expect(el.querySelector('img')?.getAttribute('alt')).toBe('coming.png');
  });

  it('fetches an image past the automatic budget only when asked, one at a time', async () => {
    const messages = [message('m1', 'm-ada', 1_000, [png('d1', 'one.png'), png('d2', 'two.png')])];
    const { el } = await setup(messages, {}, ['d-other']);

    // Nothing is requested by drawing the grid.
    expect(sessionCalls).toEqual([]);
    const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>('button.mr-shared-images__tile'));
    expect(buttons).toHaveLength(2);
    expect(buttons[1]?.getAttribute('aria-label')).toBe('Load two.png, shared by Ada');
    expect(buttons[1]?.textContent).toContain('Load');

    buttons[1]!.click();
    expect(sessionCalls).toEqual([{ kind: 'requestFile', sha: 'd2' }]);
  });

  it('opens the viewer on every held image of the room, at the one pressed, and goes to its message when asked', async () => {
    const messages = [
      message('m1', 'm-ada', 1_000, [png('a1', 'from-ada.png')]),
      message('m2', 'm-bia', 2_000, [png('b1', 'from-bia.png'), png('b2', 'not-here.png')]),
      message('m3', 'm-ada', 3_000, [png('a2', 'newest.png')]),
    ];
    const files: Record<string, FileView> = {
      a1: { url: PIXEL, type: 'image/png' },
      b1: { url: PIXEL, type: 'image/png' },
      a2: { url: PIXEL, type: 'image/png' },
    };
    const { el } = await setup(messages, files);

    nextResult = { action: 'show', messageId: 'm2' };
    const chosen: ImageViewerResult[] = [];
    TestBed.inject(RoomImages).onChosen = choice => chosen.push(choice);
    const readyTiles = Array.from(el.querySelectorAll<HTMLButtonElement>('button.is-ready'));
    expect(readyTiles).toHaveLength(3);
    readyTiles[1]!.click();
    await vi.waitFor(() => { expect(opened).toHaveLength(1); });

    const { sets, start } = opened[0]!.data;
    expect(sets()).toHaveLength(1);
    expect(sets()[0]!.items.map(item => [item.name, item.author, item.messageId])).toEqual([
      ['newest.png', 'Ada', 'm3'],
      ['from-bia.png', 'Bia', 'm2'],
      ['from-ada.png', 'Ada', 'm1'],
    ]);
    expect(start).toEqual({ set: 'room', item: 'b1' });
    // The tile it grows out of is the one pressed.
    expect(readyTiles[1]!.getAttribute('data-image')).toBe('b1');
    await vi.waitFor(() => { expect(chosen).toEqual([{ action: 'show', messageId: 'm2' }]); });
  });

  it('keeps an open viewer to the images still in the room: a retracted one or one no longer held leaves its gallery', async () => {
    const messages = [
      message('m1', 'm-ada', 1_000, [png('a1', 'from-ada.png')]),
      message('m2', 'm-bia', 2_000, [png('b1', 'from-bia.png')]),
      message('m3', 'm-ada', 3_000, [png('a2', 'newest.png')]),
    ];
    const files: Record<string, FileView> = {
      a1: { url: PIXEL, type: 'image/png' },
      b1: { url: PIXEL, type: 'image/png' },
      a2: { url: PIXEL, type: 'image/png' },
    };
    const { fixture, el, filesStore } = await setup(messages, files);
    el.querySelector<HTMLButtonElement>('button.is-ready')!.click();
    await vi.waitFor(() => { expect(opened).toHaveLength(1); });
    const items = () => opened[0]!.data.sets().flatMap(set => set.items);
    const names = () => items().map(item => item.name);
    expect(names()).toEqual(['newest.png', 'from-bia.png', 'from-ada.png']);
    expect(items().map(item => item.key)).toEqual(['a2', 'b1', 'a1']);

    // Bia's message is retracted while the viewer is open.
    const retracted = [messages[0]!, message('m2', 'm-bia', 2_000, [png('b1', 'from-bia.png')], true), messages[2]!];
    filesStore.apply(2, { files, evicted: [], sharedFiles: collectSharedFilesView(retracted, MEMBERS) });
    await settle(fixture);
    expect(names()).toEqual(['newest.png', 'from-ada.png']);

    // This device stops holding Ada's older picture, and the device that has it is offline.
    filesStore.apply(3, {
      files: { ...files, a1: { transfer: { state: 'waiting' } } },
      evicted: [],
      sharedFiles: collectSharedFilesView(retracted, MEMBERS),
    });
    await settle(fixture);
    expect(names()).toEqual(['newest.png']);
    expect(tiles(el).find(tile => tile.getAttribute('aria-label')?.startsWith('from-ada.png'))?.classList.contains('is-offline')).toBe(true);
  });
});
