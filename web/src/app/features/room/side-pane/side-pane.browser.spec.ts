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
      <button id="details-opener" type="button" (click)="open()">Details</button>
      <mr-side-pane [coveringOverride]="true" [needsYouOverride]="2" />
    </main>
  `,
})
class SidePaneBrowserHost {
  open(): void {
    // Triggered in spec.
  }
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
      roomInfo: () => Promise.resolve({ title: 'Side Pane Room', historyForNewcomers: true }),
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

  it('passes axe in light and dark modes, switches via ArrowRight with 440ms glider, renders pt-BR, and returns focus on Escape', async () => {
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
    const opener = hostEl.querySelector('#details-opener') as HTMLButtonElement;
    opener.focus();

    sidePanel.openWork(undefined, 'details-opener');
    fixture.detectChanges();
    await fixture.whenStable();

    const aside = hostEl.querySelector('#browser-room-details') as HTMLElement;
    expect(aside.hidden).toBe(false);
    expect(aside.textContent).toContain('Conversation (2 waiting)');

    const glider = aside.querySelector('.mr-glider') as HTMLElement;
    const gliderStyle = getComputedStyle(glider);
    expect(gliderStyle.transitionDuration).toContain('0.44s');

    // Light axe clean
    const lightAxe = await axe.run(hostEl);
    expect(lightAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    // Keyboard ArrowRight switches pane tab to Room details
    const workTab = aside.querySelector('mr-pane-switch button[role="tab"]') as HTMLButtonElement;
    workTab.focus();
    workTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();

    expect(sidePanel.kind()).toBe('details');
    expect(aside.textContent).not.toContain('+ Invite');
    expect((aside.querySelector('#pane-panel-work') as HTMLElement).hidden).toBe(true);

    // Dark mode + axe clean
    document.documentElement.setAttribute('data-theme', 'dark');
    await Promise.all(document.getAnimations().map(a => a.finished));
    fixture.detectChanges();
    await fixture.whenStable();

    const darkAxe = await axe.run(hostEl);
    expect(darkAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    // pt-BR switch
    await i18n.setLang('pt-BR');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(aside.textContent).toContain('Este trabalho');
    expect(aside.textContent).toContain('Detalhes da sala');

    // Escape closes and returns focus to opener
    aside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(aside.hidden).toBe(true);
    expect(document.activeElement).toBe(opener);
  });
});
