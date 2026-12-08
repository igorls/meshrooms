import { Clipboard } from '@angular/cdk/clipboard';
import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, ElementRef, computed, effect, inject, input, model, signal, untracked } from '@angular/core';
import type { PluralForms } from '@angular-translation-service/core';
import { parseMarkdown } from '@domain/markdown';
import { Clock } from '../../../platform/clock';
import { Formatters } from '../../../platform/i18n/formatters';
import { naturalCollator } from '../../../platform/i18n/natural-collator';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { Markdown } from '../../../ui/markdown/markdown';
import { Notice } from '../../../ui/notice/notice';
import { SegmentedToggle, type SegmentedToggleOption } from '../../../ui/segmented-toggle/segmented-toggle';
import { PaneCopy } from '../side-pane/shared/shared';
import {
  colspanChunks,
  hasSvgRoot,
  parseDelimited,
  parseJsonView,
  sliceMarkdownBlocks,
  sortDelimitedRows,
  splitCodeLines,
  toSvgDataUrl,
  type JsonErrorCode,
  type TableSort,
} from './document-formats';
import { docPathParts, type DocFormat } from './documents-path';

export const MAX_VISIBLE_TABLE_ROWS = 200;
export const TABLE_ROW_STEP = 500;
export const MAX_VISIBLE_TABLE_COLS = 50;
export const TABLE_COL_STEP = 100;
export const MAX_VISIBLE_CODE_LINES = 400;
export const CODE_LINE_STEP = 1_000;
export const MAX_VISIBLE_MD_UNITS = 400;
export const MD_UNIT_STEP = 400;

const COPIED_MS = 2_500;

/** How a document with a rendered form shows: rendered (an HTML artifact, an SVG picture) or as its source. */
export type DisplayMode = 'preview' | 'source';

