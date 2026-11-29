import { Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { UnreadCount } from '@domain/browser/unread';
import { RoomBadges } from '../shell/shell';

export interface RecentRoomRef {
  readonly id: string;
  readonly title: string;
}

@Component({
  selector: 'mr-recent-rooms',
  imports: [RouterLink, RoomBadges],
  templateUrl: './recent-rooms.html',
  styleUrl: './recent-rooms.css',
})
export class RecentRooms {
  readonly rooms = input.required<readonly RecentRoomRef[]>();
  readonly counts = input<Readonly<Record<string, UnreadCount>>>({});
  readonly heading = input<string | null>(null);
  readonly ariaLabel = input<string | null>(null);
}
