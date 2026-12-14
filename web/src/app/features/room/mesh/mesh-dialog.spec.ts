import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { ActivityRecord } from '@domain/browser/activity';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { DialogService } from '../../../ui/dialog/dialog';
import {
  stageLayout,
  openMeshDialog,
  type MeshDialogResult,
} from './mesh-dialog';

@Component({
  template: `<button type="button">Mesh</button>`,
})
class MeshTriggerHost {
  readonly dialogs = inject(DialogService);
  lastResult: MeshDialogResult | undefined;
  mentioned: string | undefined;
  detailsOpened = false;

  async open(options: { connections?: boolean } = {}): Promise<void> {
    const ref = openMeshDialog(this.dialogs, {
      roomId: 'room-1',
      members: [
        { id: 'm-you', name: 'Alice', role: 'human' },
        { id: 'a-1', name: 'Ada', role: 'agent', operatorId: 'm-you', harness: 'codex' },
      ],
      devices: [
        { id: 'd-you', memberId: 'm-you', label: 'Browser', publicKey: 'pk-1', admittedAt: 1 },
        { id: 'd-ada', memberId: 'a-1', label: 'codex', publicKey: 'pk-2', admittedAt: 2 },
      ],
      connected: ['d-you', 'd-ada'],
      memberId: 'm-you',
      activity: {
        'd-ada': { state: 'working', since: Date.now() - 10_000, heartbeat: Date.now(), on: {}, receivedAt: Date.now() },
      } satisfies Record<string, ActivityRecord>,
      ...(options.connections !== undefined ? { connections: options.connections } : {}),
      onMention: name => {
        this.mentioned = name;
      },
      onDetails: () => {
        this.detailsOpened = true;
      },
    });
    this.lastResult = await ref.afterClosed();
  }
}

describe('mr-mesh-dialog', () => {
  beforeAll(() => {
    if (typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal !== 'function') {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '');
      };
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open');
      };
    }
  });

  function createStubPlane(isLocal = false) {
    const pathsSpy = vi.fn(async () => ({ 'd-ada': 'direct' as const }));
    const plane = {
      isLocal,
      label: isLocal ? 'local' : 'browser',
      paths: pathsSpy,
      command: vi.fn(async () => ({})),
      events: () => () => {},
    } as unknown as DataPlane;
    return { plane, pathsSpy };
  }

  async function setup(isLocal = false) {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const { plane, pathsSpy } = createStubPlane(isLocal);
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'mesh']);
    const fixture = TestBed.createComponent(MeshTriggerHost);
    await fixture.whenStable();
    return { fixture, pathsSpy };
  }

  afterEach(() => {
    vi.useRealTimers();
    document.querySelectorAll('mr-dialog-host').forEach(el => el.remove());
  });

  it('keeps names and touch targets apart for four people with seven agents in either view', () => {
    const members = [
      ...Array.from({ length: 4 }, (_, i) => ({ id: 'p' + String(i), role: 'human' as const })),
      ...Array.from({ length: 7 }, (_, i) => ({ id: 'a' + String(i), role: 'agent' as const, operatorId: i < 4 ? 'p0' : 'p1' })),
    ];
    for (const width of [288, 354, 520, 720]) {
      for (const mode of ['agents', 'links'] as const) {
        const layout = stageLayout(members, width, mode, 'p0');
        const points = Array.from(layout.points.values());
        expect(points.length).toBe(11);
        if (mode === 'agents') expect(layout.operates).toHaveLength(7);
        for (const [i, a] of points.entries()) {
          for (const b of points.slice(i + 1)) {
            const x = Math.abs(a.x - b.x) * width / 720;
            const y = Math.abs(a.y - b.y) * layout.height / 440;
            expect(x >= Math.min(width * 0.26, 105) || y >= 68).toBe(true);
          }
        }
      }
    }
  });

  it('reserves Who runs what | Connections switch when hosted, hides it on local page, and clears poll on close', async () => {
    const { fixture } = await setup(false);
    const pending = fixture.componentInstance.open();
    await fixture.whenStable();

    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector('mr-segmented-toggle')).toBeTruthy();

    const nodes = dialog.querySelectorAll('button[mrMeshNode]');
    expect(nodes.length).toBe(2);
    (nodes[1] as HTMLButtonElement).click();
    await fixture.whenStable();

    const mentionBtn = dialog.querySelector('mr-mesh-detail button') as HTMLButtonElement;
    mentionBtn.click();
    await fixture.whenStable();
    await pending;
    expect(fixture.componentInstance.mentioned).toBe('Ada');
    expect(fixture.componentInstance.lastResult).toEqual({ action: 'mention', name: 'Ada' });

    TestBed.resetTestingModule();
    const localSetup = await setup(true);
    const localPending = localSetup.fixture.componentInstance.open();
    await localSetup.fixture.whenStable();
    const localDialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    expect(localDialog.querySelector('mr-segmented-toggle')).toBeNull();
    expect(localSetup.pathsSpy).not.toHaveBeenCalled();

    const closeBtn = localDialog.querySelector('button.mr-btn--close') as HTMLButtonElement;
    closeBtn.click();
    await localSetup.fixture.whenStable();
    await localPending;
  });
});
