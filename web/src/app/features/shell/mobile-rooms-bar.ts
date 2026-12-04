import { Component, inject, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { UnreadCount } from '@domain/browser/unread';
import { Copy } from '../../platform/i18n/copy';
import { Icon } from '../../ui/icon/icon';
import { Inbox } from './inbox';
import { RoomBadges } from './room-badges';
import { Tooltip } from '../../ui/tooltip/tooltip';

@Component({
  selector: 'mr-mobile-rooms-bar',
  imports: [RouterLink, Icon, Inbox, RoomBadges, Tooltip],
  templateUrl: './mobile-rooms-bar.html',
  styleUrl: './mobile-rooms-bar.css',
})
export class MobileRoomsBar {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('common');

  readonly count = input.required<UnreadCount>();
  /** The desktop app's page: its second entry is this computer's agent apps, not machines to control. */
  readonly isLocal = input<boolean>(false);
  readonly pendingRequests = input<number>(0);
  readonly highRiskRequests = input<boolean>(false);
  /** Create a room was pressed: the shell opens its sheet. */
  readonly createRequested = output();
  readonly requestsRequested = output();

  protected requestCreate(): void {
    this.createRequested.emit();
  }

  protected requestOperatorInbox(): void {
    this.requestsRequested.emit();
  }
}
