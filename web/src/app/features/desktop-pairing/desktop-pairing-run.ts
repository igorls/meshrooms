import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, computed, effect, inject, signal } from '@angular/core';
import { DOWNLOAD_URL, PAIRED_FLAG, saveDesktopSync } from '@domain/browser/desktop-join';
import {
  PAIRING_MAX_ROOMS,
  PAIRING_TTL_MS,
  encodeSecret,
  newSecret,
  pairLink,
  pairingPhrase,
} from '@domain/browser/pairing';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Clock } from '../../platform/clock';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { DesktopPairingCopy } from './desktop-pairing-copy';
import type {
  DesktopLinker,
  DesktopPairingRunState,
  DesktopRoomRow,
  RecentRoom,
} from './desktop-pairing.model';

const TRIES = 3;
const BETWEEN_MS = 3_000;

interface ActiveSecret {
  readonly secret: Uint8Array;
  /** The sync key the pairing link hands the app (pairing.ts addLink): this browser keeps it once a room linked. */
  readonly sync: Uint8Array;
  readonly until: number;
  /** This browser's device id, as the pairing link named it: the sync key is kept for it. */
  readonly device: string;
  stopped: boolean;
}

@Injectable()
export class DesktopPairingRun {
  private readonly doc = inject(DOCUMENT);
  private readonly plane = inject(DATA_PLANE);
  private readonly clock = inject(Clock);
  private readonly prefs = inject(PrefsStore);
  private readonly copy = inject(DesktopPairingCopy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly destroyRef = inject(DestroyRef);

  private readonly _run = signal<DesktopPairingRunState | null>(null);
  readonly run = this._run.asReadonly();
  readonly active = computed(() => {
    const current = this._run();
    return !!current && !current.outcome;
  });

  readonly downloadUrl = DOWNLOAD_URL;

  private pairing: ActiveSecret | undefined;
  private sleepResolve: (() => void) | undefined;
  private sleepRelease: (() => void) | undefined;
  private sleepUntil = 0;

  constructor() {
    let releaseClock: (() => void) | undefined;

    effect(() => {
      const current = this._run();
      if (!current || current.outcome) {
        releaseClock?.();
        releaseClock = undefined;
        return;
      }
      if (!releaseClock) {
        releaseClock = this.clock.acquireSecond();
      }
      const now = this.clock.second();
      if (this.pairing && !this.pairing.stopped && now >= this.pairing.until) {
        this.forget();
        this._run.update(r => (r ? { ...r, linking: false, outcome: 'expired' } : null));
      }
      if (this.sleepResolve && now >= this.sleepUntil) {
        this.finishSleep();
      }
    });

    this.destroyRef.onDestroy(() => {
      releaseClock?.();
      this.forget();
    });
  }

  async start(input: {
    readonly rooms: readonly RecentRoom[];
    readonly name: string;
    readonly device?: string;
  }): Promise<void> {
    this.forget();
    const list = input.rooms.slice(0, PAIRING_MAX_ROOMS);
    if (list.length === 0) return;

    const secret = newSecret();
    const sync = newSecret();
    const origin = this.doc.location.origin;
    const href = pairLink({
      origin,
      name: input.name,
      device: input.device ?? '',
      rooms: list.map(r => r.id),
      secret,
      sync,
    });
    const until = Date.now() + PAIRING_TTL_MS;
    const active: ActiveSecret = { secret, sync, until, device: input.device ?? '', stopped: false };
    this.pairing = active;
    const phrase = await pairingPhrase(secret);
    if (active.stopped || this.pairing !== active) return;

    this._run.set({
      phrase,
      href,
      linking: false,
      rooms: list.map(r => ({ id: r.id, title: r.title, state: 'waiting' })),
    });
  }

  async confirm(customLinker?: DesktopLinker): Promise<void> {
    const held = this.pairing;
    const current = this._run();
    if (!held || !current || held.stopped || current.linking) return;

    const secretText = encodeSecret(held.secret);
    const linkRoom: DesktopLinker =
      customLinker ??
      ((roomId, secret) =>
        this.plane.command(roomId, 'link', { pairing: secret }));

    this._run.update(r => (r ? { ...r, linking: true, problem: undefined } : null));
    const rows: DesktopRoomRow[] = [...current.rooms];
    let outcome: DesktopPairingRunState['outcome'] = current.outcome;
    let problem: string | undefined;

    for (let attempt = 0; attempt < TRIES; attempt++) {
      if (this.currentPairing() !== held) break;
      let retry = false;
      let rateLimited = false;

      for (let i = 0; i < rows.length; i++) {
        if (this.currentPairing() !== held) break;
        const row = rows.at(i);
        if (!row || row.state === 'joined' || row.state === 'host') continue;
        try {
          const result = await linkRoom(row.id, secretText);
          if (this.currentPairing() !== held) break;
          rows[i] = {
            ...row,
            state: result['memberId'] ? 'joined' : 'host',
          };
        } catch (err) {
          if (this.currentPairing() !== held) break;
          const code = this.errorCode(err);
          if (code === 'rate_limited') {
            rateLimited = true;
            rows[i] = { ...row, state: 'failed' };
          } else if (code === 'not_found' || code === 'unknown') {
            rows[i] = { ...row, state: 'missing' };
            retry = true;
          } else if (code === 'pairing_expired') {
            outcome = 'expired';
            break;
          } else {
            rows[i] = { ...row, state: 'failed', problem: this.errorCopy.messageFor(err) };
          }
        }
      }

      if (this.currentPairing() !== held || outcome === 'expired') break;
      if (rateLimited) {
        problem = this.copy.text().desktop.rateLimitedError;
      }

      const missing = rows.some(r => r.state === 'missing');
      this._run.set({
        ...current,
        rooms: [...rows],
        linking: retry && missing && attempt < TRIES - 1,
        outcome,
        problem,
      });

      if (!retry || !missing || attempt === TRIES - 1) break;
      await this.waitRetryInterval();
      if (this.currentPairing() !== held) break;
    }

    if (this.currentPairing() !== held) return;

    const linked = rows.some(r => r.state === 'joined' || r.state === 'host');
    // Pairing again from a paired browser lists rooms the app is in already: nothing asks there, so they stay missing.
    // Once a room linked, the app holds this pairing; the rows say which rooms it did not ask in.
    const done = rows.every(r => r.state === 'joined' || r.state === 'host' || r.state === 'missing');
    // A room linked, so the app ran this pairing and holds its sync key: this browser keeps it too, for Add to Meshrooms.
    if (linked && outcome !== 'expired') {
      this.keepSyncKey(held);
    }
    if (outcome === 'expired' || (done && linked)) {
      this.forget();
    }
    if (done && linked) {
      this.recordPaired();
      outcome = 'paired';
    }

    this._run.update(r =>
      r
        ? {
            ...r,
            rooms: [...rows],
            linking: false,
            outcome,
            problem,
          }
        : null
    );
  }

  cancel(): void {
    this.forget();
    this._run.set(null);
  }

  forget(): void {
    if (this.pairing) {
      this.pairing.stopped = true;
      this.pairing.secret.fill(0);
      this.pairing.sync.fill(0);
    }
    this.pairing = undefined;
    this.finishSleep();
  }

  private waitRetryInterval(): Promise<void> {
    this.finishSleep();
    this.sleepUntil = Date.now() + BETWEEN_MS;
    this.sleepRelease = this.clock.acquireSecond();
    return new Promise<void>(resolve => {
      this.sleepResolve = resolve;
    });
  }

  private finishSleep(): void {
    const resolve = this.sleepResolve;
    const release = this.sleepRelease;
    this.sleepResolve = undefined;
    this.sleepRelease = undefined;
    release?.();
    resolve?.();
  }

  private keepSyncKey(held: ActiveSecret): void {
    if (!held.device) return;
    if (saveDesktopSync({ device: held.device, key: encodeSecret(held.sync) }, this.doc.defaultView?.localStorage)) {
      this.prefs.refreshPaired();
    }
  }

  private recordPaired(): void {
    try {
      this.doc.defaultView?.localStorage.setItem(PAIRED_FLAG, '1');
      this.prefs.refreshPaired();
    } catch {
      // Ignore private-browsing storage restrictions; pairing already completed.
    }
  }

  private currentPairing(): ActiveSecret | undefined {
    return this.pairing;
  }

  private errorCode(err: unknown): string {
    if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
      return err.code;
    }
    return '';
  }
}
