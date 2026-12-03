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
  viewChild,
} from '@angular/core';
import type { DetailsTab } from '@domain/browser/work-stream';
import type { WorkRef } from '@domain/browser/work-pane';
import { FocusReturn } from '../../../platform/focus-return';
import { SidePanelStore, type SelectedWorkRef } from '../../../state/prefs/side-panel-store';
import { RoomStore } from '../../../state/room/room-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import {
  RoomDetails,
  type ReplyAuthorLink,
  type SharedMessageSource,
} from '../room-details/room-details';
import { ThisWork } from '../this-work/this-work';
import { PaneSwitch, type SidePaneTab } from './pane-switch';
import { PaneCopy } from './shared/shared';

export { PaneCopy, type PaneTranslations } from './pane-copy';
export {
  describeTaskHistory,
  formatDecisionSummary,
  formatShortDuration,
  formatTimeLeft,
  toMemberView,
} from './pane-formatters';
export { PaneSwitch, type SidePaneTab } from './pane-switch';

@Component({
  selector: 'mr-side-pane',
  imports: [Button, Icon, PaneSwitch, RoomDetails, ThisWork],
  templateUrl: './side-pane.html',
  styleUrl: './side-pane.css',
  host: {
    id: 'browser-room-details',
    role: 'complementary',
    '[attr.aria-label]': 'heading()',
    '[hidden]': '!isOpen()',
    '(keydown.escape)': 'onEscape($event)',
  },
})
export class SidePane {
  private readonly paneCopy = inject(PaneCopy);
  private readonly focusReturn = inject(FocusReturn);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly sidePanel = inject(SidePanelStore, { optional: true });
  private readonly roomStore = inject(RoomStore, { optional: true });

  protected readonly t = this.paneCopy.text;

  readonly openOverride = input<boolean | undefined>(undefined);
  readonly paneTabOverride = input<SidePaneTab | undefined>(undefined);
  readonly selectedWorkOverride = input<SelectedWorkRef | undefined>(undefined);
  readonly detailsTabOverride = input<DetailsTab | undefined>(undefined);
  readonly coveringOverride = input<boolean | undefined>(undefined);
  readonly needsYouOverride = input<number | undefined>(undefined);
  readonly roomIdInput = input<string | undefined>(undefined);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly replyAuthorsByMember = input<Readonly<Record<string, readonly ReplyAuthorLink[]>>>({});
  readonly sharedMessagesOverride = input<readonly SharedMessageSource[] | null>(null);

  readonly dismiss = output();
  readonly paneTabChanged = output<SidePaneTab>();
  readonly inviteRequested = output();
  readonly connectAgent = output();
  readonly connectPhone = output();
  readonly desktopPairingActiveChange = output<boolean>();
  readonly workSelected = output<WorkRef | undefined>();
  readonly openBoard = output<string | undefined>();
  readonly openTask = output<string>();
  readonly showMessage = output<string>();
  readonly openSessions = output<string>();
  readonly openAudit = output();
  readonly notice = output<string>();

  private readonly headingEl = viewChild<ElementRef<HTMLHeadingElement>>('headingEl');

  protected readonly isOpen = computed(() => {
    const explicit = this.openOverride();
    if (explicit !== undefined) return explicit;
    const kind = this.sidePanel?.kind() ?? 'none';
    return kind === 'work' || kind === 'details';
  });

  protected readonly activePaneTab = computed<SidePaneTab>(() => {
    const explicit = this.paneTabOverride();
    if (explicit !== undefined) return explicit;
    return this.sidePanel?.kind() === 'details' ? 'room' : 'work';
  });

  protected readonly admitted = computed(() => this.roomStore?.admitted() ?? true);

  protected readonly heading = computed(() =>
    this.activePaneTab() === 'work'
      ? this.t().sidePane.thisWorkTab
      : this.t().sidePane.roomDetailsTab
  );

  protected readonly closeLabel = computed(() =>
    this.activePaneTab() === 'work'
      ? this.t().sidePane.closeThisWork
      : this.t().sidePane.closeRoomDetails
  );

  private restoreFocus: (() => void) | null = null;
  private capturedOpenerId: string | undefined;
  private wasOpen = false;

  constructor() {
    effect(() => {
      const open = this.isOpen();
      const tab = this.activePaneTab();
      const hasSelectedWork = !!(
        this.selectedWorkOverride() ?? this.sidePanel?.panel().selectedWork
      );
      if (open && !this.wasOpen) {
        this.wasOpen = true;
        this.capturedOpenerId = this.sidePanel?.panel().opener;
        const activeBeforeOpen = this.doc.activeElement;
        const hadMeaningfulActive =
          activeBeforeOpen instanceof HTMLElement && activeBeforeOpen !== this.doc.body;
        const captureFn = this.focusReturn.capture();
        this.restoreFocus = () => {
          if (hadMeaningfulActive) {
            captureFn();
            return;
          }
          if (this.capturedOpenerId) {
            this.doc.getElementById(this.capturedOpenerId)?.focus({ preventScroll: true });
          }
        };

        if (!(tab === 'work' && hasSelectedWork)) {
          afterNextRender(
            () => {
              if (this.isOpen()) {
                this.headingEl()?.nativeElement.focus({ preventScroll: true });
              }
            },
            { injector: this.injector }
          );
        }
      } else if (!open && this.wasOpen) {
        this.wasOpen = false;
        this.restoreOpenerFocus();
      }
    });

    this.destroyRef.onDestroy(() => {
      if (this.wasOpen) {
        this.wasOpen = false;
        this.restoreOpenerFocus();
      }
    });
  }

  protected onPaneTabChange(next: SidePaneTab): void {
    this.paneTabChanged.emit(next);
    if (this.paneTabOverride() === undefined && this.sidePanel) {
      if (next === 'work') {
        this.sidePanel.openWork(
          this.sidePanel.panel().selectedWork,
          this.sidePanel.panel().opener
        );
      } else {
        this.sidePanel.openDetails(
          this.sidePanel.panel().tab ?? 'members',
          this.sidePanel.panel().opener
        );
      }
    }
  }

  protected dismissPane(): void {
    this.wasOpen = false;
    this.restoreOpenerFocus();
    if (this.openOverride() === undefined) {
      this.sidePanel?.close();
    }
    this.dismiss.emit();
  }

  protected onEscape(event: Event): void {
    if (!this.isOpen()) return;
    event.stopPropagation();
    this.dismissPane();
  }

  protected onRoomTaskOpen(taskId: string): void {
    this.openTask.emit(taskId);
    if (this.paneTabOverride() === undefined && this.sidePanel) {
      this.sidePanel.openWork(
        { kind: 'task', key: taskId },
        this.sidePanel.panel().opener
      );
    }
  }

  private restoreOpenerFocus(): void {
    const restore = this.restoreFocus;
    this.restoreFocus = null;
    this.capturedOpenerId = undefined;
    restore?.();
  }
}
