import { Component, ElementRef, computed, inject, input, output, viewChild } from '@angular/core';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { PaneCopy } from '../side-pane/shared/shared';
import { WorkGlyph, type WorkGlyphKind } from './work-glyph';

export interface WorkRowItem {
  readonly workKey: string;
  readonly glyph: WorkGlyphKind;
  readonly title: string;
  readonly metaLead: string;
  readonly at: number | null;
  readonly metaSuffix?: string;
  readonly tag?: string;
  readonly threadCount?: number;
  readonly threadNeedsHuman?: boolean;
}

@Component({
  selector: 'li[mrWorkRow]',
  imports: [WorkGlyph, TimeAgo],
  templateUrl: './work-row.html',
  styleUrl: './work-row.css',
})
export class WorkRow {
  private readonly paneCopy = inject(PaneCopy);
  protected readonly t = this.paneCopy.text;

  readonly item = input.required<WorkRowItem>();
  readonly picked = output<string>();

  private readonly rowBtn = viewChild<ElementRef<HTMLButtonElement>>('rowBtn');

  protected readonly threadAriaLabel = computed(() => {
    const count = this.item().threadCount ?? 0;
    if (count <= 0) return '';
    const base = this.paneCopy.plural(this.t().thisWork.threadRepliesAria, count);
    return this.item().threadNeedsHuman ? `${base}, ${this.t().thisWork.threadNeedsHumanSr}` : base;
  });

  focusButton(): void {
    this.rowBtn()?.nativeElement.focus({ preventScroll: false });
  }
}
