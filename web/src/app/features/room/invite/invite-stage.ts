import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  effect,
  inject,
  input,
  viewChild,
} from '@angular/core';
import { LayoutState } from '../../../platform/layout-state';
import type { InviteTab } from './invite.model';

const HEIGHT_DURATION_MS = 340;
const HEIGHT_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

@Component({
  selector: 'mr-invite-stage',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './invite-stage.html',
  styleUrl: './invite-stage.css',
})
export class InviteStage {
  private readonly layout = inject(LayoutState);
  private readonly destroyRef = inject(DestroyRef);

  readonly activeTab = input.required<InviteTab>();
  private readonly stageEl = viewChild<ElementRef<HTMLElement>>('stageEl');

  protected readonly reducedMotion = this.layout.reducedMotion;

  private lastHeight = 0;
  private lastTab: InviteTab | undefined;
  private activeAnimation: Animation | undefined;

  constructor() {
    effect(() => {
      const tab = this.activeTab();
      const stage = this.stageEl()?.nativeElement;
      if (!stage) return;

      const prevHeight = this.lastHeight;
      const nextHeight = this.measureActivePanel(stage);
      const changed = this.lastTab !== undefined && this.lastTab !== tab;
      this.lastTab = tab;
      if (nextHeight > 0) {
        this.lastHeight = nextHeight;
      }

      if (
        changed &&
        prevHeight > 0 &&
        nextHeight > 0 &&
        Math.abs(prevHeight - nextHeight) > 1 &&
        !this.layout.reducedMotion() &&
        typeof stage.animate === 'function'
      ) {
        this.activeAnimation?.cancel();
        this.activeAnimation = stage.animate(
          [{ height: `${String(prevHeight)}px` }, { height: `${String(nextHeight)}px` }],
          { duration: HEIGHT_DURATION_MS, easing: HEIGHT_EASING }
        );
      }
    });

    effect(onCleanup => {
      const stage = this.stageEl()?.nativeElement;
      if (!stage || typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(() => {
        if (this.activeAnimation?.playState === 'running') return;
        const measured = this.measureActivePanel(stage);
        if (measured > 0) {
          this.lastHeight = measured;
        }
      });
      ro.observe(stage);
      onCleanup(() => {
        ro.disconnect();
      });
    });

    this.destroyRef.onDestroy(() => {
      this.activeAnimation?.cancel();
      this.activeAnimation = undefined;
    });
  }

  private measureActivePanel(stage: HTMLElement): number {
    const active = stage.querySelector<HTMLElement>('.mr-invite-stage__panel.is-active');
    return active?.getBoundingClientRect().height ?? stage.getBoundingClientRect().height;
  }
}
