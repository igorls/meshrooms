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
  host: {
    '(pointerdown)': 'arm()',
    '(keydown)': 'arm()',
  },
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
  /**
   * Growth inside a panel eases only once the person has acted in the dialog (switched a tab, pressed or typed):
   * the panels settling as the dialog first renders take their height at once.
   */
  private armed = false;

  constructor() {
    effect(() => {
      const tab = this.activeTab();
      const stage = this.stageEl()?.nativeElement;
      if (!stage) return;

      const prevHeight = this.lastHeight;
      const nextHeight = this.measureActivePanel(stage);
      const changed = this.lastTab !== undefined && this.lastTab !== tab;
      this.lastTab = tab;
      if (changed) this.armed = true;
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
        if (measured <= 0) return;
        const previous = this.lastHeight;
        this.lastHeight = measured;
        // A panel grew past the others (a prompt was made): ease to the new height instead of jumping.
        if (
          this.armed &&
          previous > 0 &&
          Math.abs(previous - measured) > 1 &&
          !this.layout.reducedMotion() &&
          typeof stage.animate === 'function'
        ) {
          // Not observed while it eases, or the observer would see its own animation as a loop.
          ro.unobserve(stage);
          const easing = stage.animate(
            [{ height: `${String(previous)}px` }, { height: `${String(measured)}px` }],
            { duration: HEIGHT_DURATION_MS, easing: HEIGHT_EASING }
          );
          this.activeAnimation = easing;
          const resume = (): void => {
            ro.observe(stage);
          };
          easing.onfinish = resume;
          easing.oncancel = resume;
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

  protected arm(): void {
    this.armed = true;
  }

  private measureActivePanel(stage: HTMLElement): number {
    const active = stage.querySelector<HTMLElement>('.mr-invite-stage__panel.is-active');
    // The laid-out height, not the painted one: the dialog's entrance scales the panel while this first measures it.
    return active?.offsetHeight ?? stage.offsetHeight;
  }
}
