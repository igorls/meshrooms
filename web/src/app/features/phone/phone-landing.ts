import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { pairingSas } from '@domain/browser/pairing';
import {
  PHONE_TTL_MS,
  askPhoneRooms,
  deviceLabel,
  phoneFinished,
  phoneRoomFrom,
  type PhoneLink,
} from '@domain/browser/phone-pairing';
import { deviceFingerprint } from '@domain/browser/protocol';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Clock } from '../../platform/clock';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { Button } from '../../ui/button/button';
import { Countdown } from '../../ui/countdown/countdown';
import { Notice } from '../../ui/notice/notice';
import { RichText } from '../../ui/rich-text/rich-text';
import { Spinner } from '../../ui/spinner/spinner';
import { WordGrid } from '../../ui/word-grid/word-grid';
import { PhoneCopy } from './phone-copy';
import type { PhoneLandingRoom, PhoneLandingStage } from './phone.model';

const POLL_INTERVAL_MS = 2_500;

@Component({
  selector: 'mr-phone-landing',
  imports: [RouterLink, Button, Countdown, Notice, RichText, Spinner, WordGrid],
  providers: [PhoneCopy],
  templateUrl: './phone-landing.html',
  styleUrl: './phone-landing.css',
})
export class PhoneLanding {
  private readonly doc = inject(DOCUMENT);
  private readonly plane = inject(DATA_PLANE);
  private readonly clock = inject(Clock);
  private readonly phoneCopy = inject(PhoneCopy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly t = this.phoneCopy.text;
  protected readonly common = this.phoneCopy.common;

  readonly link = input.required<PhoneLink | 'invalid'>();
  readonly viaCode = input<boolean>(false);

  readonly leave = output();

  protected readonly stage = signal<PhoneLandingStage>('consent');
  protected readonly rooms = signal<readonly PhoneLandingRoom[]>([]);
  protected readonly phrase = signal('');
  protected readonly deviceKey = signal('');
  protected readonly problem = signal<string | null>(null);
  protected readonly deadline = signal<number>(Date.now() + PHONE_TTL_MS);

  private secret: Uint8Array | undefined;
  private changedAt = Date.now();
  private lastPollAt = 0;
  private stopped = false;

  protected readonly hostName = computed(() => this.doc.location.host);
  protected readonly validLink = computed<PhoneLink | null>(() => {
    const val = this.link();
    return val === 'invalid' ? null : val;
  });

  protected readonly words = computed(() => this.phrase().split(' ').filter(Boolean));
  protected readonly firstJoinedRoom = computed(() =>
    this.rooms().find(r => r.state === 'joined')
  );

  protected readonly consentRoomsText = computed(() => {
    const link = this.validLink();
    if (!link) return '';
    const l = this.t().landing;
    const who = link.name || l.consentWhoYou;
    if (link.rooms.length === 1) {
      return this.phoneCopy.format(l.consentRoomsSingle, { who });
    }
    return this.phoneCopy.format(l.consentRoomsMany, { n: link.rooms.length, who });
  });

  protected readonly keyLabelText = computed(() => {
    const key = this.deviceKey();
    if (!key) return '';
    return this.phoneCopy.format(this.t().landing.keyLabel, { key });
  });

  protected readonly openFirstRoomLabel = computed(() => {
    const first = this.firstJoinedRoom();
    const l = this.t().landing;
    return this.phoneCopy.format(l.openRoom, {
      title: first?.title ?? l.defaultRoom,
    });
  });

  constructor() {
    effect(() => {
      const value = this.link();
      untracked(() => {
        this.dropSecret();
        this.stopped = false;
        this.stage.set('consent');
        this.phrase.set('');
        this.deviceKey.set('');
        this.problem.set(null);
        if (value === 'invalid') {
          this.rooms.set([]);
          return;
        }
        this.secret = value.secret;
        this.deadline.set(Math.min(Date.now() + PHONE_TTL_MS, value.expiresAt ?? Infinity));
        this.rooms.set(value.rooms.map(id => ({ id, state: 'asking' as const })));
      });
    });

    effect(onCleanup => {
      if (this.stage() !== 'waiting') return;
      const release = this.clock.acquireSecond();
      onCleanup(release);
    });

    effect(() => {
      if (this.stage() !== 'waiting') return;
      const now = this.clock.second();
      if (now >= this.deadline()) {
        untracked(() => {
          this.dropSecret();
          const current = this.rooms();
          this.stage.set(
            current.some(r => r.state === 'joined' || r.state === 'host') ? 'done' : 'expired'
          );
        });
        return;
      }
      if (now - this.lastPollAt >= POLL_INTERVAL_MS) {
        this.lastPollAt = now;
        void this.pollWaiting();
      }
    });

    this.destroyRef.onDestroy(() => {
      this.dropSecret();
    });
  }

  protected roomStatusText(room: PhoneLandingRoom, isDone: boolean): string {
    const l = this.t().landing;
    if (isDone && room.state === 'asked') return l.notLinked;
    if (room.state === 'failed' && room.problem) return room.problem;
    return l.roomState[room.state];
  }

  protected async connect(): Promise<void> {
    const link = this.validLink();
    const held = this.secret;
    if (!link || !held || Date.now() >= this.deadline()) {
      this.dropSecret();
      this.stage.set('expired');
      return;
    }

    this.stage.set('asking');
    this.problem.set(null);
    this.changedAt = Date.now();

    try {
      const control = this.plane.control;
      if (!control) {
        throw new Error(this.t().landing.roomState.failed);
      }
      const me = await control.getSelf();
      this.deviceKey.set(deviceFingerprint(me.id));
      this.phrase.set(await pairingSas(held, me.publicKey));

      const ua = this.doc.defaultView?.navigator.userAgent ?? '';
      const touch = this.doc.defaultView?.navigator.maxTouchPoints ?? 0;

      await askPhoneRooms({
        rooms: link.rooms,
        secret: held,
        trustedDevice: link.device,
        publicKey: me.publicKey,
        label: deviceLabel(ua, touch),
        request: (roomId, payload) => this.plane.command(roomId, 'request', payload),
        report: (roomId, state, why) => {
          if (!this.stopped) {
            this.updateRoom(roomId, { state, ...(why ? { problem: why } : {}) });
          }
        },
      });

      if (this.stopped) return;
      this.changedAt = Date.now();
      this.lastPollAt = Date.now();
      this.stage.set('waiting');

      for (const roomId of link.rooms) {
        void this.plane
          .roomInfo(roomId)
          .then(info => {
            if (!this.stopped && info.title) {
              this.updateRoom(roomId, { title: info.title });
            }
          })
          .catch(() => undefined);
      }
    } catch (err) {
      this.problem.set(this.errorCopy.messageFor(err, this.t().landing.roomState.failed));
      this.stage.set('consent');
    }
  }

  protected async cancel(): Promise<void> {
    const asked = this.rooms()
      .filter(r => r.state === 'asked' || r.state === 'host')
      .map(r => r.id);
    this.dropSecret();
    this.leave.emit();
    for (const roomId of asked) {
      try {
        const status = (await this.plane.command(roomId, 'status', {
          session: crypto.randomUUID(),
        })) as { request?: { id: string; state: string; linkedMemberId?: string } };
        if (status.request?.state === 'pending' && !status.request.linkedMemberId) {
          await this.plane.command(roomId, 'cancel', { requestId: status.request.id });
        }
      } catch {
        // Pending join requests expire automatically after ten minutes.
      }
    }
  }

  private async pollWaiting(): Promise<void> {
    const pending = this.rooms().filter(r => r.state === 'asked' || r.state === 'host');
    const l = this.t().landing;
    for (const room of pending) {
      if (this.stopped) return;
      try {
        const status = (await this.plane.command(room.id, 'status', {
          session: crypto.randomUUID(),
        })) as { memberId?: string; request?: { state: string; linkedMemberId?: string } };
        const next = phoneRoomFrom(status, room.state);
        const translatedProblem = this.translatePhoneProblem(next.problem, l);
        if (next.state !== room.state || translatedProblem) {
          this.changedAt = Date.now();
          this.updateRoom(room.id, {
            state: next.state,
            ...(translatedProblem ? { problem: translatedProblem } : {}),
          });
        }
      } catch {
        // Next poll retries cleanly.
      }
    }
    if (
      !this.stopped &&
      phoneFinished(
        this.rooms().map(r => r.state),
        Date.now() - this.changedAt
      )
    ) {
      this.dropSecret();
      this.stage.set('done');
    }
  }

  private translatePhoneProblem(
    raw: string | undefined,
    l: ReturnType<typeof this.t>['landing']
  ): string | undefined {
    if (!raw) return undefined;
    if (raw.includes('withdrew')) return l.withdrawnReason;
    if (raw.includes('declined')) return l.declinedReason;
    if (raw.includes('expired')) return l.expiredReason;
    return raw;
  }

  private updateRoom(roomId: string, patch: Partial<PhoneLandingRoom>): void {
    this.rooms.update(list =>
      list.map(room => (room.id === roomId ? { ...room, ...patch } : room))
    );
  }

  private dropSecret(): void {
    this.stopped = true;
    this.secret?.fill(0);
    this.secret = undefined;
  }
}
