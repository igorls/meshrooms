import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import axe from 'axe-core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { AttentionStore } from '../../../state/room/attention-store';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { FilesStore } from '../../../state/room/files-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { SidePane } from './side-pane';

const ROOM = '11111111-1111-4111-8111-111111111112';

@Component({
  imports: [SidePane],
  template: `
    <main>
      <button id="work-opener" type="button">Work</button>
      <mr-side-pane [roomId]="roomId" />
    </main>
  `,
})
class SidePaneBrowserHost {
  readonly roomId = ROOM;
}

describe('SidePane (browser mode)', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  function makePlane(): DataPlane {
    return {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'dev-1', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Side Pane Room', newcomers: 'since' as const }),
      roomOrigin: () => 'http://localhost',
      open: () => Promise.resolve(),
      close: () => Promise.resolve(),
      leave: () => undefined,
      forget: () => Promise.resolve([]),
      setView: () => undefined,
      page: () =>
        Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
      command: () => Promise.resolve({}),
      session: () => Promise.resolve(undefined as never),
      avatars: { acquire: () => '', release: () => undefined },
      livePort: () => Promise.resolve(new MessageChannel().port1),
      setVisibility: () => undefined,
      events: () => () => undefined,
    };
  }

  it('passes axe in light and dark, on the first page and on one task, renders pt-BR, and returns focus on Escape', async () => {
    TestBed.configureTestingModule({
      imports: [SidePaneBrowserHost],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: makePlane() },
        { provide: ROOM_ID, useValue: ROOM },
        RoomStore,
        BoardStore,
        DecisionsStore,
        PresenceStore,
        FilesStore,
        AttentionStore,
        TimelineStore,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane', 'pairing']);
    TestBed.inject(Copy);

    const roomStore = TestBed.inject(RoomStore);
    roomStore.applyStatus(1, {
      title: 'Side Pane Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'dev-1',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }],
      devices: [{ id: 'dev-1', label: 'Chrome', memberId: 'm-1', publicKey: 'pk-1', admittedAt: 1000 }],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
    });

    const fixture = TestBed.createComponent(SidePaneBrowserHost);
    const sidePanel = TestBed.inject(SidePanelStore);
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    const opener = hostEl.querySelector('#work-opener') as HTMLButtonElement;
    opener.focus();
    TestBed.inject(BoardStore).apply(1, {
      tasks: [
        {
          id: 't-1',
          title: 'Fix the upload crash',
          notes: '',
          status: 'doing',
          assigneeId: 'm-1',
          createdBy: 'm-1',
          updatedBy: 'm-1',
          updatedAt: new Date().toISOString(),
          revision: 1,
        },
      ],
      ops: [],
    });

    sidePanel.openHome('work-opener');
    await fixture.whenStable();

    const aside = hostEl.querySelector('#browser-work') as HTMLElement;
    expect(aside.hidden).toBe(false);
    const serious = async () =>
      (await axe.run(hostEl)).violations.filter(v => v.impact === 'serious' || v.impact === 'critical').map(v => v.id);
    for (const theme of ['light', 'dark']) {
      document.documentElement.setAttribute('data-theme', theme);
      sidePanel.openHome();
      await fixture.whenStable();
      await Promise.allSettled(document.getAnimations().map(a => a.finished));
      expect(await serious(), `${theme} home`).toEqual([]);
      aside.querySelector<HTMLButtonElement>('[data-work-doing]')!.click();
      await fixture.whenStable();
      await Promise.allSettled(document.getAnimations().map(a => a.finished));
      expect(aside.querySelector('mr-this-work')).not.toBeNull();
      expect(await serious(), `${theme} task`).toEqual([]);
    }

    await i18n.setLang('pt-BR');
    sidePanel.openHome();
    await fixture.whenStable();
    expect(aside.textContent).toContain('Atividade');
    expect(aside.textContent).toContain('Decisões');

    // Escape closes and returns focus to opener
    aside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(aside.hidden).toBe(true);
    expect(document.activeElement).toBe(opener);
  });
});
