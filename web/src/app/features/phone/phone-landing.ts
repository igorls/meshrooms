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
import { confirmDeviceLabel } from '../../state/room/device-listing';
import { Button } from '../../ui/button/button';
import { Countdown } from '../../ui/countdown/countdown';
import { Notice } from '../../ui/notice/notice';
import { RichText } from '../../ui/rich-text/rich-text';
import { Spinner } from '../../ui/spinner/spinner';
import { WordGrid } from '../../ui/word-grid/word-grid';
import { PhoneCopy } from './phone-copy';
import type { PhoneLandingRoom, PhoneLandingStage } from './phone.model';

const POLL_INTERVAL_MS = 2_500;
/**
 * How long a request this phone made waits for a room's host at most, from when this phone asked: the room service lets
 * a join request wait ten minutes. The `expiresAt` a status reports is the service's word, so it only ever shortens this.
 */
export const REQUEST_WAIT_MS = 10 * 60_000;

type PhoneStatusReply = {
  memberId?: string;
  title?: unknown;
  request?: { state: string; linkedMemberId?: string; expiresAt?: unknown };
  roster?: { body?: { devices?: readonly { id: string }[] } };
  delegations?: readonly { body?: { entry?: { id: string } } }[];
};

function isUnconfirmedOnRoster(status: PhoneStatusReply, deviceId: string | undefined): boolean {
  if (!deviceId) return false;
  const devices = status.roster?.body?.devices;
  if (!devices) return false;
  if (devices.some(d => d.id === deviceId)) return false;
  if (status.delegations?.some(d => d.body?.entry?.id === deviceId)) return false;
  return true;
}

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
  private readonly confirmLabel = confirmDeviceLabel();
  /**
   * Linked, never "connected": this page follows no room's roster, so it cannot tell when the host lists the phone. It
   * says what that takes, naming the host's action as the members list does; the room itself shows when it is listed.
   */
  protected readonly connectedBody = computed(() => {
    const l = this.t().landing;
    if (this.alreadyConnected()) {
      return this.phoneCopy.format(l.doneAlreadyConnectedBody, { fingerprint: this.deviceKey() });
    }
    return this.phoneCopy.format(l.doneConnectedBody, { action: this.confirmLabel() });
  });
  protected readonly doneHeading = computed(() => {
    const l = this.t().landing;
    if (!this.firstJoinedRoom()) return l.doneNotConnectedHeading;
    return this.alreadyConnected() ? l.doneAlreadyConnectedHeading : l.doneConnectedHeading;
  });

  readonly link = input.required<PhoneLink | 'invalid'>();
  readonly viaCode = input<boolean>(false);

  readonly leave = output();

  protected readonly stage = signal<PhoneLandingStage>('consent');
  protected readonly rooms = signal<readonly PhoneLandingRoom[]>([]);
  protected readonly phrase = signal('');
  protected readonly deviceKey = signal('');
  protected readonly alreadyConnected = signal(false);
  protected readonly problem = signal<string | null>(null);
  protected readonly deadline = signal<number>(Date.now() + PHONE_TTL_MS);
  /** When this phone asked the rooms (Connect): the start of its requests' own lifetime. */
  private readonly askedAt = signal<number>(Date.now());

  private secret: Uint8Array | undefined;
  private selfDeviceId: string | undefined;
  private readonly publishedKeyRooms = new Set<string>();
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
  /**
   * The computer's part is done and a room's host still has to admit this phone: the page says so and keeps checking,
   * until the request expires.
   */
  protected readonly hostWait = computed(() => {
    const states = this.rooms().map(r => r.state);
    return states.includes('host') && !states.includes('asked') && !states.includes('asking');
  });
  /**
   * How long this page keeps checking: the code's own lifetime for the computer to link, and, for a request it linked
   * that waits for the room's host, that request's own lifetime (the room service lets it wait longer than the code).
   */
  protected readonly waitUntil = computed(() => {
    const deadline = this.deadline(), cap = this.askedAt() + REQUEST_WAIT_MS;
    const host = this.rooms().filter(r => r.state === 'host');
    return host.reduce((until, r) => Math.max(until, Math.min(r.expiresAt ?? deadline, cap)), deadline);
  });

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
        this.stop();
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
      // The code is spent: nothing more needs its secret, though a request waiting for a host is still checked.
      if (now >= this.deadline()) untracked(() => { this.dropSecret(); });
      if (now >= this.waitUntil()) {
        untracked(() => {
          this.stopped = true;
          // A request still waiting for its host now has expired with it.
          const expired = this.t().landing.expiredReason;
          const reached = this.rooms().some(r => r.state === 'joined' || r.state === 'host');
          this.rooms.update(list => list.map(r => (r.state === 'host' ? { ...r, state: 'failed' as const, problem: expired } : r)));
          this.stage.set(reached ? 'done' : 'expired');
        });
        return;
      }
      if (now - this.lastPollAt >= POLL_INTERVAL_MS) {
        this.lastPollAt = now;
        void this.pollWaiting();
      }
    });

    this.destroyRef.onDestroy(() => {
      this.stop();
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
    this.askedAt.set(Date.now());

    try {
      const control = this.plane.control;
      if (!control) {
        throw new Error(this.t().landing.roomState.failed);
      }
      const me = await control.getSelf();
      this.selfDeviceId = me.id;
      this.deviceKey.set(deviceFingerprint(me.id));
      this.phrase.set(await pairingSas(held, me.publicKey));

      // A room that has this phone already (a host admitted it before this page loaded again): nothing more to ask there.
      const already = new Set<string>();
      for (const roomId of link.rooms) {
        const status = await this.status(roomId).catch(() => undefined);
        if (status?.memberId) {
          already.add(roomId);
          this.ensureEncKeyPublished(roomId);
          // Open is offered once the room is kept here AND the phone is not waiting for host confirmation on the roster.
          const unconfirmed = isUnconfirmedOnRoster(status, me.id);
          this.updateRoom(roomId, { state: !unconfirmed && await this.listed(roomId, status) ? 'joined' : 'host' });
        }
      }
      if (this.stopped) return;
      if (already.size === link.rooms.length && this.rooms().every(r => r.state === 'joined')) {
        this.alreadyConnected.set(true);
      }

      const ua = this.doc.defaultView?.navigator.userAgent ?? '';
      const touch = this.doc.defaultView?.navigator.maxTouchPoints ?? 0;

      await askPhoneRooms({
        rooms: link.rooms.filter(id => !already.has(id)),
        secret: held,
        trustedDevice: link.device,
        publicKey: me.publicKey,
        label: deviceLabel(ua, touch),
        request: (roomId, payload) => this.plane.command(roomId, 'request', payload),
        // A failed request is said in this page's language: by its error code where there is a string for it, and
        // otherwise in general words, never the English the error carries.
        report: (roomId, state, _why, code) => {
          if (!this.stopped) {
            this.updateRoom(roomId, { state, ...(state === 'failed' ? { problem: this.errorCopy.forCode(code, this.t().landing.requestFailed) } : {}) });
          }
        },
      });

      if (this.halted()) return;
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
    this.stop();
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
        const status = await this.status(room.id);
        if (this.halted()) return;
        const next = phoneRoomFrom(status, room.state);
        if (status.memberId) this.ensureEncKeyPublished(room.id);
        if (next.state === 'joined' && isUnconfirmedOnRoster(status, this.selfDeviceId)) {
          if (room.state !== 'host') {
            this.changedAt = Date.now();
            this.updateRoom(room.id, { state: 'host' });
          }
          continue;
        }
        // Admitted: Open is offered only once the room is kept here, so a reload from then on still offers it. If keeping
        // it failed, the room stays as it was, and the next check tries again.
        if (next.state === 'joined' && !await this.listed(room.id, status)) continue;
        if (this.halted()) return;
        const translatedProblem = this.translatePhoneProblem(next.problem, l);
        const expiresAt = typeof status.request?.expiresAt === 'number' ? status.request.expiresAt : undefined;
        if (next.state !== room.state || translatedProblem) this.changedAt = Date.now();
        this.updateRoom(room.id, {
          state: next.state,
          ...(translatedProblem ? { problem: translatedProblem } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        });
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
      this.stop();
      this.stage.set('done');
    }
  }

  private async status(roomId: string): Promise<PhoneStatusReply> {
    return this.plane.command(roomId, 'status', { session: crypto.randomUUID() });
  }

  /**
   * Publishes this phone's encryption key and capability as soon as the room service admits it, so the host's
   * "Confirm their device" or the PC's delegation cert can immediately list this phone on the signed roster.
   */
  private ensureEncKeyPublished(roomId: string): void {
    if (this.publishedKeyRooms.has(roomId)) return;
    this.publishedKeyRooms.add(roomId);
    void this.plane.command(roomId, 'profile', { publishEncKey: true }).catch(() => {
      this.publishedKeyRooms.delete(roomId);
    });
  }

  /**
   * A room that admitted this phone joins the rooms this device lists, as a room it opened would, so a reload before
   * Open still offers it (in Recents). Only the room is kept, when the status just had names this device a member:
   * never the code's secret or the bind key. A request still waiting, declined or expired lists nothing. Whether the
   * stored list holds the room now; false when keeping it failed. A plane with no such list (the desktop page) has
   * nothing to keep.
   */
  private async listed(roomId: string, status: { memberId?: string; title?: unknown }): Promise<boolean> {
    if (!this.plane.rememberJoined) return true;
    return this.plane.rememberJoined(roomId, status).catch(() => false);
  }

  /** Whether checking stopped; a call, so a check after an await is not taken as one made before it. */
  private halted(): boolean {
    return this.stopped;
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

  /** The code's secret, zeroed once nothing needs it (the words are made from it at Connect). */
  private dropSecret(): void {
    this.secret?.fill(0);
    this.secret = undefined;
  }

  /** Stops checking, and drops the secret. */
  private stop(): void {
    this.stopped = true;
    this.dropSecret();
  }
}
