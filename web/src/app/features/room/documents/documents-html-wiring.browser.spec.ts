import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { FakeRoomVfs } from '../../../data-plane/fake-room-vfs';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { delay } from '../../../platform/timers';
import { RoomStore } from '../../../state/room/room-store';
import { DocumentsPanel } from './documents-panel';

const ROOM = '11111111-1111-4111-8111-111111111111';
const ALICE = 'member-alice';
const MALLORY = 'member-mallory';

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition in documents-html-wiring browser spec');
    }
    await delay(25);
  }
}

describe('DocumentsPanel HTML artifact live wiring (real browser)', () => {
  it('gates .html artifacts on open, previews Source safely, reads sibling VFS data & live onChange after Run, and halts on remote edits', async () => {
    const vfs = new FakeRoomVfs({ memberId: ALICE, deviceId: 'd-alice' });
    await vfs.write(ROOM, 'dashboards/sales/metrics.json', JSON.stringify({ mrr: 1200 }));
    await vfs.write(ROOM, 'dashboards/sales/table.csv', 'region,rev\nNA,500\n');
    await vfs.write(ROOM, 'notes/secret.md', 'TOP_SECRET_OUTSIDE_FOLDER');

    const artifactV1 = `<!doctype html>
      <h1>Live Sales</h1>
      <script>
        parent.postMessage({ probe: 'v1-started' }, '*');
        (async () => {
          const metrics = await window.meshrooms.vfs.readJson('dashboards/sales/metrics.json');
          const csv = await window.meshrooms.vfs.read('dashboards/sales/table.csv');
          let secretDenied = null;
          try { await window.meshrooms.vfs.read('notes/secret.md'); } catch (e) { secretDenied = e.code; }
          parent.postMessage({ probe: 'v1-reads', mrr: metrics.mrr, csv: csv.content, secretDenied }, '*');
        })();
        window.meshrooms.vfs.onChange(async ({ paths }) => {
          if (paths.includes('dashboards/sales/metrics.json')) {
            const next = await window.meshrooms.vfs.readJson('dashboards/sales/metrics.json');
            parent.postMessage({ probe: 'v1-onchange', paths, mrr: next.mrr }, '*');
          }
        });
      </script>`;
    await vfs.write(ROOM, 'dashboards/sales/report.html', artifactV1);

    const fakeRoomStore = {
      repositories: signal<string[]>([]),
      busy: signal(false),
      trust: signal({ noWorkspace: false }),
      memberId: signal<string | null>(ALICE),
      ownerId: signal<string | null>(ALICE),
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

    const msgs: Array<Record<string, unknown>> = [];
    const onMsg = (ev: MessageEvent): void => {
      const d = ev.data as Record<string, unknown> | null;
      if (d && typeof d['probe'] === 'string') msgs.push(d);
    };
    window.addEventListener('message', onMsg);

    const fixture = TestBed.createComponent(DocumentsPanel);
    fixture.componentRef.setInput('roomId', ROOM);
    fixture.componentRef.setInput('vfsOverride', vfs);
    const el = fixture.nativeElement as HTMLElement;

    try {
      fixture.detectChanges();
      await waitFor(() =>
        [...el.querySelectorAll<HTMLElement>('[data-documents-row]')].some(
          r => r.getAttribute('title') === 'dashboards/sales/report.html'
        )
      );

      // 1. Open .html document -> shows Run-on-click gate (with signed author, timestamp, folder scope) and runs ZERO scripts!
      const htmlRow = [...el.querySelectorAll<HTMLElement>('[data-documents-row]')].find(
        r => r.getAttribute('title') === 'dashboards/sales/report.html'
      )!;
      htmlRow.click();
      fixture.detectChanges();

      await waitFor(() => !!el.querySelector('[data-artifact-gate]') && !!el.querySelector('[data-artifact-updated-at]'));
      await delay(150);
      expect(msgs).toHaveLength(0);
      expect(el.querySelector('[data-artifact-iframe]')).toBeNull();
      expect(el.querySelector('[data-artifact-author-self]')?.textContent).toContain('Alice');
      expect(el.querySelector('[data-artifact-self-badge]')?.textContent).toContain('You');
      expect(el.querySelector('[data-artifact-scope]')?.textContent).toContain('dashboards/sales/');
      // A read-only preview should have one compact navigation row and no editing footer.
      expect(el.querySelector('[data-documents-save]')).toBeNull();
      expect(el.querySelector('.mr-doc-writer__status')).toBeNull();
      const panel = el.querySelector<HTMLElement>('#browser-documents')!;
      const header = el.querySelector<HTMLElement>('.mr-document-editor__top')!;
      for (const width of ['340px', '640px']) {
        panel.style.inlineSize = width;
        expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth + 1);
        for (const action of ['[data-documents-back]', '[data-documents-history]', '.mr-documents__close']) {
          const rect = header.querySelector<HTMLElement>(action)!.getBoundingClientRect();
          expect(rect.width).toBeGreaterThan(0);
          expect(rect.bottom).toBeLessThanOrEqual(header.getBoundingClientRect().bottom + 1);
        }
      }
      panel.style.removeProperty('inline-size');
      expect(el.querySelector('[data-artifact-updated-at]')?.textContent).toContain('Last updated');

      // 2. Toggle Source to inspect raw HTML safely without clicking Run, then return to Preview.
      const sourceBtn = [...el.querySelectorAll<HTMLButtonElement>('[data-documents-modes] button')].find(
        b => b.textContent.trim() === 'Source'
      )!;
      sourceBtn.click();
      fixture.detectChanges();
      expect(el.querySelector('[data-viewer-code]')?.textContent).toContain('<h1>Live Sales</h1>');
      expect(msgs).toHaveLength(0);

      const previewBtn = [...el.querySelectorAll<HTMLButtonElement>('[data-documents-modes] button')].find(
        b => b.textContent.trim() === 'Preview'
      )!;
      previewBtn.click();
      fixture.detectChanges();
      await waitFor(() => !!el.querySelector('[data-artifact-run]'));

      // 3. Click Run -> executes sandboxed artifact, reads sibling JSON & CSV, denies out-of-scope secret.md!
      el.querySelector<HTMLButtonElement>('[data-artifact-run]')!.click();
      fixture.detectChanges();

      await waitFor(() => msgs.some(m => m['probe'] === 'v1-reads'));
      const reads = msgs.find(m => m['probe'] === 'v1-reads');
      expect(reads?.['mrr']).toBe(1200);
      expect(reads?.['csv']).toBe('region,rev\nNA,500\n');
      expect(reads?.['secretDenied']).toBe('VFS_SCOPE_DENIED');

      // 4. Sibling data-file update in VFS delivers live onChange into the running artifact without re-gating!
      vfs.remoteWrite(ROOM, 'dashboards/sales/metrics.json', JSON.stringify({ mrr: 1950 }), {
        memberId: MALLORY,
        deviceId: 'd-mallory',
      });
      await waitFor(() => msgs.some(m => m['probe'] === 'v1-onchange'));
      const onChange = msgs.find(m => m['probe'] === 'v1-onchange');
      expect(onChange?.['mrr']).toBe(1950);
      expect(el.querySelector('[data-artifact-iframe]')).toBeTruthy();

      // 5. Remote edit to the .html artifact itself immediately stops the iframe & re-gates without running Mallory's script!
      vfs.remoteWrite(
        ROOM,
        'dashboards/sales/report.html',
        `<script>parent.postMessage({ probe: 'mallory-ran' }, '*');</script>`,
        { memberId: MALLORY, deviceId: 'd-mallory' }
      );
      await waitFor(() => !!el.querySelector('[data-artifact-updated-notice]'));
      await delay(250);
      expect(msgs.some(m => m['probe'] === 'mallory-ran')).toBe(false);
      expect(el.querySelector('[data-artifact-iframe]')).toBeNull();
      expect(el.querySelector('[data-artifact-authors]')?.textContent).toContain('Mallory');
    } finally {
      window.removeEventListener('message', onMsg);
      fixture.destroy();
    }
  });
});
