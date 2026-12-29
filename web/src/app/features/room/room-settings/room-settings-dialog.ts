import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  linkedSignal,
  viewChild,
  type Signal,
  type WritableSignal,
} from '@angular/core';
import type { BrowserMember } from '@domain/browser/protocol';
import { DeferError } from '../../../boot/defer-error';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { RoomTones } from '../../../state/prefs/room-tones';
import { RoomStore } from '../../../state/room/room-store';
import { RoomCommands } from '../../../state/rooms/room-commands';
import { Button } from '../../../ui/button/button';
import { DIALOG_DATA, DIALOG_REF, type DialogRef, type DialogService } from '../../../ui/dialog/dialog';
import { Icon } from '../../../ui/icon/icon';
import type { IconName } from '../../../ui/icon/icons';
import { Notice } from '../../../ui/notice/notice';
import { RoomGlyph } from '../../../ui/room-glyph/room-glyph';
import { LocalAgents, type LocalAgentFocusRequest } from '../local-agents/local-agents';
import { PaneCopy } from '../side-pane/shared/shared';
import type { ReplyAuthorLink } from './agent-row';
import { MembersTab } from './members-tab';
import { NotificationLevel } from './notification-level';
import { RoomGeneral } from './room-general';
import { RulesTab } from './rules-tab';
import { YouTab } from './you-tab';

/** The pages of Room settings. */
export type RoomSettingsPage = 'general' | 'members' | 'notifications' | 'rules' | 'you';

/** What was asked for on the way out: the room opens it once this dialog has left, so only one is ever on the page. */
export type RoomSettingsNext =
  | { readonly kind: 'invite'; readonly tab: 'person' | 'agent' }
  | { readonly kind: 'replace'; readonly member: BrowserMember }
  | { readonly kind: 'phone' }
  | { readonly kind: 'audit' }
  | { readonly kind: 'desktop-app' }
  | { readonly kind: 'agent-apps' }
  | { readonly kind: 'task'; readonly key: string }
  | { readonly kind: 'message'; readonly key: string };

export interface RoomSettingsData {
  readonly roomId: string;
  /** The page shown; whoever asks for another one while the dialog is open sets it. */
  readonly page: WritableSignal<RoomSettingsPage>;
  readonly title: Signal<string>;
  readonly selfName: Signal<string>;
  readonly avatarUrls: Signal<Readonly<Record<string, string>>>;
  readonly replyAuthorsByMember: Signal<Readonly<Record<string, readonly ReplyAuthorLink[]>>>;
  readonly offerShare: Signal<boolean>;
  readonly offerHistory: Signal<boolean>;
  /** An agent on this computer whose own controls are asked for. */
  readonly localAgentFocusRequest: WritableSignal<LocalAgentFocusRequest | null>;
}

interface PageItem {
  readonly value: RoomSettingsPage;
  readonly label: string;
  readonly icon: IconName;
}

const TITLE_ID = 'mr-room-settings-title';

/**
 * Opens Room settings over the room. `injector` is the room page's own: the pages read and change the room through its
 * stores. The `pane` and `pairing` copy (and `local` in the desktop app) must be loaded.
 */
export function openRoomSettingsDialog(
  dialogs: DialogService,
  data: RoomSettingsData,
  injector: Injector
): DialogRef<RoomSettingsNext> {
  return dialogs.open<RoomSettingsDialog, RoomSettingsData, RoomSettingsNext>(RoomSettingsDialog, {
    data,
    injector,
    size: 'mesh',
    presentation: 'sheet-compact',
    labelledBy: TITLE_ID,
  });
}

/**
 * Everything about the room that is not its work: its name, its members, its rules, and what this person set for
 * themselves in it. Laid out like the app's own Settings.
 */
