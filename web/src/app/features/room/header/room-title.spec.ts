import { DeferBlockBehavior, DeferBlockState, TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { vi } from 'vitest';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { LoadFailure } from '../../../boot/load-failure';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { RoomTitle } from './room-title';

const plane: DataPlane = {
  isLocal: false,
  label: 'Meshrooms',
  start: async () => ({ deviceId: 'd-self', recent: [], name: 'Ada' }),
  health: async () => ({}),
  roomInfo: async () => ({ title: 'Core Room', historyForNewcomers: false }),
  roomOrigin: () => 'http://localhost',
  open: async () => undefined,
  close: async () => undefined,
  leave: () => undefined,
  forget: async () => [],
  setView: () => undefined,
  page: async () => ({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
  command: async () => ({}),
  session: async () => undefined as never,
  avatars: { acquire: () => '', release: () => undefined },
  livePort: async () => new MessageChannel().port1,
  setVisibility: () => undefined,
  events: () => () => undefined,
};

/** The room's name with its options panel held back, as while the panel's code is on its way. */
async function render(): Promise<{ fixture: ComponentFixture<RoomTitle>; el: HTMLElement }> {
  TestBed.configureTestingModule({
    imports: [RoomTitle],
    providers: [
      provideTranslation({
        defaultLang: 'en',
        supportedLangs: ['en', 'pt-BR'],
        coreNamespaces: [...BOOT_NAMESPACES],
        loader: loadCatalog,
        detectLanguage: false,
      }),
      { provide: DATA_PLANE, useValue: plane },
    ],
    deferBlockBehavior: DeferBlockBehavior.Manual,
  });
  await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room']);
  const fixture = TestBed.createComponent(RoomTitle);
  fixture.componentRef.setInput('roomId', '11111111-1111-4111-8111-111111111111');
  fixture.componentRef.setInput('title', 'Core Room');
  await fixture.whenStable();
  return { fixture, el: fixture.nativeElement as HTMLElement };
}

const options = () => document.querySelector('[role="dialog"].mr-room-title__panel');

describe('RoomTitle: the options panel while its code arrives', () => {
  afterEach(() => {
    document.querySelectorAll('.cdk-overlay-container').forEach(container => container.replaceChildren());
  });

  it('opens the panel once when the name is pressed twice before its code arrives', async () => {
    const { fixture, el } = await render();
    const name = el.querySelector<HTMLButtonElement>('.mr-room-title__btn')!;
    name.click();
    await fixture.whenStable();
    name.click();
    await fixture.whenStable();
    expect(name.getAttribute('aria-expanded')).toBe('true');

    const [block] = await fixture.getDeferBlocks();
    await block.render(DeferBlockState.Complete);
    await fixture.whenStable();
    await vi.waitFor(() => {
      expect(options()).toBeTruthy();
    });
    expect(name.getAttribute('aria-expanded')).toBe('true');
  });

  it('opens nothing when Escape takes the press back before the panel arrives', async () => {
    const { fixture, el } = await render();
    const name = el.querySelector<HTMLButtonElement>('.mr-room-title__btn')!;
    name.click();
    await fixture.whenStable();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    expect(name.getAttribute('aria-expanded')).toBe('false');

    const [block] = await fixture.getDeferBlocks();
    await block.render(DeferBlockState.Complete);
    await fixture.whenStable();
    expect(options()).toBeNull();
    expect(name.getAttribute('aria-expanded')).toBe('false');
  });

  it('tells the page when the panel cannot be fetched, and no longer shows the name open', async () => {
    const { fixture, el } = await render();
    const failure = TestBed.inject(LoadFailure);
    const name = el.querySelector<HTMLButtonElement>('.mr-room-title__btn')!;
    name.click();
    await fixture.whenStable();

    const [block] = await fixture.getDeferBlocks();
    await block.render(DeferBlockState.Error);
    await fixture.whenStable();
    expect(failure.kind()).toBe('chunk');
    expect(name.getAttribute('aria-expanded')).toBe('false');
    expect(options()).toBeNull();
  });
});
