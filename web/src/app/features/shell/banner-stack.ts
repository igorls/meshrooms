import { Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { freshRequests, type UnreadCount, type Waiting } from '@domain/browser/unread';
import { LoadFailure } from '../../boot/load-failure';
import { Clock } from '../../platform/clock';
import { Copy } from '../../platform/i18n/copy';
import { PwaService } from '../../platform/pwa.service';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { Button } from '../../ui/button/button';
import { Notice } from '../../ui/notice/notice';

export interface JoinAlertItem {
  readonly roomId: string;
  readonly request: Waiting;
}

export interface BannerRoomRef {
  readonly id: string;
  readonly title: string;
}

export const SUCCESS_NOTICE_DURATION_MS = 6_000;

@Component({
  selector: 'mr-banner-stack',
  imports: [RouterLink, Button, Notice],
  templateUrl: './banner-stack.html',
  styleUrl: './banner-stack.css',
})
export class BannerStack {
  private readonly clock = inject(Clock);
  private readonly copy = inject(Copy);
  private readonly prefs = inject(PrefsStore);
  protected readonly pwa = inject(PwaService);
  protected readonly loadFailure = inject(LoadFailure);

  protected readonly text = this.copy.select('common');
  /** The notifications prompt's own copy: loaded by whoever raises it (state/notify/notify-watch.ts). */
  protected readonly notifyText = this.copy.select('notify');

  readonly isLocal = input<boolean>(false);
  readonly errorMessage = input<string | null>(null);
  readonly canDismissError = input<boolean>(false);
  readonly storageProblem = input<string | null>(null);
  readonly connectionProblem = input<string | null>(null);
  readonly signInRequired = input<boolean>(false);
  readonly openingError = input<boolean>(false);
  readonly upgradeRequired = input<boolean>(false);
  readonly hasStatus = input<boolean>(false);
  readonly busy = input<boolean>(false);
  readonly notice = input<string | null>(null);
  readonly lostRoom = input<boolean>(false);
  readonly counts = input<Readonly<Record<string, UnreadCount>>>({});
  readonly recent = input<readonly BannerRoomRef[]>([]);
  readonly openRoomId = input<string | null>(null);
  /** Something for the person arrived unseen and the browser was never asked: offer notifications, with a press. */
  readonly notifyPrompt = input<boolean>(false);

  readonly dismissError = output();
  readonly dismissNotice = output();
  readonly retryConnection = output();
  readonly turnOnNotifications = output();
  readonly dismissNotifyPrompt = output();

  private readonly joinAlerts = signal<readonly JoinAlertItem[]>([]);
  private readonly noticeDismissed = signal(false);
  private readonly pwaUpdateDismissed = signal(false);
  private noticeRemainingMs = SUCCESS_NOTICE_DURATION_MS;
  private noticeLastTickAt = 0;
  private noticeHovered = false;
  private noticeFocused = false;

  protected readonly activeNotice = computed(() =>
    this.noticeDismissed() ? null : this.notice()
  );

  protected readonly showUpgrade = computed(() => {
    if (this.loadFailure.failed()) return true;
    return this.upgradeRequired() && (this.hasStatus() || !this.connectionProblem());
  });

  protected readonly showPwaUpdate = computed(
    () => !this.showUpgrade() && !this.pwaUpdateDismissed() && this.pwa.updateAvailable()
  );

  protected readonly upgradeDetail = computed(() => {
    const t = this.text().notices;
    if (this.loadFailure.kind() === 'chunk') {
      return t.chunkLoadFailed;
    }
    return this.errorMessage() || this.connectionProblem() || t.updateDetail;
  });

  protected readonly showError = computed(() => !this.showUpgrade() && Boolean(this.errorMessage()));

  protected readonly showRecovery = computed(
    () => !this.showUpgrade() && Boolean(this.connectionProblem()) && this.hasStatus()
  );

  protected readonly recoveryHeading = computed(() => {
    const t = this.text().notices;
    if (this.signInRequired()) return t.signInAgainTitle;
    return this.isLocal() ? t.connectionLocalInterrupted : t.connectionInterrupted;
  });

  protected readonly recoveryHint = computed(() => {
    const t = this.text().notices;
    return this.openingError() ? t.recoveryHintApp : t.recoveryHintLive;
  });

  protected readonly topAlert = computed<JoinAlertItem | null>(() => {
    const list = this.joinAlerts();
    if (list.length === 0) return null;
    const current = list[0];
    const room = this.recent().find(r => r.id === current.roomId);
    return room ? current : null;
  });

  protected readonly topAlertMessage = computed(() => {
    const alert = this.topAlert();
    if (!alert) return '';
    const room = this.recent().find(r => r.id === alert.roomId)?.title ?? '';
    if (!room) return '';
    const t = this.text().notices;
    const req = alert.request;
    if (req.kind === 'agent') {
      return this.copy.format(t.joinAgent, { name: req.name || t.anAgent, room });
    }
    if (req.kind === 'companion') {
      return req.name
        ? this.copy.format(t.joinCompanion, { name: req.name, room })
        : this.copy.format(t.joinCompanionAnon, { room });
    }
    return this.copy.format(t.joinPerson, { name: req.name || t.someone, room });
  });

  protected readonly alertsMoreText = computed(() => {
    const extra = Math.max(0, this.joinAlerts().length - 1);
    if (extra <= 0) return '';
    return this.copy.format(this.text().notices.joinWaitingMore, { n: extra });
  });

  constructor() {
    effect(() => {
      const counts = this.counts();
      const openRoomId = this.openRoomId() ?? '';
      const knownIds = new Set(this.recent().map(r => r.id));
      const seen = new Set(this.prefs.announced());
      const mutableCounts = counts as Record<string, UnreadCount>;

      const added = freshRequests(mutableCounts, seen, openRoomId, knownIds);
      if (added.length > 0) {
        this.prefs.markAnnounced(added.map(item => item.request.id));
      }

      const activeWaitingIds = new Set(
        Object.values(counts).flatMap(c => (c.waiting ?? []).map(w => w.id))
      );

      this.joinAlerts.update(queue => {
        const retained = queue.filter(
          item => item.roomId !== openRoomId && activeWaitingIds.has(item.request.id)
        );
        if (added.length === 0) {
          return retained.length === queue.length ? queue : retained;
        }
        return [...retained, ...added];
      });
    });
    effect(onCleanup => {
      const msg = this.notice();
      this.noticeHovered = false;
      this.noticeFocused = false;
      this.noticeRemainingMs = SUCCESS_NOTICE_DURATION_MS;
      this.noticeLastTickAt = Date.now();
      this.noticeDismissed.set(false);
      if (!msg) return;
      const release = this.clock.acquireSecond();
      onCleanup(release);
    });

    effect(() => {
      const now = this.clock.second();
      untracked(() => {
        if (!this.notice() || this.noticeDismissed()) return;
        if (this.noticeHovered || this.noticeFocused) {
          this.noticeLastTickAt = now;
          return;
        }
        const elapsed = Math.max(0, now - this.noticeLastTickAt);
        this.noticeLastTickAt = now;
        this.noticeRemainingMs -= elapsed;
        if (this.noticeRemainingMs <= 0) {
          this.noticeDismissed.set(true);
          this.dismissNotice.emit();
        }
      });
    });
  }

  protected onNoticeHover(hovered: boolean): void {
    if (hovered === this.noticeHovered) return;
    if (hovered) {
      this.pauseNoticeTimer();
      this.noticeHovered = true;
    } else {
      this.noticeHovered = false;
      this.resumeNoticeTimer();
    }
  }

  protected onNoticeFocus(focused: boolean): void {
    if (focused === this.noticeFocused) return;
    if (focused) {
      this.pauseNoticeTimer();
      this.noticeFocused = true;
    } else {
      this.noticeFocused = false;
      this.resumeNoticeTimer();
    }
  }

  private pauseNoticeTimer(): void {
    if (!this.noticeHovered && !this.noticeFocused) {
      this.noticeRemainingMs = Math.max(
        0,
        this.noticeRemainingMs - Math.max(0, Date.now() - this.noticeLastTickAt)
      );
      this.noticeLastTickAt = Date.now();
    }
  }

  private resumeNoticeTimer(): void {
    if (!this.notice() || this.noticeDismissed()) return;
    if (!this.noticeHovered && !this.noticeFocused) {
      this.noticeLastTickAt = Date.now();
    }
  }

  protected reload(): void {
    this.loadFailure.reload();
  }

  protected applyPwaUpdate(): void {
    this.pwa.applyUpdate();
  }

  protected dismissPwaUpdate(): void {
    this.pwaUpdateDismissed.set(true);
  }

  protected dismissTopAlert(): void {
    const shown = this.topAlert();
    if (!shown) return;
    this.joinAlerts.update(queue => queue.filter(item => item !== shown));
  }
}
