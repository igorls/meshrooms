import { Clipboard } from '@angular/cdk/clipboard';
import { Component, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import {
  DocumentViewer,
  MAX_VISIBLE_CODE_LINES,
  MAX_VISIBLE_TABLE_COLS,
  MAX_VISIBLE_TABLE_ROWS,
} from './document-viewer';
import type { DocFormat } from './documents-path';

@Component({
  selector: 'mr-test-html-host',
  imports: [DocumentViewer],
  template: `
    <mr-document-viewer [text]="text()" path="app.html" format="html">
      <div mrHtmlViewer data-custom-html-slot>Live sandboxed frame</div>
    </mr-document-viewer>
  `,
})
class TestHtmlSlotHost {
  readonly text = signal('<h1>Hello</h1>');
}

describe('DocumentViewer', () => {
  let fixture: ComponentFixture<DocumentViewer>;
  let el: HTMLElement;

  async function mount(text: string, path: string, format: DocFormat) {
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
    fixture = TestBed.createComponent(DocumentViewer);
    fixture.componentRef.setInput('text', text);
    fixture.componentRef.setInput('path', path);
    fixture.componentRef.setInput('format', format);
    fixture.detectChanges();
    await fixture.whenStable();
    el = fixture.nativeElement as HTMLElement;
  }

  it('renders Markdown with headings, tables, blockquotes, code blocks, and safe links only', async () => {
    const md = [
      '# Roadmap',
      '',
      '> Ship safely',
      '',
      '[Docs](https://example.com) and [Evil](javascript:alert(1))',
      '',
      '| Item | Owner |',
      '| --- | --- |',
      '| Viewer | Ada |',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');
    await mount(md, 'notes/roadmap.md', 'markdown');

    expect(el.querySelector('.md-heading[data-level="1"]')?.textContent).toContain('Roadmap');
    expect(el.querySelector('blockquote')?.textContent).toContain('Ship safely');
    expect(el.querySelector('table td')?.textContent).toContain('Viewer');
    expect(el.querySelector('pre code')?.textContent).toContain('const x = 1;');
    const links = [...el.querySelectorAll('a')];
    expect(links.map(a => a.getAttribute('href'))).toEqual(['https://example.com/']);
  });

  it('renders pretty-printed lossless JSON and copies the exact raw document text', async () => {
    const raw = '{"id":12345678901234567890,"ok":true,"n":3}';
    await mount(raw, 'metrics.json', 'json');
    const clipboard = TestBed.inject(Clipboard);
    const copySpy = vi.spyOn(clipboard, 'copy').mockReturnValue(true);

    expect(el.querySelector('[data-viewer-json-error]')).toBeNull();
    expect(el.querySelectorAll('.mr-json-key').length).toBe(3);
    expect(el.querySelector('[data-viewer-json]')?.textContent).toContain('12345678901234567890');
    expect(el.querySelector('.mr-json-boolean')?.textContent).toBe('true');

    el.querySelector<HTMLButtonElement>('[data-viewer-copy]')!.click();
    fixture.detectChanges();
    expect(copySpy).toHaveBeenCalledWith(raw);
  });

  it('falls back to raw view with info notice for valid deeply nested JSON (never reports invalid)', async () => {
    const deep = '['.repeat(100) + '1' + ']'.repeat(100);
    await mount(deep, 'deep.json', 'json');
    expect(el.querySelector('[data-viewer-json-error]')).toBeNull();
    expect(el.querySelector('[data-viewer-json-capped]')).toBeTruthy();
    expect(el.querySelector('[data-viewer-code]')?.textContent).toContain(deep);
  });

  it('shows an inline error banner and raw fallback for invalid JSON', async () => {
    await mount('{ bad json', 'broken.json', 'json');
    expect(el.querySelector('[data-viewer-json-error]')?.textContent).toContain('Invalid JSON:');
    expect(el.querySelector('[data-viewer-code]')?.textContent).toContain('{ bad json');
  });

  it('renders CSV as a sortable table, keeps column header names intact, and caps rows and columns', async () => {
    const lines = ['Name,Count'];
    const totalRows = MAX_VISIBLE_TABLE_ROWS + 5;
    for (let i = 1; i <= totalRows; i++) {
      lines.push(`item-${String(i)},${String(i)}`);
    }
    await mount(lines.join('\n'), 'data.csv', 'csv');

    expect(el.querySelector('[data-viewer-table-summary]')?.textContent).toContain(
      `${String(totalRows)} rows · 2 columns`
    );
    expect(el.querySelectorAll('tbody tr').length).toBe(MAX_VISIBLE_TABLE_ROWS);
    // Header sort button must not override the column's accessible name with "Sort by ...".
    expect(el.querySelector<HTMLButtonElement>('[data-sort-col="0"]')?.getAttribute('aria-label')).toBeNull();

    const showAll = el.querySelector<HTMLButtonElement>('[data-viewer-show-all]');
    expect(showAll).toBeTruthy();
    showAll!.click();
    fixture.detectChanges();
    expect(el.querySelectorAll('tbody tr').length).toBe(totalRows);

    const countBtn = el.querySelector<HTMLButtonElement>('[data-sort-col="1"]')!;
    countBtn.click();
    fixture.detectChanges();
    expect(countBtn.closest('th')?.getAttribute('aria-sort')).toBe('ascending');
    expect(el.querySelector('tbody tr td:nth-child(2)')?.textContent).toBe('1');

    countBtn.click();
    fixture.detectChanges();
    expect(countBtn.closest('th')?.getAttribute('aria-sort')).toBe('descending');
    expect(el.querySelector('tbody tr td:nth-child(2)')?.textContent).toBe(String(totalRows));

    // Wide ragged CSV caps visible columns, uses colspan padding, names blank/space headers, and labels row/col buttons clearly.
    TestBed.resetTestingModule();
    const wideHeader = ['  ', ...Array.from({ length: MAX_VISIBLE_TABLE_COLS + 9 }, (_, i) => `c${String(i)}`)].join(',');
    const wideCsv = wideHeader + '\n' + 'x\n'.repeat(MAX_VISIBLE_TABLE_ROWS + 5);
    await mount(wideCsv, 'wide.csv', 'csv');
    expect(el.querySelectorAll('th').length).toBe(MAX_VISIBLE_TABLE_COLS);
    expect(el.querySelector<HTMLButtonElement>('[data-sort-col="0"]')?.getAttribute('aria-label')).toBe('Column 1');
    expect(el.querySelector('[data-viewer-show-all]')?.textContent.trim()).toBe('Show all rows');
    expect(el.querySelector('[data-viewer-show-all-cols]')?.textContent.trim()).toBe('Show all columns');
    // Sparse row: 1 real cell + 1 colspan filler = 2 td per row (not 50).
    expect(el.querySelectorAll('tbody tr:first-child td').length).toBe(2);

    const showCols = el.querySelector<HTMLButtonElement>('[data-viewer-show-all-cols]')!;
    showCols.click();
    fixture.detectChanges();
    expect(el.querySelectorAll('th').length).toBe(MAX_VISIBLE_TABLE_COLS + 10);

    // Natural sort order for mixed text+numbers (file2 before file10).
    TestBed.resetTestingModule();
    await mount('Name\nfile10\nfile2\nfile1\nFile3\n', 'files.csv', 'csv');
    el.querySelector<HTMLButtonElement>('[data-sort-col="0"]')!.click();
    fixture.detectChanges();
    expect([...el.querySelectorAll('tbody tr td:first-child')].map(td => td.textContent.trim())).toEqual([
      'file1',
      'file2',
      'File3',
      'file10',
    ]);
  });

  it('renders code files with line numbers, wrap toggle, and caps huge line counts with Show all', async () => {
    const totalLines = MAX_VISIBLE_CODE_LINES + 20;
    const text = Array.from({ length: totalLines }, (_, i) => `const v${String(i)} = ${String(i)};`).join('\n');
    await mount(text, 'src/index.ts', 'code');
    expect(el.querySelectorAll('.mr-doc-viewer__line').length).toBe(MAX_VISIBLE_CODE_LINES);
    expect(el.querySelector('.mr-doc-viewer__badge')?.textContent?.trim()).toBe('TS');

    const wrapBtn = el.querySelector<HTMLButtonElement>('[data-viewer-wrap]')!;
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('false');
    wrapBtn.click();
    fixture.detectChanges();
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelector('[data-viewer-code]')?.classList.contains('is-wrapped')).toBe(true);

    el.querySelector<HTMLButtonElement>('[data-viewer-show-all-lines]')!.click();
    fixture.detectChanges();
    expect(el.querySelectorAll('.mr-doc-viewer__line').length).toBe(totalLines);
  });

  it('isolates untrusted SVG in an opaque-origin data: URL on <img> with zero blob URL or raw SVG/script DOM injection', async () => {
    const createBlobSpy = vi.spyOn(URL, 'createObjectURL');
    try {
      const maliciousSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" onload="window.__svgXss=1"><script>window.__svgXss=2</script><circle r="10"/></svg>';
      await mount(maliciousSvg, 'diagram.svg', 'svg');

      // Zero same-origin blob URLs created, zero script tags, zero raw SVG DOM nodes.
      expect(createBlobSpy).not.toHaveBeenCalled();
      expect(el.querySelector('script')).toBeNull();
      expect(el.querySelector('[data-viewer-svg-stage] svg')).toBeNull();

      const img = el.querySelector<HTMLImageElement>('[data-viewer-svg-img]');
      expect(img).toBeTruthy();
      expect(img!.getAttribute('src')?.startsWith('data:image/svg+xml;base64,')).toBe(true);
      expect((window as unknown as Record<string, unknown>)['__svgXss']).toBeUndefined();

      // Toggling to Source renders escaped plain text (still zero <script> tags).
      const sourceBtn = [...el.querySelectorAll<HTMLButtonElement>('[data-viewer-svg-mode] button')].find(
        b => b.textContent.trim() === 'Source'
      )!;
      sourceBtn.click();
      fixture.detectChanges();
      expect(el.querySelector('script')).toBeNull();
      expect(el.querySelector('[data-viewer-code]')?.textContent).toContain('<circle r="10"/>');

      // An SVG image load error shows the fallback notice without ever minting a blob: URL.
      const previewBtn = [...el.querySelectorAll<HTMLButtonElement>('[data-viewer-svg-mode] button')].find(
        b => b.textContent.trim() === 'Preview'
      )!;
      previewBtn.click();
      fixture.detectChanges();
      el.querySelector<HTMLImageElement>('[data-viewer-svg-img]')!.dispatchEvent(new Event('error'));
      fixture.detectChanges();
      expect(createBlobSpy).not.toHaveBeenCalled();
      expect(el.querySelector('[data-viewer-svg-error]')).toBeTruthy();

      // An XHTML wrapper containing <svg> is rejected as invalid without minting a blob: URL.
      fixture.componentRef.setInput(
        'text',
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><svg/><script>1</script></body></html>'
      );
      fixture.detectChanges();
      expect(createBlobSpy).not.toHaveBeenCalled();
      expect(el.querySelector('[data-viewer-svg-img]')).toBeNull();
      expect(el.querySelector('[data-viewer-svg-error]')).toBeTruthy();
    } finally {
      createBlobSpy.mockRestore();
    }
  });

  it('preserves keyboard focus inside the viewer after expanding the last chunk and uses block labels', async () => {
    await mount('para\n\n'.repeat(600), 'long.md', 'markdown');
    document.body.append(el);
    try {
      const mdBtn = el.querySelector<HTMLButtonElement>('[data-viewer-show-all-sections]')!;
      expect(mdBtn.textContent.trim()).toBe('Show all blocks');
      mdBtn.focus();
      mdBtn.click();
      fixture.detectChanges();
      expect(el.querySelector('[data-viewer-show-all-sections]')).toBeNull();
      expect(document.activeElement).not.toBe(document.body);
      expect(el.contains(document.activeElement)).toBe(true);
    } finally {
      el.remove();
    }

    TestBed.resetTestingModule();
    await mount('n\n' + 'x\n'.repeat(300), 'rows.csv', 'csv');
    document.body.append(el);
    try {
      const rowBtn = el.querySelector<HTMLButtonElement>('[data-viewer-show-all]')!;
      rowBtn.focus();
      rowBtn.click();
      fixture.detectChanges();
      expect(el.querySelector('[data-viewer-show-all]')).toBeNull();
      expect(document.activeElement).not.toBe(document.body);
      expect(el.contains(document.activeElement)).toBe(true);
    } finally {
      el.remove();
    }
  });

  it('shows source view and info notice for HTML, and allows projecting a custom [mrHtmlViewer] slot', async () => {
    await mount('<h1>Dashboard</h1>', 'dashboard.html', 'html');
    expect(el.querySelector('[data-viewer-html-note]')?.textContent).toContain('Showing HTML source');
    expect(el.querySelector('[data-viewer-code]')?.textContent).toContain('<h1>Dashboard</h1>');
    expect(el.querySelector('h1')).toBeNull();

    TestBed.resetTestingModule();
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
    const hostFixture = TestBed.createComponent(TestHtmlSlotHost);
    hostFixture.detectChanges();
    await hostFixture.whenStable();
    const hostEl = hostFixture.nativeElement as HTMLElement;
    expect(hostEl.querySelector('[data-custom-html-slot]')?.textContent).toContain('Live sandboxed frame');
    expect(hostEl.querySelector('[data-viewer-html-note]')).toBeNull();
  });
});
