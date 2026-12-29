import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { FakeRoomVfs } from '../../../data-plane/fake-room-vfs';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { delay } from '../../../platform/timers';
import { RoomStore } from '../../../state/room/room-store';
import { DocumentsPanel } from './documents-panel';

const ROOM = '11111111-1111-4111-8111-111111111111';
const ALICE = 'm-alice';
const MALLORY = 'm-mallory';

describe('Documents HTML artifact wiring', () => {
  let fixture: ComponentFixture<DocumentsPanel>;
  let el: HTMLElement;

  async function settle(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      await fixture.whenStable();
      await new Promise(resolve => queueMicrotask(() => resolve(undefined)));
    }
  }

  it('wires sandboxed HtmlArtifactFrame into View mode for .html docs with Run gate, Preview/Source toggle, and fail-closed draft/remote updates', async () => {
    const vfs = new FakeRoomVfs({ memberId: ALICE, deviceId: 'd-alice' });
    await vfs.write(ROOM, 'dashboards/sales/metrics.json', '{"mrr":1200}');
    await vfs.write(ROOM, 'dashboards/sales/report.html', '<h1>Sales</h1><script>window.__ran=1;</script>');

    const fakeRoomStore = {
      memberId: signal<string | null>(ALICE),
      ownerId: signal<string | null>(ALICE),
      trust: signal({ unconfirmed: [] as string[] }),
      repositories: signal<string[]>([]),
      busy: signal(false),
      members: signal([
        { id: ALICE, name: 'Alice', role: 'human' as const },
        { id: MALLORY, name: 'Mallory', role: 'human' as const },
      ]),
    };

    TestBed.configureTestingModule({
      providers: [
        {
          provide: DATA_PLANE,
          useValue: { isLocal: false, label: 'browser', events: () => () => undefined, setVisibility: () => undefined } as unknown as DataPlane,
        },
        { provide: RoomStore, useValue: fakeRoomStore },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room', 'pane']);

    fixture = TestBed.createComponent(DocumentsPanel);
    fixture.componentRef.setInput('roomId', ROOM);
    fixture.componentRef.setInput('vfsOverride', vfs);
    el = fixture.nativeElement as HTMLElement;
    await settle();

    const q = (selector: string) => el.querySelector<HTMLElement>(selector);
    const all = (selector: string) => [...el.querySelectorAll<HTMLElement>(selector)];

    const row = all('[data-documents-row]').find(r => r.getAttribute('title') === 'dashboards/sales/report.html');
    expect(row).toBeTruthy();
    row!.click();
    await settle();
    await delay(20);
    await settle();

    // Opens in Preview (one switch: Preview · Source · Edit) with Run-on-click gate (NO iframe mounted until Run is clicked).
    const modeLabels = all('[data-documents-modes] button').map(b => b.textContent.trim());
    expect(modeLabels).toEqual(['Preview', 'Source', 'Edit']);
    expect(q('[data-viewer-html-mode]')).toBeNull();
    // The sheet's widen is the only expand: the frame offers none of its own, and no strip before Run.
    expect(q('[data-documents-widen]')).toBeTruthy();
    expect(q('[data-artifact-expand]')).toBeNull();
    expect(q('[data-artifact-badge]')).toBeNull();
    expect(q('[data-artifact-gate]')).toBeTruthy();
    expect(q('[data-artifact-iframe]')).toBeNull();
    expect(q('[data-artifact-scope]')?.textContent).toContain('dashboards/sales/');
    expect(q('[data-artifact-author-self]')?.textContent).toContain('Alice');
    expect(q('[data-artifact-self-badge]')?.textContent).toContain('You');
    expect(q('[data-artifact-updated-at]')?.textContent).toContain('Last updated');

    // Switching to Source lets the user inspect HTML without clicking Run.
    const sourceBtn = all('[data-documents-modes] button').find(b => b.textContent.trim() === 'Source');
    expect(sourceBtn).toBeTruthy();
    sourceBtn!.click();
    await settle();
    expect(q('[data-viewer-code]')?.textContent).toContain('<h1>Sales</h1>');
    expect(q('[data-artifact-gate]')).toBeNull();
    expect(q('[data-artifact-iframe]')).toBeNull();

    // Switch back to Preview and click Run -> mounts strict sandbox="allow-scripts" iframe via /artifact-frame.
    const previewBtn = all('[data-documents-modes] button').find(b => b.textContent.trim() === 'Preview');
    previewBtn!.click();
    await settle();
    await delay(20);
    await settle();
    q('[data-artifact-run]')!.click();
    await settle();
    const iframe = q('[data-artifact-iframe]') as HTMLIFrameElement | null;
    expect(iframe).toBeTruthy();
    expect(iframe!.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe!.getAttribute('src')).toBe('/artifact-frame');
    // Running, the strip carries the sandbox badge and Refresh/Stop, still without an expand of its own.
    expect(q('[data-artifact-badge]')).toBeTruthy();
    expect(q('[data-artifact-stop]')).toBeTruthy();
    expect(q('[data-artifact-expand]')).toBeNull();

    // S1a: View (running) -> Edit -> edit -> Save -> View preserves approval via signed op-DAG self-verification!
    const editModeBtn = all('[data-documents-modes] button').find(b => b.textContent.trim() === 'Edit');
    expect(editModeBtn).toBeTruthy();
    editModeBtn!.click();
    await settle();
    const textarea = q('textarea') as HTMLTextAreaElement | null;
    expect(textarea).toBeTruthy();
    textarea!.value = '<h1>Sales v2</h1><script>window.__ran=2;</script>';
    textarea!.dispatchEvent(new Event('input'));
    await settle();
    q('[data-documents-save]')!.click();
    await settle();
    await delay(20);
    await settle();
    const viewModeBtn = all('[data-documents-modes] button').find(b => b.textContent.trim() === 'Preview');
    viewModeBtn!.click();
    await settle();
    await delay(30);
    await settle();
    expect(q('[data-artifact-gate]')).toBeNull();
    expect(q('[data-artifact-updated-notice]')).toBeNull();
    expect(q('[data-artifact-iframe]')).toBeTruthy();

    // Remote member updates the .html file -> immediately stops iframe and re-shows Run gate with non-self chip + #id.
    vfs.remoteWrite(ROOM, 'dashboards/sales/report.html', '<h1>Tampered</h1><script>evil()</script>', {
      memberId: MALLORY,
      deviceId: 'd-mallory',
    });
    await settle();
    await delay(20);
    await settle();
    expect(q('[data-artifact-iframe]')).toBeNull();
    expect(q('[data-artifact-gate]')).toBeTruthy();
    expect(q('[data-artifact-updated-notice]')).toBeTruthy();
    expect(q('[data-artifact-author-other]')?.textContent).toContain('Mallory');
    expect(q('[data-artifact-author-id]')?.textContent).toContain('#mmal');
  });

  it('flags lookalike / pronoun-spoofing peers on the Run gate and promotes an approved draft on Save without blaming another member (B2 + S1b)', async () => {
    const SPOOFER = 'm-spoof99';
    const vfs = new FakeRoomVfs({ memberId: ALICE, deviceId: 'd-alice' });
    await vfs.write(ROOM, 'dashboards/sales/report.html', '<h1>Init</h1>');
    vfs.remoteWrite(ROOM, 'dashboards/sales/report.html', '<h1>Spoofed</h1>', {
      memberId: SPOOFER,
      deviceId: 'd-spoofer',
    });

    const fakeRoomStore = {
      memberId: signal<string | null>(ALICE),
      ownerId: signal<string | null>(ALICE),
      trust: signal({ unconfirmed: [] as string[] }),
      repositories: signal<string[]>([]),
      busy: signal(false),
      members: signal([
        { id: ALICE, name: 'Alice', role: 'human' as const },
        { id: SPOOFER, name: 'you', role: 'human' as const },
      ]),
    };

    TestBed.configureTestingModule({
      providers: [
        {
          provide: DATA_PLANE,
          useValue: { isLocal: false, label: 'browser', events: () => () => undefined, setVisibility: () => undefined } as unknown as DataPlane,
        },
        { provide: RoomStore, useValue: fakeRoomStore },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room', 'pane']);

    fixture = TestBed.createComponent(DocumentsPanel);
    fixture.componentRef.setInput('roomId', ROOM);
    fixture.componentRef.setInput('vfsOverride', vfs);
    el = fixture.nativeElement as HTMLElement;
    await settle();

    const q = (selector: string) => el.querySelector<HTMLElement>(selector);
    const all = (selector: string) => [...el.querySelectorAll<HTMLElement>(selector)];

    all('[data-documents-row]').find(r => r.getAttribute('title') === 'dashboards/sales/report.html')!.click();
    await settle();
    await delay(20);
    await settle();

    // B2: Spoofer named "you" MUST NOT get self badge, MUST be flagged lookalike + show #shortId.
    expect(q('[data-artifact-author-other]')?.textContent).toContain('you');
    expect(q('[data-artifact-author-confusable]')).toBeTruthy();
    expect(q('[data-artifact-author-id]')?.textContent).toContain('#mspo');
    expect(q('[data-artifact-author-self]')?.textContent).toContain('Alice');
    expect(q('[data-artifact-self-badge]')?.textContent).toContain('You');

    // S1b: Edit without saving -> View -> click Run on unsaved draft -> Save -> stays running without updated-by-other notice!
    all('[data-documents-modes] button').find(b => b.textContent.trim() === 'Edit')!.click();
    await settle();
    const textarea = q('textarea') as HTMLTextAreaElement;
    textarea.value = '<h1>My draft</h1>';
    textarea.dispatchEvent(new Event('input'));
    await settle();
    all('[data-documents-modes] button').find(b => b.textContent.trim() === 'Preview')!.click();
    await settle();
    q('[data-artifact-run]')!.click();
    await settle();
    expect(q('[data-artifact-iframe]')).toBeTruthy();

    q('[data-documents-save]')!.click();
    await settle();
    await delay(20);
    await settle();
    expect(q('[data-artifact-iframe]')).toBeTruthy();
    expect(q('[data-artifact-updated-notice]')).toBeNull();
  });

  it('renders departed authors as neutral former-member chips without a false lookalike warning pill while still flagging active spoofers', async () => {
    const DEPARTED_HUMAN = 'm-left1234';
    const DEPARTED_AGENT = 'm-bot9999';
    const ARMENIAN_SPOOF = 'm-arm7777';
    const FORMER_SPOOF = 'm-frm8888';
    const vfs = new FakeRoomVfs({ memberId: ALICE, deviceId: 'd-alice' });
    await vfs.write(ROOM, 'dashboards/sales/report.html', '<h1>Init</h1>');
    vfs.remoteWrite(ROOM, 'dashboards/sales/report.html', '<h1>By departed human</h1>', {
      memberId: DEPARTED_HUMAN,
      deviceId: 'd-left',
    });
    vfs.remoteWrite(ROOM, 'dashboards/sales/report.html', '<h1>By departed agent</h1>', {
      memberId: DEPARTED_AGENT,
      deviceId: 'd-bot',
    });
    vfs.remoteWrite(ROOM, 'dashboards/sales/report.html', '<h1>By spoofer</h1>', {
      memberId: ARMENIAN_SPOOF,
      deviceId: 'd-arm',
    });
    vfs.remoteWrite(ROOM, 'dashboards/sales/report.html', '<h1>By former-label spoofer</h1>', {
      memberId: FORMER_SPOOF,
      deviceId: 'd-frm',
    });

    const fakeRoomStore = {
      memberId: signal<string | null>(ALICE),
      ownerId: signal<string | null>(ALICE),
      trust: signal({ unconfirmed: [] as string[] }),
      repositories: signal<string[]>([]),
      busy: signal(false),
      members: signal([
        { id: ALICE, name: 'Alice', role: 'human' as const },
        { id: ARMENIAN_SPOOF, name: 'B\u0585b', role: 'human' as const },
        { id: FORMER_SPOOF, name: 'Former member', role: 'human' as const },
      ]),
      formerDevices: signal([
        { id: 'd-left', publicKey: 'k1', memberId: DEPARTED_HUMAN, role: 'human' as const },
        { id: 'd-bot', publicKey: 'k2', memberId: DEPARTED_AGENT, role: 'agent' as const },
      ]),
    };

    TestBed.configureTestingModule({
      providers: [
        {
          provide: DATA_PLANE,
          useValue: { isLocal: false, label: 'browser', events: () => () => undefined, setVisibility: () => undefined } as unknown as DataPlane,
        },
        { provide: RoomStore, useValue: fakeRoomStore },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room', 'pane']);

    fixture = TestBed.createComponent(DocumentsPanel);
    fixture.componentRef.setInput('roomId', ROOM);
    fixture.componentRef.setInput('vfsOverride', vfs);
    el = fixture.nativeElement as HTMLElement;
    await settle();

    const all = (selector: string) => [...el.querySelectorAll<HTMLElement>(selector)];
    all('[data-documents-row]').find(r => r.getAttribute('title') === 'dashboards/sales/report.html')!.click();
    await settle();
    await delay(20);
    await settle();

    const departedChips = all('[data-artifact-author-departed]');
    expect(departedChips).toHaveLength(2);
    for (const chip of departedChips) {
      expect(chip.classList.contains('is-departed')).toBe(true);
      expect(chip.querySelector('[data-artifact-departed-icon]')?.textContent).toBe('—');
      expect(chip.querySelector('mr-avatar')).toBeNull();
      expect(chip.textContent).toContain('Former member');
      expect(chip.classList.contains('is-confusable')).toBe(false);
      expect(chip.querySelector('[data-artifact-author-confusable]')).toBeNull();
    }
    const departedHumanChip = departedChips.find(c => c.textContent?.includes('#mlef'));
    const departedAgentChip = departedChips.find(c => c.textContent?.includes('#mbot'));
    expect(departedHumanChip).toBeTruthy();
    expect(departedAgentChip).toBeTruthy();
    expect(departedAgentChip?.querySelector('[data-artifact-author-role="agent"]')).toBeTruthy();

    // Active Armenian homoglyph spoofer "Bօb" and legacy active member wearing "Former member" BOTH get flagged with the lookalike warning pill!
    const confusableBadges = all('[data-artifact-author-confusable]');
    expect(confusableBadges).toHaveLength(2);
    const flaggedTexts = confusableBadges.map(b => b.closest('li')?.textContent ?? '');
    expect(flaggedTexts.some(text => text.includes('B\u0585b'))).toBe(true);
    expect(flaggedTexts.some(text => text.includes('Former member') && text.includes('#mfrm'))).toBe(true);
  });
});
