import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { Button } from '../../../ui/button/button';
import { Notice } from '../../../ui/notice/notice';
import { Select } from '../../../ui/select/select';
import type { SelectOption } from '../../../ui/select/select.model';
import { PaneCopy } from '../side-pane/shared/shared';

type MessageNotificationLevel = Awaited<
  ReturnType<NonNullable<DataPlane['roomNotifications']>['read']>
>;

@Component({
  selector: 'mr-notification-level',
  imports: [Button, Notice, Select],
  templateUrl: './notification-level.html',
  styleUrl: './notification-level.css',
})
export class NotificationLevel {
  private readonly plane = inject(DATA_PLANE);
  private readonly paneCopy = inject(PaneCopy);
  protected readonly t = this.paneCopy.text;
  protected readonly common = this.paneCopy.common;

  readonly roomId = input.required<string>();
  readonly active = input<boolean>(true);

  protected readonly level = signal<MessageNotificationLevel | null>(null);
  protected readonly pending = signal<MessageNotificationLevel | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly saved = signal(false);

  private requestSeq = 0;

  protected readonly hasApi = computed(() => !!this.plane.roomNotifications);

  protected readonly options = computed<readonly SelectOption<MessageNotificationLevel>[]>(() => {
    const levels = this.t().roomDetails.you.notifyLevels;
    return [
      { value: 'mentions', label: levels.mentions },
      { value: 'all', label: levels.all },
      { value: 'off', label: levels.off },
    ];
  });

  protected readonly currentValue = computed<MessageNotificationLevel | null>(
    () => this.pending() ?? this.level()
  );

  protected readonly placeholderText = computed(() => {
    const you = this.t().roomDetails.you;
    return this.loading() ? you.notifyLoading : you.notifyUnavailable;
  });

  protected readonly selectDisabled = computed(
    () => this.loading() || this.pending() !== null || this.level() === null
  );

  protected readonly statusText = computed(() => {
    const you = this.t().roomDetails.you;
    if (this.loading()) return you.notifyReading;
    if (this.pending() !== null) return you.notifySaving;
    if (this.saved()) return you.notifySaved;
    return '';
  });

  constructor() {
    effect(() => {
      const room = this.roomId();
      const isActive = this.active();
      const api = this.plane.roomNotifications;
      if (!isActive || !room || !api) return;
      void this.load(room);
    });
  }

  protected async load(room = this.roomId()): Promise<void> {
    const api = this.plane.roomNotifications;
    if (!api || !room) return;
    const seq = ++this.requestSeq;
    this.loading.set(true);
    this.error.set(null);
    this.saved.set(false);
    try {
      const answer = await api.read(room);
      if (seq === this.requestSeq) {
        this.level.set(answer);
      }
    } catch (err) {
      if (seq === this.requestSeq) {
        this.error.set(this.paneCopy.errorMessage(err, this.t().roomDetails.you.notifyReadError));
      }
    } finally {
      if (seq === this.requestSeq) {
        this.loading.set(false);
      }
    }
  }

  protected async onSelectChange(next: MessageNotificationLevel | null): Promise<void> {
    const api = this.plane.roomNotifications;
    const room = this.roomId();
    if (!api || !room || !next || next === this.level() || this.pending() !== null) return;
    const seq = ++this.requestSeq;
    this.pending.set(next);
    this.error.set(null);
    this.saved.set(false);
    try {
      const answer = await api.save(room, next);
      if (seq === this.requestSeq) {
        this.level.set(answer);
        this.saved.set(true);
      }
    } catch (err) {
      if (seq === this.requestSeq) {
        this.error.set(this.paneCopy.errorMessage(err, this.t().roomDetails.you.notifySaveError));
      }
    } finally {
      if (seq === this.requestSeq) {
        this.pending.set(null);
      }
    }
  }
}
