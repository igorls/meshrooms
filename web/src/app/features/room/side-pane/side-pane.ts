import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import type { WorkRef } from '@domain/browser/work-pane';
import { FocusReturn } from '../../../platform/focus-return';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { ThisWork } from '../this-work/this-work';
import { PaneCopy } from './pane-copy';
import { WorkHome } from './work-home';
import { WorkNav } from './work-nav';

export { PaneCopy, type PaneTranslations } from './pane-copy';
export {
  describeTaskHistory,
  formatDecisionSummary,
  formatShortDuration,
  formatTimeLeft,
  toMemberView,
} from './pane-formatters';

/**
 * The Work panel on its first page, and on one task, decision or message. Its sections (Decisions, Tasks, Files,
 * Canvas) are panels of their own at the same place, with the same start to their header (WorkNav).
 */
@Component({
  selector: 'mr-side-pane',
  imports: [Button, Icon, ThisWork, WorkHome, WorkNav],
  templateUrl: './side-pane.html',
  styleUrl: './side-pane.css',
  host: {
    id: 'browser-work',
    role: 'complementary',
    '[attr.aria-label]': 't().work.title',
    '[class.is-detail]': 'detail()',
    '[hidden]': '!isOpen()',
    '(keydown.escape)': 'onEscape($event)',
  },
})
export class SidePane {
  private readonly focusReturn = inject(FocusReturn);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  protected readonly sidePanel = inject(SidePanelStore);

  protected readonly t = inject(PaneCopy).text;

  readonly roomId = input.required<string>();
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});

  readonly showMessage = output<string>();
  readonly openThread = output<string>();
  readonly openRoles = output();

  private readonly headingEl = viewChild<ElementRef<HTMLHeadingElement>>('headingEl');

  protected readonly detail = computed(() => this.sidePanel.kind() === 'work');
  protected readonly isOpen = computed(() => this.detail() || this.sidePanel.kind() === 'home');

  private restoreFocus: (() => void) | null = null;
  private wasOpen = false;

  constructor() {
    effect(() => {
      const open = this.isOpen();
      const detail = this.detail();
      untracked(() => {
        if (open && !this.wasOpen) {
          this.wasOpen = true;
          const opener = this.sidePanel.panel().opener;
          const active = this.doc.activeElement;
          const back = this.focusReturn.capture();
          // It opened with the room: nothing the person pressed opened it, and the header takes the focus when it closes.
          if (this.sidePanel.panel().restored) return;
          this.restoreFocus = () => {
            if (active instanceof HTMLElement && active !== this.doc.body) back();
            else if (opener) this.doc.getElementById(opener)?.focus({ preventScroll: true });
          };
          // One task or decision takes the focus itself; a panel that opened with the room takes none.
          if (!detail) this.focusHeading();
        } else if (!open && this.wasOpen) {
          // Another section took its place in the panel, and takes the focus.
          if (this.sidePanel.isOpen()) this.restoreFocus = null;
          this.returnFocus();
        } else if (open && !detail) {
          // Back from a task or decision to the first page: what had the focus is gone.
          this.focusHeading();
        }
      });
    });

    inject(DestroyRef).onDestroy(() => {
      if (this.wasOpen) this.returnFocus();
    });
  }

  protected select(ref: WorkRef): void {
    this.sidePanel.openWork(
      ref.kind === 'decision' ? { kind: ref.kind, key: ref.key } : { kind: ref.kind, key: ref.id }
    );
  }

  protected dismissPane(): void {
    this.returnFocus();
    this.sidePanel.close();
  }

  protected onEscape(event: Event): void {
    if (!this.isOpen()) return;
    event.stopPropagation();
    this.dismissPane();
  }

  private focusHeading(): void {
    afterNextRender(
      () => {
        if (this.isOpen()) this.headingEl()?.nativeElement.focus({ preventScroll: true });
      },
      { injector: this.injector }
    );
  }

  private returnFocus(): void {
    this.wasOpen = false;
    const restore = this.restoreFocus;
    this.restoreFocus = null;
    restore?.();
  }
}
