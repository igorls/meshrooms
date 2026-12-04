import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import {
  CANVAS_COLOR_PRESETS,
  type CanvasCardRef,
  type CanvasColorPreset,
  type CanvasObject,
  type CanvasTextSize,
} from '../../../data-plane/canvas-contract';
import { Copy } from '../../../platform/i18n/copy';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { Tooltip } from '../../../ui/tooltip/tooltip';

@Component({
  selector: 'mr-canvas-inspector',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Icon, Tooltip],
  templateUrl: './canvas-inspector.html',
  styleUrl: './canvas-inspector.css',
})
export class CanvasInspector {
  private readonly copy = inject(Copy);
  protected readonly t = this.copy.select('canvas');

  readonly selected = input.required<readonly CanvasObject[]>();

  readonly colorPicked = output<CanvasColorPreset>();
  readonly textSizePicked = output<CanvasTextSize>();
  readonly bringToFront = output();
  readonly sendToBack = output();
  readonly toggleLock = output();
  readonly connectRequested = output<string>();
  readonly deleteRequested = output();
  readonly openCardRef = output<CanvasCardRef>();

  protected readonly colors = CANVAS_COLOR_PRESETS;
  protected readonly primary = computed<CanvasObject | null>(() => this.selected().at(0) ?? null);
  protected readonly allLocked = computed(() => {
    const list = this.selected();
    return list.length > 0 && list.every(o => Boolean(o.locked));
  });
  protected readonly activeColor = computed(() => this.primary()?.color ?? 'neutral');
  protected readonly activeSize = computed<CanvasTextSize>(() => this.primary()?.textSize ?? 'm');

  protected readonly cardOpenLabel = computed(() => {
    const ref = this.primary()?.ref;
    if (!ref) return '';
    const ins = this.t().inspector;
    if (ref.kind === 'task') return ins.openTask;
    if (ref.kind === 'decision') return ins.openDecision;
    if (ref.kind === 'document') return ins.openDocument;
    return ins.openMessage;
  });

  protected colorName(color: CanvasColorPreset): string {
    return this.t().inspector.colors[color];
  }

  protected openPrimaryCard(): void {
    const ref = this.primary()?.ref;
    if (ref) this.openCardRef.emit(ref);
  }

  protected startConnect(): void {
    const p = this.primary();
    if (p && p.kind !== 'connector') this.connectRequested.emit(p.id);
  }
}
