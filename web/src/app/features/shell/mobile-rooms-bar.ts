import { Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { TranslationService } from '@angular-translation-service/core';
import type { UnreadCount } from '@domain/browser/unread';
import { Copy } from '../../platform/i18n/copy';
import { OperatorRequestsStore } from '../../state/rooms/operator-requests-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { DialogService } from '../../ui/dialog/dialog';
import { Icon } from '../../ui/icon/icon';
import { Inbox } from './inbox';
import { RoomBadges } from './room-badges';

/**
 * The phone's tab bar: Rooms, Needs you, Requests and Devices (and, on the desktop app's page, Agent apps) along the
 * bottom edge. The shell draws it under the rooms page; Devices and Agent apps, which stand outside the shell, draw
 * their own, and there it counts and opens Requests by itself (`standalone`).
 */
@Component({
  selector: 'mr-mobile-rooms-bar',
  imports: [RouterLink, Icon, Inbox, RoomBadges],
  templateUrl: './mobile-rooms-bar.html',
  styleUrl: './mobile-rooms-bar.css',
})
export class MobileRoomsBar {
  private readonly copy = inject(Copy);
  private readonly i18n = inject(TranslationService);
  private readonly dialogs = inject(DialogService);
  private readonly rooms = inject(RoomsStore);
  private readonly operatorRequests = inject(OperatorRequestsStore);
  protected readonly text = this.copy.select('common');

  /** What waits in the person's rooms, when the page already worked it out; the bar counts it otherwise. */
  readonly count = input<UnreadCount | undefined>(undefined);
  /** The desktop app's page: it has this computer's agent apps as well. */
  readonly isLocal = input<boolean>(false);
  readonly pendingRequests = input<number | undefined>(undefined);
  readonly highRiskRequests = input<boolean | undefined>(undefined);
  /** Outside the shell nobody listens for `requestsRequested`: the bar opens Requests itself. */
  readonly standalone = input<boolean>(false);
  readonly requestsRequested = output();

  /** Requests is on its way or open: a second press opens nothing more. */
  private opening = false;

  /** The page being shown, as its path: the tab for it is marked. */
  protected readonly page = signal('');

  constructor() {
    const router = inject(Router, { optional: true });
    if (!router) return;
    const read = (): void => {
      this.page.set(router.url.split(/[?#]/)[0]);
    };
    read();
    // The router's own path is read after each of its events: it changes once a navigation has ended.
    const sub = router.events.subscribe(read);
    inject(DestroyRef).onDestroy(() => {
      sub.unsubscribe();
    });
  }

  protected readonly summary = computed<UnreadCount>(() => {
    const given = this.count();
    if (given) return given;
    const waiting = Object.values(this.rooms.counts()).flatMap(entry => entry.waiting ?? []);
    return { unread: this.rooms.otherUnread(), mentions: this.rooms.otherMentions(), waiting };
  });

  protected readonly pending = computed(() => this.pendingRequests() ?? this.operatorRequests.pendingCount());
  protected readonly highRisk = computed(
    () => this.highRiskRequests() ?? this.operatorRequests.hasHighRiskPending()
  );

  protected requestOperatorInbox(): void {
    if (!this.standalone()) {
      this.requestsRequested.emit();
      return;
    }
    if (this.opening) return;
    this.opening = true;
    void Promise.all([
      this.i18n.ensureNamespaces(['requests']),
      import('../operator-requests/operator-requests-dialog'),
    ])
      .then(([, { openOperatorRequestsInboxDialog }]) => openOperatorRequestsInboxDialog(this.dialogs, {}).afterClosed())
      .catch(() => undefined)
      .then(() => {
        this.opening = false;
      });
  }
}