/** A cell that reads as a number: digits with optional sign, grouping, decimals, exponent or percent. */
const NUMERIC_CELL = /^[-+−]?(?:\d[\d,_]*(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?%?$/i;

/**
 * Multi-format read-only document viewer for Room VFS documents.
 * Renders bounded Markdown (`mrMarkdown`), lossless bounded pretty-printed JSON (with localized parse errors),
 * RFC-4180 CSV & strict TSV sortable tables (natural collator, sparse chunked colspan cells, chunked row/column caps),
 * isolated opaque-origin `data:image/svg+xml;base64,...` SVG preview on `<img>` (never minting same-origin `blob:` URLs),
 * chunk-capped line-numbered code/plain text, and an `<ng-content select="[mrHtmlViewer]">` slot for PR 2's sandboxed
 * HTML artifact frame.
 */
@Component({
  selector: 'mr-document-viewer',
  imports: [NgTemplateOutlet, Button, Icon, Markdown, Notice, SegmentedToggle],
  templateUrl: './document-viewer.html',
  styleUrl: './document-viewer.css',
})
export class DocumentViewer {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly paneCopy = inject(PaneCopy);
  private readonly formatters = inject(Formatters);
  private readonly clipboard = inject(Clipboard);
  private readonly clock = inject(Clock);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly t = this.paneCopy.text;

  readonly text = input.required<string>();
  readonly path = input.required<string>();
  readonly format = input.required<DocFormat>();
  readonly wide = input(false);
  /** Whether the host projects an interactive `[mrHtmlViewer]` preview slot. */
  readonly hasHtmlViewer = input(false);
  /** Preview or Source, for HTML and SVG. */
  readonly display = model<DisplayMode>('preview');
  /**
   * Inside the document writer: the writer's own row carries the Preview/Source switch and Copy, and its footer the
   * format and line count, so the viewer keeps only what belongs to the view itself (Wrap lines, rows and columns).
   */
  readonly embedded = input(false);
  /** Long code lines wrap instead of scrolling sideways; the writer sets it from its own row when embedded. */
  readonly wrapLines = model(false);

  protected readonly tableSort = signal<TableSort | null>(null);
  protected readonly rowLimit = signal(MAX_VISIBLE_TABLE_ROWS);
  protected readonly colLimit = signal(MAX_VISIBLE_TABLE_COLS);
  protected readonly lineLimit = signal(MAX_VISIBLE_CODE_LINES);
  protected readonly mdLimit = signal(MAX_VISIBLE_MD_UNITS);
  protected readonly svgLoadError = signal(false);

  private readonly copiedUntil = signal<number | null>(null);
  private releaseClock: (() => void) | null = null;

  protected readonly isCopied = computed(() => {
    const until = this.copiedUntil();
    if (until === null) return false;
    return this.clock.second() < until;
  });

  protected readonly parts = computed(() => docPathParts(this.path()));
  protected readonly isEmpty = computed(() => !this.text().trim());

  protected readonly markdownBlocks = computed(() =>
    this.format() === 'markdown' ? parseMarkdown(this.text()) : []
  );

  protected readonly markdownSlice = computed(() =>
    sliceMarkdownBlocks(this.markdownBlocks(), this.mdLimit())
  );

  protected readonly jsonView = computed(() =>
    this.format() === 'json' && !this.isEmpty() ? parseJsonView(this.text()) : null
  );

  protected readonly delimited = computed(() => {
    const fmt = this.format();
    if (fmt !== 'csv' && fmt !== 'tsv') return null;
    return parseDelimited(this.text(), fmt === 'tsv' ? '\t' : ',');
  });

  protected readonly sortedRows = computed(() => {
    const table = this.delimited();
    if (!table) return [];
    const collator = naturalCollator(this.formatters.current().locale);
    return sortDelimitedRows(table.rows, this.tableSort(), (a, b) => collator.compare(a, b));
  });

  protected readonly visibleRows = computed(() => {
    const rows = this.sortedRows();
    const limit = this.rowLimit();
    return rows.length <= limit ? rows : rows.slice(0, limit);
  });

  protected readonly visibleColCount = computed(() => {
    const total = this.delimited()?.columnCount ?? 0;
    return Math.min(total, this.colLimit());
  });

  protected readonly visibleColIndices = computed(() =>
    Array.from({ length: this.visibleColCount() }, (_, i) => i)
  );

  protected readonly remainingRows = computed(() => Math.max(0, this.sortedRows().length - this.visibleRows().length));
  protected readonly remainingCols = computed(() =>
    Math.max(0, (this.delimited()?.columnCount ?? 0) - this.visibleColCount())
  );

  /** Columns whose every filled cell on show is a number: drawn flush right in even figures, so the digits line up. */
  protected readonly numericCols = computed<ReadonlySet<number>>(() => {
    const rows = this.visibleRows();
    const numeric = new Set<number>();
    for (let col = 0; col < this.visibleColCount(); col++) {
      let filled = false;
      let allNumbers = true;
      for (const row of rows) {
        const cell = (row[col] ?? '').trim();
        if (!cell) continue;
        filled = true;
        if (!NUMERIC_CELL.test(cell)) {
          allNumbers = false;
          break;
        }
      }
      if (filled && allNumbers) numeric.add(col);
    }
    return numeric;
  });

  protected readonly tableSummary = computed(() => {
    const table = this.delimited();
    if (!table) return '';
    const v = this.t().documents.viewer;
    return this.paneCopy.format(v.tableSummary, {
      rows: this.paneCopy.plural(v.rows, table.rows.length),
      columns: this.paneCopy.plural(v.columns, table.columnCount),
    });
  });

  protected readonly codeLines = computed(() => splitCodeLines(this.text()));

  protected readonly visibleCodeLines = computed(() => {
    const all = this.codeLines();
    const limit = this.lineLimit();
    return all.length <= limit ? all : all.slice(0, limit);
  });

  protected readonly remainingLines = computed(() =>
    Math.max(0, this.codeLines().length - this.visibleCodeLines().length)
  );

  protected readonly remainingMdUnits = computed(() => {
    const slice = this.markdownSlice();
    return Math.max(0, slice.totalUnits - slice.shownUnits);
  });

  protected readonly lineSummary = computed(() =>
    this.paneCopy.plural(this.t().documents.viewer.lines, this.codeLines().length)
  );

  protected readonly svgValid = computed(() => hasSvgRoot(this.text()));

  /** Opaque-origin `data:image/svg+xml;base64,...` URL (never a same-origin `blob:` URL). */
  protected readonly svgSrcUrl = computed<string | null>(() => {
    if (this.format() !== 'svg' || this.display() !== 'preview') return null;
    const raw = this.text();
    if (!raw.trim() || !hasSvgRoot(raw)) return null;
    return toSvgDataUrl(raw);
  });

  protected readonly svgModeOptions = computed<readonly SegmentedToggleOption<DisplayMode>[]>(() => {
    const v = this.t().documents.viewer;
    return [
      { value: 'preview', label: v.svgPreview },
      { value: 'source', label: v.svgSource },
    ];
  });

  constructor() {
    // Reset per-document viewer controls when switching documents or formats. Not on the first run: the viewer is drawn
    // again each time the writer leaves Edit, and the host's Preview/Source choice must survive that.
    let shownKey: string | null = null;
    effect(() => {
      const key = `${this.format()}|${this.path()}`;
      const first = shownKey === null;
      if (key === shownKey) return;
      shownKey = key;
      if (first) return;
      untracked(() => {
        this.tableSort.set(null);
        this.rowLimit.set(MAX_VISIBLE_TABLE_ROWS);
        this.colLimit.set(MAX_VISIBLE_TABLE_COLS);
        this.lineLimit.set(MAX_VISIBLE_CODE_LINES);
        this.mdLimit.set(MAX_VISIBLE_MD_UNITS);
        this.svgLoadError.set(false);
        this.display.set('preview');
      });
    });

    // Clear SVG error whenever document text or SVG display mode changes.
    effect(() => {
      this.text();
      this.display();
      untracked(() => {
        this.svgLoadError.set(false);
      });
    });

    effect(() => {
      if (!this.isCopied() && this.releaseClock) {
        this.copiedUntil.set(null);
        this.releaseClock();
        this.releaseClock = null;
      }
    });

    this.destroyRef.onDestroy(() => {
      this.releaseClock?.();
      this.releaseClock = null;
    });
  }

  protected formatText(template: string, params: Record<string, string | number>): string {
    return this.paneCopy.format(template, params);
  }

  protected pluralText(forms: PluralForms, count: number): string {
    return this.paneCopy.plural(forms, count);
  }

  protected showMoreRowsLabel(): string {
    const v = this.t().documents.viewer;
    const rem = this.remainingRows();
    return rem <= TABLE_ROW_STEP ? v.showAllRows : this.paneCopy.format(v.showMoreRows, { n: TABLE_ROW_STEP });
  }

  protected showMoreColsLabel(): string {
    const v = this.t().documents.viewer;
    const rem = this.remainingCols();
    return rem <= TABLE_COL_STEP ? v.showAllCols : this.paneCopy.format(v.showMoreCols, { n: TABLE_COL_STEP });
  }

  protected showMoreLinesLabel(): string {
    const v = this.t().documents.viewer;
    const rem = this.remainingLines();
    return rem <= CODE_LINE_STEP ? v.showAllLines : this.paneCopy.format(v.showMoreLines, { n: CODE_LINE_STEP });
  }

  protected showMoreBlocksLabel(): string {
    const v = this.t().documents.viewer;
    const rem = this.remainingMdUnits();
    return rem <= MD_UNIT_STEP ? v.showAllBlocks : this.paneCopy.format(v.showMoreBlocks, { n: MD_UNIT_STEP });
  }

  protected expandRows(): void {
    this.rowLimit.update(n => n + TABLE_ROW_STEP);
    if (this.remainingRows() === 0) {
      this.focusElement(this.remainingCols() > 0 ? '[data-viewer-show-all-cols]' : '[data-viewer-table]');
    }
  }

  protected expandCols(): void {
    this.colLimit.update(n => n + TABLE_COL_STEP);
    if (this.remainingCols() === 0) {
      this.focusElement(this.remainingRows() > 0 ? '[data-viewer-show-all]' : '[data-viewer-table]');
    }
  }

  protected expandLines(): void {
    this.lineLimit.update(n => n + CODE_LINE_STEP);
    if (this.remainingLines() === 0) {
      this.focusElement('[data-viewer-code]');
    }
  }

  protected expandSections(): void {
    this.mdLimit.update(n => n + MD_UNIT_STEP);
    if (this.remainingMdUnits() === 0) {
      this.focusElement('[data-viewer-markdown]');
    }
  }

  protected rowCells(row: readonly string[], colCount: number): readonly string[] {
    return row.length <= colCount ? row : row.slice(0, colCount);
  }

  protected fillerSpans(missingCols: number): readonly number[] {
    return colspanChunks(missingCols);
  }

  protected formatJsonError(code: JsonErrorCode, position: number, token?: string): string {
    const e = this.t().documents.viewer.jsonErrors;
    switch (code) {
      case 'unexpectedEnd':
        return e.unexpectedEnd;
      case 'unexpectedToken':
        return this.paneCopy.format(e.unexpectedToken, { token: token ?? '', position });
      case 'expectedColon':
        return this.paneCopy.format(e.expectedColon, { position });
      case 'expectedPropertyName':
        return this.paneCopy.format(e.expectedPropertyName, { position });
      case 'unterminatedString':
        return e.unterminatedString;
      case 'unterminatedEscape':
        return e.unterminatedEscape;
      case 'unescapedControl':
        return this.paneCopy.format(e.unescapedControl, { position });
      case 'invalidEscape':
        return this.paneCopy.format(e.invalidEscape, { position });
      case 'invalidUnicodeEscape':
        return this.paneCopy.format(e.invalidUnicodeEscape, { position });
      case 'invalidNumber':
        return this.paneCopy.format(e.invalidNumber, { position });
      case 'leadingZero':
        return this.paneCopy.format(e.leadingZero, { position });
      case 'invalidDecimal':
        return this.paneCopy.format(e.invalidDecimal, { position });
      case 'invalidExponent':
        return this.paneCopy.format(e.invalidExponent, { position });
    }
  }

  protected toggleWrap(): void {
    this.wrapLines.update(v => !v);
  }

  protected toggleSort(column: number): void {
    const current = this.tableSort();
    if (!current || current.column !== column) {
      this.tableSort.set({ column, direction: 'asc' });
    } else if (current.direction === 'asc') {
      this.tableSort.set({ column, direction: 'desc' });
    } else {
      this.tableSort.set(null);
    }
  }

  protected ariaSort(column: number): 'ascending' | 'descending' | 'none' {
    const current = this.tableSort();
    if (!current || current.column !== column) return 'none';
    return current.direction === 'asc' ? 'ascending' : 'descending';
  }

  protected sortDirection(column: number): 'asc' | 'desc' | null {
    const current = this.tableSort();
    return current && current.column === column ? current.direction : null;
  }

  protected onSvgError(): void {
    this.svgLoadError.set(true);
  }

  /** Always copies the exact lossless document text. */
  protected copyContent(): void {
    if (!this.clipboard.copy(this.text())) return;
    this.releaseClock ??= this.clock.acquireSecond();
    this.copiedUntil.set(this.clock.second() + COPIED_MS);
  }

  private focusElement(selector: string): void {
    this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  }
}
