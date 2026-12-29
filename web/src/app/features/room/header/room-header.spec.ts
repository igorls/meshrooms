import { DeferBlockBehavior, DeferBlockState, TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { vi } from 'vitest';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import type { MemberView } from '../../../ui/avatar/avatar';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { RoomHeader } from './room-header';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';

const plane: DataPlane = {
  isLocal: false,
  label: 'Meshrooms',
  start: async () => ({ deviceId: 'd-self', recent: [], name: 'Ada' }),
  health: async () => ({}),
  roomInfo: async () => ({ title: 'Core Room' }),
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

/** The header with its deferred parts held back, as while their code is on its way. */
async function render(): Promise<{ fixture: ComponentFixture<RoomHeader>; el: HTMLElement }> {
  TestBed.configureTestingModule({
    imports: [RoomHeader],
    providers: [
      provideTranslation({
        defaultLang: 'en',
        supportedLangs: ['en', 'pt-BR'],
        coreNamespaces: [...BOOT_NAMESPACES],
        loader: loadCatalog,
        detectLanguage: false,
      }),
      provideRouter([]),
      { provide: DATA_PLANE, useValue: plane },
    ],
    deferBlockBehavior: DeferBlockBehavior.Manual,
  });
  await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room']);
  const fixture = TestBed.createComponent(RoomHeader);
  fixture.componentRef.setInput('roomId', ROOM_ID);
  fixture.componentRef.setInput('title', 'Core Room');
  await fixture.whenStable();
  return { fixture, el: fixture.nativeElement as HTMLElement };
}

/** The menu's code arrives. */
async function arrive(fixture: ComponentFixture<RoomHeader>): Promise<void> {
  for (const block of await fixture.getDeferBlocks()) await block.render(DeferBlockState.Complete);
  await fixture.whenStable();
}

const placeholder = (el: HTMLElement) =>
  el.querySelector<HTMLButtonElement>('.mr-room-header__actions > button[aria-haspopup="menu"]');
const trigger = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('.mr-room-actions-menu__trigger');
const menuPanel = () => document.querySelector('.mr-room-actions-menu__panel');

describe('RoomHeader: the actions menu while its code arrives', () => {
  afterEach(() => {
    document.querySelectorAll('.cdk-overlay-container').forEach(container => container.replaceChildren());
  });

  it('shows the menu button as a real button, named and in the tab order, and opens nothing unasked', async () => {
    const { fixture, el } = await render();
    const slot = placeholder(el);
    expect(slot).toBeTruthy();
    expect(trigger(el)).toBeNull();
    expect(slot!.getAttribute('aria-label')).toBe('Room actions');
    expect(slot!.getAttribute('aria-expanded')).toBe('false');
    expect(slot!.hasAttribute('aria-hidden')).toBe(false);
    expect(slot!.tabIndex).toBe(0);

    await arrive(fixture);
    expect(placeholder(el)).toBeNull();
    expect(trigger(el)).toBeTruthy();
    expect(trigger(el)!.getAttribute('aria-expanded')).toBe('false');
    expect(menuPanel()).toBeNull();
  });

  it('opens the menu once its code arrives when the button was pressed before, even pressed twice', async () => {
    const { fixture, el } = await render();
    placeholder(el)!.click();
    placeholder(el)!.click();
    await fixture.whenStable();
    expect(menuPanel()).toBeNull();

    await arrive(fixture);
    await vi.waitFor(() => {
      expect(menuPanel()).toBeTruthy();
    });
    expect(trigger(el)!.getAttribute('aria-expanded')).toBe('true');
  });

  it('opens nothing when the press is taken back before the menu arrives: Escape, or the focus moving on', async () => {
    const { fixture, el } = await render();
    placeholder(el)!.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await arrive(fixture);
    expect(trigger(el)).toBeTruthy();
    expect(menuPanel()).toBeNull();
    expect(trigger(el)!.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens nothing when the focus moves to another control before the menu arrives', async () => {
    const { fixture, el } = await render();
    placeholder(el)!.click();
    el.querySelector<HTMLButtonElement>('.mr-room-header__invite')!.focus();
    await arrive(fixture);
    expect(menuPanel()).toBeNull();
    expect(trigger(el)!.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps the focus on the menu button across the swap', async () => {
    const { fixture, el } = await render();
    placeholder(el)!.focus();
    expect(document.activeElement).toBe(placeholder(el));

    await arrive(fixture);
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(trigger(el));
    });
    expect(menuPanel()).toBeNull();
  });

  it('leaves the focus where the person took it before the menu arrived', async () => {
    const { fixture, el } = await render();
    placeholder(el)!.focus();
    const invite = el.querySelector<HTMLButtonElement>('.mr-room-header__invite')!;
    invite.focus();
    await Promise.resolve();

    await arrive(fixture);
    await fixture.whenStable();
    expect(document.activeElement).toBe(invite);
  });
});

describe('RoomHeader: what is in the bar', () => {
  beforeEach(() => {
    TestBed.inject(SidePanelStore).resetInMemory();
    TestBed.resetTestingModule();
  });

  it('opens Room settings from the name and the members from the button that says so', async () => {
    const { fixture, el } = await render();
    const faces: MemberView[] = [
      { id: 'a-1', name: 'Scout', initials: 'S', role: 'agent' } as unknown as MemberView,
      { id: 'm-1', name: 'Ada', initials: 'A', role: 'human' } as unknown as MemberView,
    ];
    fixture.componentRef.setInput('faces', faces);
    fixture.componentRef.setInput('peopleCount', 5);
    fixture.componentRef.setInput('agentsCount', 2);
    await fixture.whenStable();
    const asked: string[] = [];
    fixture.componentInstance.settingsRequested.subscribe(page => asked.push(page));

    const name = el.querySelector<HTMLButtonElement>('button[data-room-settings]')!;
    expect(name.getAttribute('aria-haspopup')).toBe('dialog');
    expect(name.textContent).toContain('Core Room');
    const members = el.querySelector<HTMLButtonElement>('button[data-room-members]')!;
    expect(members.textContent).toContain('Members');
    expect(members.textContent).toContain('7');
    expect(members.querySelectorAll('mr-avatar').length).toBe(2);
    name.click();
    members.click();
    expect(asked).toEqual(['general', 'members']);
  });

  it('opens and closes the Work panel, and counts what waits for this person only while it is closed', async () => {
    const { fixture, el } = await render();
    fixture.componentRef.setInput('needsYou', 3);
    await fixture.whenStable();
    const panel = TestBed.inject(SidePanelStore);
    const work = el.querySelector<HTMLButtonElement>('button[data-room-work]')!;
    expect(work.getAttribute('aria-expanded')).toBe('false');
    expect(work.textContent).toContain('3');
    work.click();
    await fixture.whenStable();
    expect(panel.kind()).toBe('home');
    expect(work.getAttribute('aria-expanded')).toBe('true');
    expect(work.textContent).not.toContain('3');
    // Any part of the panel is Work: the button closes it from there too.
    panel.openTasks();
    await fixture.whenStable();
    work.click();
    await fixture.whenStable();
    expect(panel.isOpen()).toBe(false);
  });
});
