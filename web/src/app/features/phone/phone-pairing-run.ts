import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { errorCodeOf, linkedInClosedRoom } from '@domain/browser/errors';
import { OFFER_MAX_ROOMS, newOfferCode, newSecret } from '@domain/browser/pairing';
import {
  PHONE_MAX_ROOMS,
  PHONE_TTL_MS,
  cancelOffer,
  fileOffer,
  linkPhoneRooms,
  phoneKeys,
  phoneUrl,
  previewPhone,
  revokePhoneRooms,
  type LinkProblem,
  type PairCommander,
  type PairLinker,
} from '@domain/browser/phone-pairing';
import { PAIRING_NOT_FOUND } from '@domain/browser/protocol';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Clock } from '../../platform/clock';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { Visibility } from '../../platform/visibility';
import type { DeviceListing } from '../../state/room/device-listing';
import { PhoneCopy } from './phone-copy';
import type {
  PhoneAsking,
  PhonePairingMode,
  PhonePairingRoomResult,
  PhonePairingRunState,
  RecentRoom,
} from './phone.model';

interface HeldSecret {
  readonly secret: Uint8Array;
  /** The link secret the room service sees, and the bind key that stays here (phone-pairing.ts phoneKeys), made from the secret. */
  readonly keys: Promise<{ readonly link: string; readonly bind: string }>;
  stopped: boolean;
  readonly rooms: readonly string[];
  readonly code?: string;
}

