import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../../i18n/catalog.generated';
import { FakeRoomVfs } from '../../../../data-plane/fake-room-vfs';
import { loadCatalog } from '../../../../platform/i18n/catalog-loader';
import { ThemeStore } from '../../../../platform/theme-store';
import { delay } from '../../../../platform/timers';
import type { VfsRevisionAttribution } from './html-artifact-bridge';
import { HTML_ARTIFACT_BRIDGE_CHANNEL, HTML_ARTIFACT_FIXED_HEAD_PREFIX } from './html-artifact-csp';
import { HtmlArtifactFrame } from './html-artifact-frame';

const ROOM = '11111111-1111-4111-8111-111111111111';
const ALICE = 'member-alice';
const MALLORY = 'member-mallory';

async function flushMacrotask(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>(resolve => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        ch.port1.close();
        ch.port2.close();
        resolve();
      };
      ch.port2.postMessage(0);
    });
  }
}

describe('HtmlArtifactFrame', () => {
  let fixture: ComponentFixture<HtmlArtifactFrame>;
  let el: HTMLElement;

  async function settle(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      await fixture.whenStable();
      await new Promise(resolve => queueMicrotask(() => resolve(undefined)));
    }
  }

  async function mount(opts: {
    readonly html: string;
    readonly documentPath?: string;
    readonly revision?: string | null;
    readonly selfMemberId?: string | null;
    readonly attribution?: VfsRevisionAttribution | null;
    readonly updatedAt?: number | null;
    readonly vfs?: FakeRoomVfs | null;
    readonly lang?: 'en' | 'pt-BR';
    readonly skipTranslation?: boolean;
  }): Promise<HtmlArtifactFrame> {
    const lang = opts.lang ?? 'en';
    if (!opts.skipTranslation) {
      TestBed.configureTestingModule({
        providers: [
          provideTranslation({
            defaultLang: lang,
            supportedLangs: ['en', 'pt-BR'],
            coreNamespaces: [...BOOT_NAMESPACES],
            loader: loadCatalog,
          }),
        ],
      });
      const i18n = TestBed.inject(TranslationService);
      await i18n.ensureNamespaces(['common', 'room', 'pane']);
    } else {
      TestBed.configureTestingModule({});
    }

    fixture = TestBed.createComponent(HtmlArtifactFrame);
    fixture.componentRef.setInput('html', opts.html);
    fixture.componentRef.setInput('documentPath', opts.documentPath ?? 'dashboards/sales/overview.html');
    if (opts.revision !== undefined) fixture.componentRef.setInput('revision', opts.revision);
    if (opts.selfMemberId !== undefined) fixture.componentRef.setInput('selfMemberId', opts.selfMemberId);
    if (opts.attribution !== undefined) fixture.componentRef.setInput('attribution', opts.attribution);
    if (opts.updatedAt !== undefined) fixture.componentRef.setInput('updatedAt', opts.updatedAt);
    fixture.componentRef.setInput('authorNameOf', (id: string) => (id === ALICE ? 'Alice' : id === MALLORY ? 'Mallory' : id));
    if (opts.vfs !== undefined) {
      fixture.componentRef.setInput('vfs', opts.vfs);
      fixture.componentRef.setInput('roomId', ROOM);
    }
    el = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await settle();
    return fixture.componentInstance;
  }

  function completePortHandshake(cmp: HtmlArtifactFrame): {
    readonly port: MessagePort;
    readonly received: unknown[];
    readonly renderedSrcdoc: string[];
    readonly close: () => void;
  } {
    const iframe = el.querySelector<HTMLIFrameElement>('[data-artifact-iframe]')!;
    // Step 1: simulate `/artifact-frame` host-ready handshake to receive `{ type: 'render', srcdoc }`.
    const hostCh = new MessageChannel();
    const renderedSrcdoc: string[] = [];
    hostCh.port1.onmessage = ev => {
      const d = ev.data as { type?: string; srcdoc?: string } | null;
      if (d?.type === 'render' && typeof d.srcdoc === 'string') renderedSrcdoc.push(d.srcdoc);
    };
    hostCh.port1.start();
    window.dispatchEvent(
      new MessageEvent('message', {
        source: iframe.contentWindow,
        origin: 'null',
        data: {
          channel: HTML_ARTIFACT_BRIDGE_CHANNEL,
          type: 'host-ready',
        },
        ports: [hostCh.port2],
      }),
    );

    // Step 2: simulate the rendered srcdoc bootstrap transferring its private MessagePort with initNonce.
    const ch = new MessageChannel();
    const received: unknown[] = [];
    ch.port1.onmessage = ev => received.push(ev.data);
    ch.port1.start();

    window.dispatchEvent(
      new MessageEvent('message', {
        source: iframe.contentWindow,
        origin: 'null',
        data: {
          channel: HTML_ARTIFACT_BRIDGE_CHANNEL,
          type: 'init',
          nonce: cmp.activeBridgeNonce(),
        },
        ports: [ch.port2],
      }),
    );

    return {
      port: ch.port1,
      received,
      renderedSrcdoc,
      close: () => {
        hostCh.port1.close();
        hostCh.port2.close();
        ch.port1.close();
        ch.port2.close();
      },
    };
  }

  it('shows the localized Run-on-click gate with signed authors, overflow count, uncommitted/when metadata, and zero "offline" claims; supports pt-BR and mounting without TranslationService (N1 + N2 + N5)', async () => {
    const vfs = new FakeRoomVfs();
    const cmp = await mount({
      html: '\u00A0<html><head x\'><script>console.log(1)</script></head><body><h1>Hi</h1></body></html>',
      documentPath: 'dashboards/sales/overview.html',
      revision: 'rev-1',
      selfMemberId: ALICE,
      attribution: {
        rev: 'rev-1',
        complete: true,
        authorMemberIds: [ALICE, MALLORY, 'm-ann', 'm-bob', 'm-cy', 'm-dan'],
        hasCommitForRev: false,
        latestAt: Date.UTC(2026, 0, 15, 14, 30),
      },
      vfs,
    });

    expect(el.querySelector('[data-artifact-gate]')).toBeTruthy();
    expect(el.querySelector('[data-artifact-iframe]')).toBeNull();
    const authorsText = el.querySelector('[data-artifact-authors]')?.textContent ?? '';
    expect(authorsText).toContain('Alice');
    expect(authorsText).toContain('Mallory');
    expect(authorsText).toContain('2 more');
    expect(el.querySelector('[data-artifact-updated-at]')?.textContent).toContain('Last updated');
    expect(el.querySelector('[data-artifact-flags]')?.textContent).toContain('Includes uncommitted edits');
    expect(el.querySelector('[data-artifact-scope]')?.textContent).toContain('dashboards/sales/');
    expect(el.querySelector('[data-artifact-scope]')?.textContent).toContain('can change what this shows and does');
    expect(el.textContent?.toLowerCase()).not.toContain('offline');

    el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
    fixture.detectChanges();
    await settle();

    const iframe = el.querySelector<HTMLIFrameElement>('[data-artifact-iframe]')!;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(iframe.getAttribute('src')).toBe('/artifact-frame');
    expect(cmp.currentSrcdoc().startsWith(HTML_ARTIFACT_FIXED_HEAD_PREFIX)).toBe(true);
    expect(el.querySelector('[data-artifact-badge]')?.textContent).toContain('dashboards/sales/');
    expect(el.querySelector('[data-artifact-badge]')?.textContent?.toLowerCase()).not.toContain('offline');

    fixture.destroy();
    TestBed.resetTestingModule();

    // Verify pt-BR localization loads cleanly without "quadro" ambiguity.
    await mount({
      html: '<p>pt</p>',
      documentPath: 'dashboards/sales/overview.html',
      revision: 'rev-1',
      selfMemberId: ALICE,
      attribution: { rev: 'rev-1', complete: true, authorMemberIds: [ALICE], hasCommitForRev: true },
      lang: 'pt-BR',
    });
    expect(el.querySelector('[data-artifact-run]')?.textContent).toContain('Executar');
    expect(el.querySelector('[data-artifact-authors]')?.textContent).toContain('Edições assinadas por');
    expect(el.querySelector('[data-artifact-author-self]')?.textContent).toContain('Alice');
    expect(el.querySelector('[data-artifact-self-badge]')?.textContent).toContain('Você');
    expect(el.textContent).not.toContain('navegação do quadro');
    expect(el.textContent).toContain('roda o código deste documento');
    expect(el.textContent).toContain('enviar dados para fora do navegador');

    fixture.destroy();
    TestBed.resetTestingModule();

    // Nit 2: Mounting without provideTranslation MUST NOT throw NG0201!
    await mount({
      html: '<p>no-i18n</p>',
      documentPath: 'dashboards/sales/overview.html',
      revision: null,
      skipTranslation: true,
    });
    expect(el.querySelector('[data-artifact-gate]')).toBeTruthy();
    // Nit 3: Missing revision stays running after Run without immediately re-gating.
    el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
    fixture.detectChanges();
    await settle();
    expect(el.querySelector('[data-artifact-iframe]')).toBeTruthy();
  });

  it('auto-continues own saves when fetching attribution asynchronously via vfs+roomId, re-gates Mallory saves, and stops on navigation (B1 + S1 + S2)', async () => {
    const vfs = new FakeRoomVfs({ memberId: ALICE, deviceId: 'd-alice' });
    const saved1 = await vfs.write(ROOM, 'dashboards/sales/kpi.html', '<p>v1</p>');

    const cmp = await mount({
      html: '<p>v1</p>',
      documentPath: 'dashboards/sales/kpi.html',
      revision: saved1.rev,
      selfMemberId: ALICE,
      vfs,
    });
    await flushMacrotask(4);
    fixture.detectChanges();

    expect(el.querySelector('[data-artifact-authors]')?.textContent).toContain('Alice');

    el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
    fixture.detectChanges();
    await settle();
    expect(el.querySelector('[data-artifact-iframe]')).toBeTruthy();

    // 1. S2: Viewer saves own v2 using built-in async vfs.attributeRevision -> continues without showing gate or notice!
    const nonceBeforeSelf = cmp.activeBridgeNonce();
    const saved2 = await vfs.write(ROOM, 'dashboards/sales/kpi.html', '<p>v2 by self</p>');
    fixture.componentRef.setInput('revision', saved2.rev);
    fixture.componentRef.setInput('html', '<p>v2 by self</p>');
    fixture.detectChanges();
    await flushMacrotask(5);
    fixture.detectChanges();
    await settle();

    expect(el.querySelector('[data-artifact-gate]')).toBeNull();
    expect(el.querySelector('[data-artifact-updated-notice]')).toBeNull();
    expect(el.querySelector('[data-artifact-iframe]')).toBeTruthy();
    expect(cmp.activeBridgeNonce()).not.toBe(nonceBeforeSelf);

    // 2. Mallory saves v3 -> NEVER mounts v3, stops and shows updated-by-other notice naming Mallory!
    const saved3 = vfs.remoteWrite(ROOM, 'dashboards/sales/kpi.html', '<p>v3 by Mallory</p>', {
      memberId: MALLORY,
      deviceId: 'd-mallory',
    });
    fixture.componentRef.setInput('revision', saved3.rev);
    fixture.componentRef.setInput('html', '<p>v3 by Mallory</p>');
    fixture.detectChanges();
    await flushMacrotask(5);
    fixture.detectChanges();
    await settle();

    expect(el.querySelector('[data-artifact-iframe]')).toBeNull();
    expect(el.querySelector('[data-artifact-updated-notice]')).toBeTruthy();
    expect(el.querySelector('[data-artifact-authors]')?.textContent).toContain('Mallory');

    // 3. Re-run and verify ping/pong confirms first load while second load triggers navigation teardown.
    el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
    fixture.detectChanges();
    await settle();
    const { port, received, close } = completePortHandshake(cmp);

    const iframe = el.querySelector<HTMLIFrameElement>('[data-artifact-iframe]')!;
    iframe.dispatchEvent(new Event('load'));
    await flushMacrotask();
    const ping = received.find((m): m is { type: 'ping'; id: string } => (m as { type?: string }).type === 'ping');
    expect(ping?.id).toBeTruthy();
    port.postMessage({ type: 'pong', id: ping!.id });
    await flushMacrotask();
    fixture.detectChanges();
    expect(el.querySelector('[data-artifact-iframe]')).toBeTruthy();

    iframe.dispatchEvent(new Event('load'));
    fixture.detectChanges();
    await settle();
    expect(el.querySelector('[data-artifact-iframe]')).toBeNull();
    expect(el.querySelector('[data-artifact-navigated]')).toBeTruthy();
    close();
  });

  it('marks outside DOM inert in fullscreen dialog, wraps focus sentinels, exits on Escape, shows fixed error banner, and serves folder-scoped VFS', async () => {
    const outsideBtn = document.createElement('button');
    outsideBtn.id = 'outside-app-btn';
    document.body.appendChild(outsideBtn);

    try {
      const vfs = new FakeRoomVfs();
      await vfs.write(ROOM, 'dashboards/sales/kpi.json', '{"mrr":1200}');
      await vfs.write(ROOM, 'notes/secret.md', 'SECRET');

      const cmp = await mount({
        html: '<p>Dashboard</p>',
        documentPath: 'dashboards/sales/index.html',
        revision: 'rev-1',
        selfMemberId: ALICE,
        attribution: { rev: 'rev-1', complete: true, authorMemberIds: [ALICE], hasCommitForRev: true },
        vfs,
      });

      el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
      fixture.detectChanges();
      await settle();

      const firstNonce = cmp.activeBridgeNonce()!;
      const { port, received, close } = completePortHandshake(cmp);

      port.postMessage({ type: 'request', id: 1, op: 'vfs.read', path: 'dashboards/sales/kpi.json' });
      port.postMessage({ type: 'request', id: 2, op: 'vfs.read', path: 'notes/secret.md' });
      await flushMacrotask(4);
      expect(received).toContainEqual(
        expect.objectContaining({
          type: 'response',
          id: 1,
          ok: true,
          result: expect.objectContaining({ path: 'dashboards/sales/kpi.json', content: '{"mrr":1200}' }),
        }),
      );
      expect(received).toContainEqual(
        expect.objectContaining({
          type: 'response',
          id: 2,
          ok: false,
          error: expect.objectContaining({ code: 'VFS_SCOPE_DENIED' }),
        }),
      );

      // Folder data-file change delivers vfs-change without re-gating.
      vfs.remoteWrite(ROOM, 'dashboards/sales/kpi.json', '{"mrr":1500}');
      await flushMacrotask();
      expect(el.querySelector('[data-artifact-iframe]')).toBeTruthy();
      expect(received).toContainEqual(expect.objectContaining({ type: 'vfs-change', paths: ['dashboards/sales/kpi.json'] }));

      // Live theme update over MessagePort without rotating nonce.
      const themeStore = TestBed.inject(ThemeStore);
      themeStore.choose('dark');
      fixture.detectChanges();
      await flushMacrotask();
      expect(cmp.activeBridgeNonce()).toBe(firstNonce);
      expect(received).toContainEqual(expect.objectContaining({ type: 'theme-change', theme: 'dark' }));

      // Fixed copy error alert + collapsed details.
      port.postMessage({ type: 'runtime-error', message: 'Phishing text here', line: 9, column: 2 });
      await flushMacrotask();
      fixture.detectChanges();
      const alertEl = el.querySelector('[role="alert"]');
      expect(alertEl?.textContent).toContain('A script error occurred in this artifact.');
      expect(alertEl?.textContent).not.toContain('Phishing text here');
      el.querySelector<HTMLButtonElement>('[data-artifact-error-toggle]')!.click();
      fixture.detectChanges();
      expect(el.querySelector('[data-artifact-error-details]')?.textContent).toContain('Phishing text here (L9:2)');

      // Fullscreen dialog marks outside DOM inert, renders sentinels, and restores inert on Escape.
      el.querySelector<HTMLButtonElement>('[data-artifact-expand]')!.click();
      fixture.detectChanges();
      const root = el.querySelector('[data-artifact-root]')!;
      expect(root.getAttribute('role')).toBe('dialog');
      expect(root.getAttribute('aria-modal')).toBe('true');
      expect(outsideBtn.inert).toBe(true);
      expect(el.querySelector('[data-artifact-sentinel-start]')).toBeTruthy();
      expect(el.querySelector('[data-artifact-sentinel-end]')).toBeTruthy();

      port.postMessage({ type: 'escape' });
      await flushMacrotask();
      fixture.detectChanges();
      expect(root.classList.contains('is-expanded')).toBe(false);
      expect(outsideBtn.inert).toBe(false);

      // Nit 1: Escape from focused iframe when NOT fullscreen emits escapeRequested (so parent wide sheet can close).
      let escapeForwarded = 0;
      const escapeSub = cmp.escapeRequested.subscribe(() => escapeForwarded++);
      port.postMessage({ type: 'escape' });
      await flushMacrotask();
      expect(escapeForwarded).toBe(1);
      escapeSub.unsubscribe();

      close();
    } finally {
      outsideBtn.remove();
    }
  });

  it('shows a localized error fallback when /artifact-frame fails to respond after load or errors, and renders departed fallback authors without false lookalike pills', async () => {
    await mount({
      html: '<p>Dashboard</p>',
      documentPath: 'dashboards/sales/index.html',
      revision: 'rev-1',
      selfMemberId: ALICE,
      attribution: { rev: 'rev-1', complete: true, authorMemberIds: ['m-departed'], hasCommitForRev: true },
    });
    fixture.componentRef.setInput('authorNameOf', () => 'someone');
    fixture.componentRef.setInput('hostReadyTimeoutMs', 25);
    fixture.detectChanges();
    await settle();

    // Departed fallback ("someone") resolves to neutral muted/dashed "Former member" + #shortId with neutral glyph (no "S" avatar) and NO lookalike pill.
    const departedChip = el.querySelector('[data-artifact-author-departed]');
    expect(departedChip).toBeTruthy();
    expect(departedChip?.classList.contains('is-departed')).toBe(true);
    expect(departedChip?.querySelector('[data-artifact-departed-icon]')?.textContent).toBe('—');
    expect(departedChip?.querySelector('mr-avatar')).toBeNull();
    expect(departedChip?.textContent).toContain('Former member');
    expect(departedChip?.textContent).toContain('#mdep');
    expect(departedChip?.classList.contains('is-confusable')).toBe(false);
    expect(el.querySelector('[data-artifact-author-confusable]')).toBeNull();

    // Click Run -> iframe loads a 404/502 response (fires load without host-ready) -> shows honest error alert instead of blank preview.
    el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
    fixture.detectChanges();
    await settle();
    const iframe = el.querySelector<HTMLIFrameElement>('[data-artifact-iframe]')!;
    expect(iframe).toBeTruthy();
    iframe.dispatchEvent(new Event('load'));
    await delay(75);
    fixture.detectChanges();
    await settle();

    expect(el.querySelector('[data-artifact-iframe]')).toBeNull();
    const alert = el.querySelector('[data-artifact-host-unavailable]');
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent).toContain('sandbox frame didn’t respond');

    // Retrying clears the error alert and iframe error event immediately falls back again.
    el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
    fixture.detectChanges();
    await settle();
    expect(el.querySelector('[data-artifact-host-unavailable]')).toBeNull();
    el.querySelector<HTMLIFrameElement>('[data-artifact-iframe]')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    await settle();
    expect(el.querySelector('[data-artifact-iframe]')).toBeNull();
    expect(el.querySelector('[data-artifact-host-unavailable]')).toBeTruthy();

    fixture.destroy();
    TestBed.resetTestingModule();

    // Verify pt-BR localization for departed fallback ("alguém" -> "Ex-membro") and host-unavailable notice.
    await mount({
      html: '<p>pt</p>',
      documentPath: 'dashboards/sales/index.html',
      revision: 'rev-1',
      selfMemberId: ALICE,
      attribution: { rev: 'rev-1', complete: true, authorMemberIds: ['m-gone77'], hasCommitForRev: true },
      lang: 'pt-BR',
    });
    fixture.componentRef.setInput('authorNameOf', () => 'alguém');
    fixture.componentRef.setInput('hostReadyTimeoutMs', 25);
    fixture.detectChanges();
    await settle();

    expect(el.querySelector('[data-artifact-author-departed]')?.textContent).toContain('Ex-membro');
    expect(el.querySelector('[data-artifact-author-confusable]')).toBeNull();

    el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
    fixture.detectChanges();
    await settle();
    el.querySelector<HTMLIFrameElement>('[data-artifact-iframe]')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    await settle();
    expect(el.querySelector('[data-artifact-host-unavailable]')?.textContent).toContain('ambiente isolado não respondeu');
  });

  it('discloses honestly that running executes document code and can send data out, and tears down on parent popstate (#415)', async () => {
    await mount({
      html: '<p>artifact</p>',
      documentPath: 'dashboards/sales/overview.html',
      revision: 'rev-1',
      selfMemberId: ALICE,
      attribution: { rev: 'rev-1', complete: true, authorMemberIds: [MALLORY], hasCommitForRev: true },
    });

    const disclosure = el.querySelector('.mr-art__gate-disclosure')?.textContent ?? '';
    expect(disclosure).toContain('runs this document’s code');
    expect(disclosure).toContain('send data out of the browser');
    expect(disclosure).toContain('WebRTC');
    expect(disclosure).toContain('link hints');
    expect(disclosure.toLowerCase()).not.toContain('cannot reach the network');

    el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
    fixture.detectChanges();
    await settle();
    expect(el.querySelector('[data-artifact-iframe]')).toBeTruthy();

    // A parent popstate while running tears the frame down immediately as navigated-away.
    window.dispatchEvent(new PopStateEvent('popstate'));
    fixture.detectChanges();
    await settle();
    expect(el.querySelector('[data-artifact-iframe]')).toBeNull();
    expect(el.querySelector('[data-artifact-navigated]')).toBeTruthy();
  });
});
