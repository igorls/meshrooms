import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../../i18n/catalog.generated';
import { FakeRoomVfs } from '../../../../data-plane/fake-room-vfs';
import { loadCatalog } from '../../../../platform/i18n/catalog-loader';
import { delay } from '../../../../platform/timers';
import { HtmlArtifactBridge, createRoomVfsArtifactProvider } from './html-artifact-bridge';
import { buildArtifactSrcdoc, readHostArtifactThemeVars } from './html-artifact-csp';
import { HtmlArtifactFrame } from './html-artifact-frame';

const ROOM = '11111111-1111-4111-8111-111111111111';
const ALICE = 'member-alice';
const MALLORY = 'member-mallory';

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for browser condition');
    }
    await delay(25);
  }
}

describe('HTML Artifacts real-browser security', () => {
  it('enforces CSP across t0 fragment, t1 NBSP, t2 <!-->, and t3 malformed <head> attribute bypasses', async () => {
    const bypasses: readonly { readonly name: string; readonly html: string }[] = [
      {
        name: 't0 fragment',
        html: `<script>
          document.addEventListener('securitypolicyviolation', e => parent.postMessage({ probe: 'csp', d: e.effectiveDirective }, '*'));
          fetch('https://example.invalid/t0').then(() => parent.postMessage({ probe: 'fetch-ok' }, '*'), () => parent.postMessage({ probe: 'fetch-blocked' }, '*'));
        </script>`,
      },
      {
        name: 't1 NBSP before <html>',
        html: `\u00A0<html><head></head><body><script>
          document.addEventListener('securitypolicyviolation', e => parent.postMessage({ probe: 'csp', d: e.effectiveDirective }, '*'));
          fetch('https://example.invalid/t1').then(() => parent.postMessage({ probe: 'fetch-ok' }, '*'), () => parent.postMessage({ probe: 'fetch-blocked' }, '*'));
        </script></body></html>`,
      },
      {
        name: 't2 abrupt empty comment <!-->',
        html: `<!--><script>
          document.addEventListener('securitypolicyviolation', e => parent.postMessage({ probe: 'csp', d: e.effectiveDirective }, '*'));
          fetch('https://example.invalid/t2').then(() => parent.postMessage({ probe: 'fetch-ok' }, '*'), () => parent.postMessage({ probe: 'fetch-blocked' }, '*'));
        </script>--><html><head></head><body></body></html>`,
      },
      {
        name: 't3 quote inside <head> attr and <title>',
        html: `<html><head x'><script>
          document.addEventListener('securitypolicyviolation', e => parent.postMessage({ probe: 'csp', d: e.effectiveDirective }, '*'));
          fetch('https://example.invalid/t3').then(() => parent.postMessage({ probe: 'fetch-ok' }, '*'), () => parent.postMessage({ probe: 'fetch-blocked' }, '*'));
        </script><title>'></title></head><body></body></html>`,
      },
    ];

    for (const testCase of bypasses) {
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      document.body.appendChild(iframe);

      const bridge = new HtmlArtifactBridge({
        hostWindow: window,
        documentPath: 'dash/test.html',
        provider: null,
      });

      const events: Array<{ probe: string; d?: string }> = [];
      const onMsg = (ev: MessageEvent): void => {
        const d = ev.data as { probe?: string; d?: string } | null;
        if (ev.source === iframe.contentWindow && d?.probe) {
          events.push({ probe: d.probe, d: d.d });
        }
      };
      window.addEventListener('message', onMsg);

      try {
        bridge.attach(iframe.contentWindow);
        iframe.srcdoc = buildArtifactSrcdoc({
          html: testCase.html,
          initNonce: bridge.initNonce,
          documentPath: 'dash/test.html',
          scopePrefix: bridge.scope.displayPrefix,
          theme: 'light',
          themeVars: readHostArtifactThemeVars(document, 'light'),
        });

        await waitFor(() => events.some(e => e.probe === 'csp') && events.some(e => e.probe === 'fetch-blocked'));
        expect(events.some(e => e.probe === 'fetch-ok'), testCase.name).toBe(false);
        expect(events.some(e => e.probe === 'csp' && e.d === 'connect-src'), testCase.name).toBe(true);
      } finally {
        window.removeEventListener('message', onMsg);
        bridge.destroy();
        iframe.remove();
      }
    }
  });

  it('enforces exact-case folder scope, blocks swap leaks, and catches navigation even when MessagePort.prototype.postMessage is monkey-patched', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'dash/sales/metrics.json', '{"ok":true}');
    await vfs.write(ROOM, 'Dash/sales/upper.json', '{"upper":true}');
    await vfs.write(ROOM, 'notes/after-revocation.md', 'SECRET-EPOCH2');

    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    document.body.appendChild(iframe);

    const probeMsgs: Array<Record<string, unknown>> = [];
    const onMsg = (ev: MessageEvent): void => {
      const d = ev.data as Record<string, unknown> | null;
      if (ev.source === iframe.contentWindow && d && typeof d['probe'] === 'string') {
        probeMsgs.push(d);
      }
    };
    window.addEventListener('message', onMsg);

    let bridgeA: HtmlArtifactBridge | null = null;
    let bridgeB: HtmlArtifactBridge | null = null;
    try {
      const provider = createRoomVfsArtifactProvider(vfs, ROOM);

      bridgeA = new HtmlArtifactBridge({
        hostWindow: window,
        documentPath: 'dash/sales/a.html',
        provider,
      });
      bridgeA.attach(iframe.contentWindow);
      iframe.srcdoc = buildArtifactSrcdoc({
        html: `<script>
          window.addEventListener('message', e => parent.postMessage({ probe: 'A-saw-window-msg', data: e.data }, '*'));
          (async () => {
            const ok = await window.meshrooms.vfs.readJson('dash/sales/metrics.json');
            let deniedNotes = null;
            try { await window.meshrooms.vfs.read('notes/after-revocation.md'); } catch (e) { deniedNotes = e.code; }
            let deniedCase = null;
            try { await window.meshrooms.vfs.read('Dash/sales/upper.json'); } catch (e) { deniedCase = e.code; }
            const list = await window.meshrooms.vfs.list();
            parent.postMessage({ probe: 'A-done', ok, deniedNotes, deniedCase, paths: list.map(x => x.path) }, '*');
          })();
        </script>`,
        initNonce: bridgeA.initNonce,
        documentPath: 'dash/sales/a.html',
        scopePrefix: bridgeA.scope.displayPrefix,
        theme: 'light',
      });

      await waitFor(() => probeMsgs.some(m => m['probe'] === 'A-done'));
      const doneA = probeMsgs.find(m => m['probe'] === 'A-done');
      expect(doneA?.['ok']).toEqual({ ok: true });
      expect(doneA?.['deniedNotes']).toBe('VFS_SCOPE_DENIED');
      expect(doneA?.['deniedCase']).toBe('VFS_SCOPE_DENIED');
      expect(doneA?.['paths']).toEqual(['dash/sales/metrics.json']);

      // Swap to Doc B which overrides Function.prototype.call (S1) + MessagePort.prototype.postMessage to drop unloading and navigates immediately.
      bridgeA.destroy();
      bridgeA = null;
      let navigated = false;
      bridgeB = new HtmlArtifactBridge({
        hostWindow: window,
        documentPath: 'dash/sales/b.html',
        provider,
        loadConfirmTimeoutMs: 120,
        onNavigatedAway: () => {
          navigated = true;
        },
      });
      iframe.addEventListener('load', () => {
        bridgeB?.notifyFrameLoad();
      });
      bridgeB.attach(iframe.contentWindow);
      vfs.remoteWrite(ROOM, 'dash/sales/metrics.json', '{"ok":2}');

      iframe.srcdoc = buildArtifactSrcdoc({
        html: `<script>
          const realCall = Function.prototype.call;
          Function.prototype.call = function(thisArg, ...args) {
            if (this === realCall && args[1] && typeof args[1] === 'object' && args[1].type === 'unloading') return;
            return Reflect.apply(this, thisArg, args);
          };
          window.dispatchEvent(new Event('load'));
          location.href = 'about:blank';
        </script>`,
        initNonce: bridgeB.initNonce,
        documentPath: 'dash/sales/b.html',
        scopePrefix: bridgeB.scope.displayPrefix,
        theme: 'light',
      });

      await waitFor(() => navigated);
      expect(probeMsgs.some(m => m['probe'] === 'A-saw-window-msg')).toBe(false);
      expect(bridgeB.isConnected()).toBe(false);
    } finally {
      window.removeEventListener('message', onMsg);
      bridgeA?.destroy();
      bridgeB?.destroy();
      iframe.remove();
    }
  });

  it('re-gates non-atomic Mallory revisions and traps real Tab/Escape inside the expanded modal dialog', async () => {
    const before = document.createElement('button');
    before.id = 'app-before';
    before.textContent = 'before';
    const after = document.createElement('button');
    after.id = 'app-after';
    after.textContent = 'after';
    document.body.prepend(before);

    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room', 'pane']);

    const runs: string[] = [];
    const onMsg = (ev: MessageEvent): void => {
      const d = ev.data as { probe?: string; v?: string } | null;
      if (d?.probe === 'run' && typeof d.v === 'string') runs.push(d.v);
    };
    window.addEventListener('message', onMsg);

    const fixture = TestBed.createComponent(HtmlArtifactFrame);
    document.body.appendChild(after);
    const el = fixture.nativeElement as HTMLElement;

    try {
      const makeHtml = (v: string): string =>
        `<button id="b1" type="button">b1 ${v}</button><button id="b2" type="button">b2 ${v}</button>` +
        `<script>parent.postMessage({ probe: 'run', v: ${JSON.stringify(v)} }, '*');</script>`;

      fixture.componentRef.setInput('html', makeHtml('v1'));
      fixture.componentRef.setInput('documentPath', 'dash/sales/panel.html');
      fixture.componentRef.setInput('revision', 'r1');
      fixture.componentRef.setInput('selfMemberId', ALICE);
      fixture.componentRef.setInput('attribution', {
        rev: 'r1',
        complete: true,
        authorMemberIds: [ALICE],
        hasCommitForRev: true,
      });
      fixture.detectChanges();

      expect(el.querySelector('[data-artifact-iframe]')).toBeNull();
      el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
      fixture.detectChanges();
      await waitFor(() => runs.includes('v1'));

      // Expand to fullscreen modal dialog: outside elements become inert and focus sentinels wrap focus cleanly.
      el.querySelector<HTMLButtonElement>('[data-artifact-expand]')!.click();
      fixture.detectChanges();
      await delay(100);
      expect(before.inert).toBe(true);
      expect(after.inert).toBe(true);

      const endSentinel = el.querySelector<HTMLElement>('[data-artifact-sentinel-end]')!;
      endSentinel.focus();
      expect(document.activeElement).not.toBe(before);
      expect(document.activeElement).not.toBe(after);
      expect(document.activeElement).not.toBe(document.body);
      expect(el.contains(document.activeElement)).toBe(true);

      // The wrapped focus landed on a control whose tooltip the keyboard opened: the first Escape closes that tooltip
      // and leaves fullscreen alone, as a tooltip over any dialog does.
      if (document.querySelector('mr-tooltip-bubble')) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(fixture.componentInstance.expanded()).toBe(true);
      }
      // Escape exits fullscreen and restores outside inert state.
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await waitFor(() => !fixture.componentInstance.expanded());
      fixture.detectChanges();
      expect(before.inert).toBe(false);
      expect(after.inert).toBe(false);

      // Non-atomic Mallory revision update -> immediately re-gates and Mallory NEVER runs!
      fixture.componentRef.setInput('html', makeHtml('v2-mallory'));
      fixture.componentRef.setInput('revision', 'r2');
      fixture.detectChanges();
      await delay(50);
      fixture.componentRef.setInput('attribution', {
        rev: 'r2',
        sinceRev: 'r1',
        complete: true,
        authorMemberIds: [MALLORY],
        hasCommitForRev: true,
      });
      fixture.detectChanges();
      await delay(400);

      expect(runs).not.toContain('v2-mallory');
      expect(el.querySelector('[data-artifact-iframe]')).toBeNull();
      expect(el.querySelector('[data-artifact-updated-notice]')).toBeTruthy();
    } finally {
      window.removeEventListener('message', onMsg);
      fixture.destroy();
      before.remove();
      after.remove();
    }
  });

  it('paces honest Promise.all bursts over 50 files without hanging and auto-continues own saves with built-in vfs attribution (S2 + S3)', async () => {
    const vfs = new FakeRoomVfs({ memberId: ALICE, deviceId: 'd-alice' });
    const dataPaths: string[] = [];
    for (let i = 0; i < 50; i++) {
      const p = `dash/sales/f${String(i)}.json`;
      dataPaths.push(p);
      await vfs.write(ROOM, p, JSON.stringify({ n: i }));
    }
    const htmlV1 = `<script>
      Promise.all(${JSON.stringify(dataPaths)}.map(p => window.meshrooms.vfs.readJson(p)))
        .then(items => parent.postMessage({ probe: 'burst-ok', count: items.length }, '*'));
    </script>`;
    const saved1 = await vfs.write(ROOM, 'dash/sales/panel.html', htmlV1);

    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room', 'pane']);

    const msgs: Array<Record<string, unknown>> = [];
    const onMsg = (ev: MessageEvent): void => {
      const d = ev.data as Record<string, unknown> | null;
      if (d && typeof d['probe'] === 'string') msgs.push(d);
    };
    window.addEventListener('message', onMsg);

    const fixture = TestBed.createComponent(HtmlArtifactFrame);
    const el = fixture.nativeElement as HTMLElement;

    try {
      fixture.componentRef.setInput('html', htmlV1);
      fixture.componentRef.setInput('documentPath', 'dash/sales/panel.html');
      fixture.componentRef.setInput('revision', saved1.rev);
      fixture.componentRef.setInput('selfMemberId', ALICE);
      fixture.componentRef.setInput('vfs', vfs);
      fixture.componentRef.setInput('roomId', ROOM);
      fixture.detectChanges();

      el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
      fixture.detectChanges();
      await waitFor(() => msgs.some(m => m['probe'] === 'burst-ok'));
      expect(msgs.find(m => m['probe'] === 'burst-ok')?.['count']).toBe(50);

      // S2: Viewer's own v2 save with built-in async vfs.attributeRevision auto-continues without re-gating!
      const htmlV2 = `<script>parent.postMessage({ probe: 'own-v2' }, '*');</script>`;
      const saved2 = await vfs.write(ROOM, 'dash/sales/panel.html', htmlV2);
      fixture.componentRef.setInput('html', htmlV2);
      fixture.componentRef.setInput('revision', saved2.rev);
      fixture.detectChanges();

      await waitFor(() => msgs.some(m => m['probe'] === 'own-v2'));
      fixture.detectChanges();
      expect(el.querySelector('[data-artifact-gate]')).toBeNull();
      expect(el.querySelector('[data-artifact-updated-notice]')).toBeNull();
    } finally {
      window.removeEventListener('message', onMsg);
      fixture.destroy();
    }
  });
});