@Injectable()
export class PhonePairingRun {
  private readonly plane = inject(DATA_PLANE);
  private readonly clock = inject(Clock);
  private readonly visibility = inject(Visibility);
  private readonly phoneCopy = inject(PhoneCopy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly destroyRef = inject(DestroyRef);

  private readonly _run = signal<PhonePairingRunState | null>(null);
  private readonly _active = signal(false);
  private readonly _rooms = signal<readonly RecentRoom[]>([]);
  private readonly _name = signal('');
  private readonly _device = signal<string | undefined>(undefined);
  private readonly _asking = signal<PhoneAsking | undefined>(undefined);

  readonly run = this._run.asReadonly();
  readonly pending = computed(() => {
    const r = this._run();
    return !!r && (r.stage === 'qr' || r.stage === 'confirm' || r.stage === 'linking');
  });

  readonly qrUrl = computed(() => {
    const r = this._run();
    const dev = this._device();
    if (
      !r ||
      r.mode !== 'qr' ||
      !this.held ||
      !dev ||
      (r.stage !== 'qr' && r.stage !== 'confirm') ||
      r.chosen.length === 0
    ) {
      return '';
    }
    // Where the rooms are: this page on the hosted site, the room service in the app (whose page is on 127.0.0.1).
    const origin = this.plane.roomOrigin(r.chosen[0]);
    return phoneUrl(origin, {
      secret: this.held.secret,
      device: dev,
      name: this._name(),
      rooms: [...r.chosen],
    });
  });

  private held: HeldSecret | undefined;
  private customLink: PairLinker | undefined;
  private customCommand: PairCommander | undefined;
  private autoLookedKey = '';
  private onNoticeCb: ((text: string) => void) | undefined;
  /** Where a linked phone stands in a room (device-listing.ts), from the room open on this device. */
  private listing: ((roomId: string, device: string | undefined) => DeviceListing) | undefined;

  constructor() {
    // Only generate a code once the phone tab becomes active, keeping an empty layout until then (9126511).
    effect(() => {
      const active = this._active();
      const device = this._device();
      const rooms = this._rooms();
      if (!active || !device || rooms.length === 0) return;

      const current = untracked(() => this._run());
      if (!current || current.stage === 'done' || current.stage === 'expired') {
        void this.start(current?.mode ?? 'qr');
      }
    });

    // Tick the second clock while a code is pending so expiry fires reliably even if user visits another tab.
    effect(onCleanup => {
      if (!this.pending() || !this.visibility.visible()) return;
      const release = this.clock.acquireSecond();
      onCleanup(release);
    });

    effect(() => {
      const r = this._run();
      if (!r || (r.stage !== 'qr' && r.stage !== 'confirm')) return;
      const now = this.clock.second();
      if (now >= r.expiresAt) {
        untracked(() => {
          this.release();
          this._run.set({ ...r, stage: 'expired' });
        });
      }
    });

    // Automatically preview words when a companion device asks in the current room.
    effect(() => {
      const asking = this._asking();
      const r = this._run();
      if (!asking || !r || r.stage !== 'qr' || r.looking || r.filing || !this.held) return;
      const key = `${String(r.createdAt)}:${asking.fingerprint}`;
      if (this.autoLookedKey === key) return;
      this.autoLookedKey = key;
      untracked(() => {
        void this.showWords(true);
      });
    });

    this.destroyRef.onDestroy(() => {
      this.release();
    });
  }

  configure(options: {
    readonly active: boolean;
    readonly rooms: readonly RecentRoom[];
    readonly name: string;
    readonly device?: string;
    readonly asking?: PhoneAsking;
    readonly link?: PairLinker;
    readonly command?: PairCommander;
    readonly onNotice?: (text: string) => void;
    readonly listing?: (roomId: string, device: string | undefined) => DeviceListing;
  }): void {
    this._active.set(options.active);
    // One phone link names one room service: in the app, rooms on another service than the first are left out.
    const origin = options.rooms[0] ? this.plane.roomOrigin(options.rooms[0].id) : '';
    const rooms = options.rooms.filter(r => this.plane.roomOrigin(r.id) === origin);
    this._rooms.set(rooms.length === options.rooms.length ? options.rooms : rooms);
    this._name.set(options.name);
    this._device.set(options.device);
    this._asking.set(options.asking);
    this.customLink = options.link;
    this.customCommand = options.command;
    this.onNoticeCb = options.onNotice;
    this.listing = options.listing;
  }

  release(withdraw?: readonly string[]): void {
    const h = this.held;
    if (!h) return;
    this.held = undefined;
    h.stopped = true;
    const toWithdraw = withdraw ?? h.rooms;
    // Zero the secret immediately upon release so no key material lingers in heap.
    h.secret.fill(0);

    const linkFn = this.resolveLink();
    const cmdFn = this.resolveCommand();
    if (toWithdraw.length > 0) {
      void h.keys.then(keys => revokePhoneRooms({ rooms: [...toWithdraw], secret: keys.link, link: linkFn }), () => {});
    }
    if (h.code && h.rooms.length > 0) {
      void cancelOffer({ code: h.code, roomId: h.rooms[0], command: cmdFn });
    }
    if (h.code) void import('@domain/browser/pairing-offer').then(m => { m.forgetOfferKeys(); }, () => {});
  }

  async start(
    mode: PhonePairingMode = 'qr',
    keep?: readonly string[],
    problem?: string
  ): Promise<void> {
    this.release();
    const device = this._device();
    const rooms = this._rooms();
    if (!device || rooms.length === 0) return;

    const at = Date.now();
    const cap = mode === 'code' ? OFFER_MAX_ROOMS : PHONE_MAX_ROOMS;
    const shown = rooms.slice(0, PHONE_MAX_ROOMS);
    const chosen = (keep?.length ? shown.filter(r => keep.includes(r.id)) : shown)
      .slice(0, cap)
      .map(r => r.id);

    if (mode === 'qr') {
      const secret = newSecret();
      // The keys are made from a copy taken now (WebCrypto copies key bytes on import), so the secret can be wiped any time.
      this.held = { secret, keys: phoneKeys(secret), stopped: false, rooms: chosen };
      this._run.set({
        mode,
        createdAt: at,
        expiresAt: at + PHONE_TTL_MS,
        stage: 'qr',
        chosen,
        shown,
        looking: false,
        filing: false,
        results: {},
        copied: false,
        ...(problem ? { problem } : {}),
      });
      return;
    }

    const code = newOfferCode();
    const { secret } = await (await import('@domain/browser/pairing-offer')).offerKeys(code);
    const mine: HeldSecret = { secret, keys: phoneKeys(secret), stopped: false, rooms: chosen, code };
    this.held = mine;
    this._run.set({
      mode,
      code,
      createdAt: at,
      expiresAt: at + PHONE_TTL_MS,
      stage: 'qr',
      chosen,
      shown,
      looking: false,
      filing: true,
      results: {},
      copied: false,
    });

    try {
      await fileOffer({ code, rooms: chosen, command: this.resolveCommand() });
      if (!mine.stopped) {
        this._run.update(cur =>
          cur && cur.createdAt === at ? { ...cur, filing: false } : cur
        );
      }
    } catch (error) {
      if (this.held === mine) {
        this.release([]);
        this._run.set(null);
      }
      const p = this.phoneCopy.text().phone;
      const reason = this.errorCopy.messageFor(error, p.retryReason);
      await this.start('qr', chosen, this.phoneCopy.format(p.typedCodeError, { reason }));
    }
  }

  async showWords(quiet = false): Promise<void> {
    const mine = this.held;
    const r = this._run();
    if (!mine || !r || r.stage !== 'qr' || r.looking || r.filing) return;

    const at = r.createdAt;
    this._run.update(cur =>
      cur && cur.createdAt === at ? { ...cur, looking: true, problem: undefined } : cur
    );

    const p = this.phoneCopy.text().phone;
    try {
      const seen = await previewPhone({
        rooms: [...r.chosen],
        secret: mine.secret,
        link: this.resolveLink(),
      });
      if (mine.stopped) return;

      this._run.update(cur => {
        if (!cur || cur.createdAt !== at || cur.stage !== 'qr') return cur;
        if (seen) {
          return { ...cur, looking: false, stage: 'confirm', seen };
        }
        if (quiet) {
          return { ...cur, looking: false };
        }
        return {
          ...cur,
          looking: false,
          problem: cur.mode === 'code' ? p.notAskedCode : p.notAskedQr,
        };
      });
    } catch (error) {
      if (mine.stopped) return;
      const err = error as LinkProblem;
      if (err.status === 409) {
        this.release();
        this._run.update(cur =>
          cur ? { ...cur, looking: false, stage: 'expired', failure: p.twoDevicesError } : cur
        );
        return;
      }
      this._run.update(cur => {
        if (!cur || cur.createdAt !== at) return cur;
        if (quiet) return { ...cur, looking: false };
        const isRateLimit =
          err.status === 429 &&
          (!err.code || err.code === 'too-many-link-failures' || err.code === 'rate-limited');
        const msg = isRateLimit
          ? p.tooManyTries
          : this.pairingErrorMessage(error, p.checkPhoneError);
        return { ...cur, looking: false, problem: msg };
      });
    }
  }

  async confirm(): Promise<void> {
    const mine = this.held;
    const r = this._run();
    if (!mine || !r) return;

    if (Date.now() >= r.expiresAt) {
      this.release();
      this._run.set({ ...r, stage: 'expired' });
      return;
    }

    const chosen = [...r.chosen];
    const initialResults: Record<string, PhonePairingRoomResult> = Object.fromEntries(
      chosen.map(id => [id, { state: 'waiting' }])
    );
    this._run.set({
      ...r,
      stage: 'linking',
      problem: undefined,
      results: initialResults,
    });

    const p = this.phoneCopy.text().phone;
    const baseLink = this.resolveLink();
    // The key whose words the person just compared rules out any other key; the phone counts as checked by this device
    // only when its proof under the bind key checks out for the key linked (source.ts, server/local-api.ts).
    const expectKey = r.seen?.publicKey;
    const { link: linkSecret, bind: bindKey } = await mine.keys;
    const roomErrors = new Map<string, string>();
    // The phone each room linked, and the rooms it was linked in with nothing here to vouch for it (link-check.ts: the
    // room is not open on this device), which the host then confirms by hand.
    const devices = new Map<string, string>();
    const byHand = new Set<string>();
    const done = await linkPhoneRooms({
      rooms: chosen,
      secret: linkSecret,
      stopped: () => mine.stopped,
      link: async (roomId, secret) => {
        try {
          const answer = await baseLink(roomId, secret, { bindKey, ...(expectKey ? { expectKey } : {}) });
          const linked = (answer as { linked?: { id?: unknown } } | undefined)?.linked?.id;
          if (typeof linked === 'string') devices.set(roomId, linked);
          return answer;
        } catch (error) {
          // Linked, its proof checked on this device, in a room not open here: only link-check.ts makes this error, and
          // no error from the room service is one, whatever its code.
          if (linkedInClosedRoom(error)) {
            // No device id: only a verified answer names the device (link-check.ts), and the preview's is the service's word.
            byHand.add(roomId);
            return { admitted: true };
          }
          if ((error as LinkProblem).code !== PAIRING_NOT_FOUND) {
            roomErrors.set(roomId, this.pairingErrorMessage(error));
          }
          throw error;
        }
      },
      report: (id, state, problem) => {
        if (mine.stopped) return;
        const resolvedProblem = state === 'failed' ? (roomErrors.get(id) ?? problem) : problem;
        this._run.update(cur =>
          cur
            ? {
                ...cur,
                results: {
                  ...cur.results,
                  [id]: {
                    state,
                    ...(resolvedProblem ? { problem: resolvedProblem } : {}),
                    ...(devices.has(id) ? { device: devices.get(id) } : {}),
                    ...(byHand.has(id) ? { byHand: true as const } : {}),
                  },
                },
              }
            : cur
        );
      },
    });

    if (mine.stopped) return;
    const linked = Object.values(done.states).some(s => s === 'joined' || s === 'host');
    if (!linked) {
      const allMissing = Object.values(done.states).every(s => s === 'missing');
      const firstFailure = chosen
        .filter(id => done.states[id] === 'failed')
        .map(id => roomErrors.get(id))
        .find(Boolean);
      const problem = done.rateLimited
        ? p.confirmRateLimited
        : allMissing
          ? p.confirmNotAsked
          : firstFailure ?? p.confirmNoneAccepted;
      this._run.update(cur =>
        cur
          ? {
              ...cur,
              stage: 'confirm',
              results: done.rateLimited || allMissing ? {} : cur.results,
              problem,
            }
          : cur
      );
      return;
    }

    // Withdraw unlinked rooms so no stranger-looking companion request remains behind.
    this.release(chosen.filter(id => done.states[id] !== 'joined' && done.states[id] !== 'host'));
    this._run.update(cur =>
      cur ? { ...cur, stage: 'done', problem: undefined } : cur
    );
    // Connected only where the room's roster lists the phone already; linked, and waiting to be listed, otherwise.
    const listed = chosen
      .filter(id => done.states[id] === 'joined')
      .every(id => !byHand.has(id) && this.listing?.(id, devices.get(id)) === 'listed');
    this.onNoticeCb?.(listed && !Object.values(done.states).includes('host') ? p.connectedNotice : p.linkedNotice);
  }

  toggleRoom(roomId: string): void {
    this._run.update(cur => {
      if (!cur || cur.stage !== 'qr' || cur.mode !== 'qr') return cur;
      const on = cur.chosen.includes(roomId);
      if (on && cur.chosen.length === 1) return cur;
      const chosen = on
        ? cur.chosen.filter(id => id !== roomId)
        : cur.shown
            .filter(r => r.id === roomId || cur.chosen.includes(r.id))
            .map(r => r.id);
      return { ...cur, copied: false, chosen };
    });
  }

  markCopied(): void {
    this._run.update(cur => (cur ? { ...cur, copied: true, problem: undefined } : cur));
  }

  setProblem(problem: string): void {
    this._run.update(cur => (cur ? { ...cur, problem } : cur));
  }

  private pairingErrorMessage(error: unknown, fallback?: string): string {
    const code = errorCodeOf(error);
    const p = this.phoneCopy.text().phone;
    if (code === 'member-device-limit') return p.memberDeviceLimit;
    if (code === 'room-device-limit') return p.roomDeviceLimit;
    return this.errorCopy.messageFor(error, fallback);
  }

  private resolveLink(): PairLinker {
    if (this.customLink) return this.customLink;
    return (roomId, secret, options) =>
      this.plane.command(roomId, 'link', {
        pairing: secret,
        phone: true,
        ...(options?.preview ? { preview: true } : {}),
        ...(options?.revoke ? { revoke: true } : {}),
        ...(options?.expectKey ? { expectKey: options.expectKey } : {}),
        ...(options?.bindKey ? { bindKey: options.bindKey } : {}),
      });
  }

  private resolveCommand(): PairCommander {
    if (this.customCommand) return this.customCommand;
    return (action, roomId, payload) => this.plane.command(roomId, action, payload);
  }
}