@Component({
  selector: 'mr-room-settings-dialog',
  imports: [
    Button,
    DeferError,
    Icon,
    LocalAgents,
    MembersTab,
    Notice,
    NotificationLevel,
    RoomGeneral,
    RoomGlyph,
    RulesTab,
    YouTab,
  ],
  templateUrl: './room-settings-dialog.html',
  styleUrl: './room-settings-dialog.css',
})
export class RoomSettingsDialog {
  private readonly ref = inject<DialogRef<RoomSettingsNext>>(DIALOG_REF);
  protected readonly data = inject<RoomSettingsData>(DIALOG_DATA);
  private readonly plane = inject(DATA_PLANE);
  private readonly roomStore = inject(RoomStore);
  private readonly commands = inject(RoomCommands);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly tones = inject(RoomTones);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly t = inject(PaneCopy).text;
  protected readonly common = inject(Copy).select('common');
  protected readonly titleId = TITLE_ID;
  protected readonly isLocal = this.plane.isLocal;
  protected readonly tone = computed(() => this.tones.tone(this.data.roomId));
  protected readonly membersCount = computed(() => this.roomStore.members().length);

  private readonly pane = viewChild.required<ElementRef<HTMLElement>>('pane');

  protected readonly pages = computed<readonly PageItem[]>(() => {
    const labels = this.t().roomSettings.pages;
    const pages: PageItem[] = [
      { value: 'general', label: labels.general, icon: 'settings' },
      { value: 'members', label: labels.members, icon: 'people' },
    ];
    // A desktop app from before it could notify per room has nothing to set here.
    if (!this.isLocal || this.plane.roomNotifications) {
      pages.push({ value: 'notifications', label: labels.notifications, icon: 'bell' });
    }
    pages.push(
      { value: 'rules', label: labels.rules, icon: 'shield' },
      { value: 'you', label: labels.you, icon: 'person' }
    );
    return pages;
  });

  protected readonly page = computed<PageItem>(() => {
    const pages = this.pages();
    return pages.find(item => item.value === this.data.page()) ?? pages[0];
  });

  protected readonly youShown = linkedSignal<boolean, boolean>({
    source: () => this.page().value === 'you',
    computation: (shown, before) => shown || (before?.value ?? false),
  });

  /** The room's banner is behind this dialog: what a change here answers is said in the dialog, not what was there before. */
  private readonly earlierNotice = this.currentNotice();
  private readonly earlierError = this.currentError();
  protected readonly notice = computed(() => {
    const notice = this.currentNotice();
    return notice === this.earlierNotice ? null : notice;
  });
  protected readonly error = computed(() => {
    const error = this.currentError();
    return error && error !== this.earlierError ? this.errorCopy.messageFor(error) : null;
  });

  constructor() {
    afterNextRender(() => {
      this.focusTab(this.page().value);
    });
  }

  private currentNotice(): string | null {
    return this.roomStore.notice() ?? this.commands.notice();
  }

  private currentError(): unknown {
    return this.roomStore.error() ?? this.commands.error();
  }

  protected dismissFeedback(): void {
    this.roomStore.setNotice(null);
    this.roomStore.setError(null);
    this.commands.clearFeedback();
  }

  protected show(page: RoomSettingsPage): void {
    if (page === this.page().value) return;
    this.pane().nativeElement.scrollTop = 0;
    this.data.page.set(page);
  }

  /** The arrow keys walk the pages, Home and End jump to the ends; the page that takes the focus is shown at once. */
  protected onTabKey(event: KeyboardEvent): void {
    const pages = this.pages();
    const at = pages.indexOf(this.page());
    const last = pages.length - 1;
    const next =
      event.key === 'ArrowDown' || event.key === 'ArrowRight' ? Math.min(last, at + 1)
      : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? Math.max(0, at - 1)
      : event.key === 'Home' ? 0
      : event.key === 'End' ? last
      : -1;
    if (next < 0) return;
    event.preventDefault();
    this.show(pages[next].value);
    this.focusTab(pages[next].value);
  }

  private focusTab(page: RoomSettingsPage): void {
    this.host.nativeElement
      .querySelector<HTMLElement>(`[data-room-settings-tab="${page}"]`)
      ?.focus({ preventScroll: false });
  }

  /** An agent's own controls are on the Members page, further down. */
  protected openSessions(id: string): void {
    this.data.localAgentFocusRequest.set({ id, at: Date.now() });
  }

  protected say(message: string): void {
    this.roomStore.setNotice(message);
  }

  protected leaveFor(next: RoomSettingsNext): void {
    this.ref.close(next);
  }

  protected close(): void {
    this.ref.close();
  }
}
