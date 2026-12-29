import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { BrowserMember } from '@domain/browser/protocol';
import type { AttachmentRef } from '@domain/browser/files';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { collectImageMessagesView } from '../../data-plane/projection';
import type { FilesDelta } from '../../data-plane/protocol.model';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { FilesStore } from '../../state/room/files-store';
import { ROOM_ID } from '../../state/room/room-context';
import { RoomStore } from '../../state/room/room-store';
import { DialogService } from '../../ui/dialog/dialog';
import type { ImageViewerData, ImageViewerResult } from '../../ui/image-viewer/image-viewer';
import { RoomImages } from './room-images';

type SavedMessage = Parameters<typeof collectImageMessagesView>[0][number];

const png = (id: string, sha: string, name = `${id}.png`): AttachmentRef => ({ id, name, type: 'image/png', size: 1200, sha256: sha, width: 640, height: 480 });

const message = (id: string, memberId: string, at: number, attachments: AttachmentRef[], retracted = false): SavedMessage =>
  ({
    packet: { body: { id, memberId, at, text: '', attachments } },
    targets: [],
    receipts: [],
    ...(retracted ? { retracted: true } : {}),
  }) as unknown as SavedMessage;

const MEMBERS = new Map([
  ['me', { id: 'me', name: 'Ada', role: 'human' }],
  ['bia', { id: 'bia', name: 'Bia', role: 'human' }],
]) as unknown as ReadonlyMap<string, BrowserMember>;

const held = { url: 'blob:held', type: 'image/png' };

describe('the messages with images', () => {
  it('come oldest first with all their images, and a picture sent again is under each message', () => {
    const list = collectImageMessagesView(
      [
        message('m1', 'me', 1, [png('a', 'same'), { ...png('pdf', 'pdf'), type: 'application/pdf' }]),
        message('m2', 'bia', 2, [{ ...png('doc', 'doc'), type: 'application/pdf' }]),
        message('m3', 'gone', 3, [png('b', 'same'), png('c', 'other')]),
        message('m4', 'bia', 4, [png('d', 'taken-back')], true),
      ],
      MEMBERS
    );
    expect(list.map(m => [m.messageId, m.authorName, m.images.map(ref => ref.id)])).toEqual([
      ['m1', 'Ada', ['a']],
      ['m3', null, ['b', 'c']],
    ]);
  });
});

describe('RoomImages', () => {
  let opened: ImageViewerData[];
  let result: ImageViewerResult | undefined;
  let images: RoomImages;
  let files: FilesStore;
  let rev = 0;

  const apply = (messages: SavedMessage[], shas: string[]): void => {
    files.apply(++rev, {
      files: Object.fromEntries(shas.map(sha => [sha, held])),
      evicted: [],
      sharedFiles: [],
      imageMessages: collectImageMessagesView(messages, MEMBERS),
    } satisfies FilesDelta);
  };

  const sets = () => opened[0].sets().map(set => [set.key, set.items.map(item => item.key)]);

  beforeEach(async () => {
    opened = [];
    result = undefined;
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        {
          provide: DATA_PLANE,
          useValue: { isLocal: false, session: () => Promise.resolve(undefined), events: () => () => undefined, setVisibility: () => undefined } as unknown as DataPlane,
        },
        { provide: ROOM_ID, useValue: '44444444-4444-4444-8444-444444444444' },
        {
          provide: DialogService,
          useValue: {
            open: (_: unknown, options: { data: ImageViewerData }) => {
              opened.push(options.data);
              return { close: () => undefined, afterClosed: () => Promise.resolve(result) };
            },
          },
        },
        FilesStore,
        RoomStore,
        RoomImages,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room']);
    TestBed.inject(RoomStore).applyStatus(1, { memberId: 'me' });
    images = TestBed.inject(RoomImages);
    files = TestBed.inject(FilesStore);
  });

  it("opens a message's image among that message's own, with the other messages before and after it", async () => {
    const messages = [
      message('m1', 'bia', 1, [png('a', 'a')]),
      message('m2', 'me', 2, [png('b', 'b'), png('c', 'c')]),
      message('m3', 'gone', 3, [png('d', 'd')]),
    ];
    // One picture has not reached this device.
    apply(messages, ['a', 'b', 'c']);
    images.openMessage({ id: 'm2', at: 2, author: 'You' }, 'c', []);
    await vi.waitFor(() => { expect(opened).toHaveLength(1); });
    expect(opened[0].start).toEqual({ set: 'm2', item: 'c' });
    expect(sets()).toEqual([['m1', ['a']], ['m2', ['b', 'c']]]);
    expect(opened[0].sets().map(set => set.items[0].author)).toEqual(['Bia', 'You']);
    expect(opened[0].canReply?.()).toBe(true);

    // It arrives, and the first message is taken back, with the viewer open.
    apply([message('m1', 'bia', 1, [png('a', 'a')], true), ...messages.slice(1)], ['a', 'b', 'c', 'd']);
    expect(sets()).toEqual([['m2', ['b', 'c']], ['m3', ['d']]]);
    expect(opened[0].sets()[1].items[0].author).toBe('Former member');
  });

  it('opens the images a row shows when the room does not list its message', async () => {
    images.openMessage({ id: 'draft', at: 5, author: 'Bia' }, 'x', [
      { ref: png('x', 'x'), status: 'ready', displayKind: 'image', url: 'blob:x' },
      { ref: png('y', 'y'), status: 'waiting', displayKind: 'image' },
    ]);
    await vi.waitFor(() => { expect(opened).toHaveLength(1); });
    expect(sets()).toEqual([['draft', ['x']]]);
    expect(opened[0].sets()[0].items[0]).toMatchObject({ author: 'Bia', messageId: 'draft', url: 'blob:x' });
  });

  it('opens one viewer for two quick presses, and passes on what was chosen in it', async () => {
    apply([message('m1', 'bia', 1, [png('a', 'a')])], ['a']);
    result = { action: 'reply', messageId: 'm1' };
    const chosen: ImageViewerResult[] = [];
    images.onChosen = choice => chosen.push(choice);
    images.openMessage({ id: 'm1', at: 1, author: 'Bia' }, 'a', []);
    images.openMessage({ id: 'm1', at: 1, author: 'Bia' }, 'a', []);
    await vi.waitFor(() => { expect(chosen).toEqual([{ action: 'reply', messageId: 'm1' }]); });
    expect(opened).toHaveLength(1);
  });
});
