import { Component, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { UnreadCount } from '@domain/browser/unread';
import { Copy } from '../../platform/i18n/copy';
import { RoomBadges } from './room-badges';

@Component({
  selector: 'mr-mobile-rooms-bar',
  imports: [RouterLink, RoomBadges],
  templateUrl: './mobile-rooms-bar.html',
  styleUrl: './mobile-rooms-bar.css',
})
export class MobileRoomsBar {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('common');

  readonly count = input.required<UnreadCount>();
}
