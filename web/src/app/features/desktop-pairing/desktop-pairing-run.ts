import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, computed, effect, inject, signal } from '@angular/core';
import { DOWNLOAD_URL, PAIRED_FLAG, desktopLinkMiss, desktopPlatform, saveDesktopSync } from '@domain/browser/desktop-join';
import { linkedInClosedRoom } from '@domain/browser/errors';
import {
  PAIRING_MAX_ROOMS,
  PAIRING_TTL_MS,
  encodeSecret,
  newSecret,
  pairBindKey,
  pairLink,
  previewDesktop,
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
  /**
   * Per room, the key the app's request proves its key with (pairing.ts pairBindKey, from the sync key): sent along
   * with the link to this device's room engine, which checks the proof and never sends the key.
   */
  readonly binds: Map<string, string>;
  /**
   * The app's public key, pinned from the preview whose key-bound words (`pairingSas`) the person compared: every room
   * of the pairing (including the very first) is linked only for this key (`expectKey`), and it is kept with the sync
   * key (desktop-join.ts), so Add to desktop app links only it too.
   */
  app?: string;
  readonly rooms: readonly string[];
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

  readonly windows = desktopPlatform(this.doc.defaultView?.navigator) === 'windows';
  readonly downloadUrl = computed(() => this.windows ? this.copy.windowsBuildUrl() : DOWNLOAD_URL);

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
    const roomIds = list.map(r => r.id);
    const active: ActiveSecret = { secret, sync, until, device: input.device ?? '', binds: new Map(), rooms: roomIds, stopped: false };
    this.pairing = active;
    await Promise.all(list.map(async r => { active.binds.set(r.id, await pairBindKey(sync, r.id)); }));
    if (active.stopped || this.pairing !== active) return;

    this._run.set({
      looking: false,
      href,
      linking: false,
      rooms: list.map(r => ({ id: r.id, title: r.title, state: 'waiting' })),
    });
  }

  /**
   * Previews the app's waiting request and computes the key-bound comparison words (`pairingSas`) from the pairing
   * secret and the request's public key. Pins `held.app` to that exact key so only it can be linked and saved.
   */
  async showWords(customLinker?: DesktopLinker): Promise<void> {
    const held = this.pairing;
    const current = this._run();
    if (!held || !current || held.stopped || current.looking || current.linking || current.outcome) return;

    const previewLink = (roomId: string, secret: string, options: { preview: true; desktop: true }) =>
      customLinker
        ? customLinker(roomId, secret, options)
        : this.plane.command(roomId, 'link', { pairing: secret, preview: true, desktop: true });

    this._run.update(r => (r ? { ...r, looking: true, problem: undefined } : null));
    const d = this.copy.text().desktop;
    try {
      const seen = await previewDesktop({
        rooms: current.rooms.map(r => r.id),
        secret: held.secret,
        link: previewLink,
      });
      if (this.currentPairing() !== held) return;
      if (!seen) {
        this._run.update(r => (r ? { ...r, looking: false, problem: d.notAskedError } : null));
        return;
      }
      // Pin the key whose words are shown to the person: confirm() refuses to link any other key.
      held.app = seen.publicKey;
      this._run.update(r => (r ? { ...r, looking: false, seen, problem: undefined } : null));
    } catch (err) {
      if (this.currentPairing() !== held) return;
      if ((err as { status?: number }).status === 409) {
        this.revokePending(held, customLinker);
        this.forget();
        this._run.update(r => (r ? { ...r, looking: false, outcome: 'expired', problem: d.twoDevicesError } : null));
        return;
      }
      const miss = desktopLinkMiss(err);
      const problem = miss === 'limited' ? d.rateLimitedError : this.errorCopy.messageFor(err);
      this._run.update(r => (r ? { ...r, looking: false, problem } : null));
    }
  }

  async confirm(customLinker?: DesktopLinker): Promise<void> {
    const held = this.pairing;
    const current = this._run();
    if (!held || !current || held.stopped || current.linking || !current.seen || !held.app || held.app !== current.seen.publicKey) return;

    const expectKey = held.app;
    const secretText = encodeSecret(held.secret);
    const linkRoom: DesktopLinker =
      customLinker ??
      // With the key the app's proof binds its key with (pairBindKey) and the key whose words were compared (expectKey):
      // both stay on this device, never sent to the room service.
      ((roomId, secret) => {
        const bindKey = held.binds.get(roomId);
        return this.plane.command(roomId, 'link', { pairing: secret, ...(bindKey ? { bindKey } : {}), expectKey });
      });

    this._run.update(r => (r ? { ...r, linking: true, problem: undefined } : null));
    const rows: DesktopRoomRow[] = [...current.rooms];
    let outcome: DesktopPairingRunState['outcome'] = current.outcome;
    let problem: string | undefined;
    let checkedKey = false;

    for (let attempt = 0; attempt < TRIES; attempt++) {
      if (this.currentPairing() !== held) break;
      let retry = false;
      let rateLimited = false;

      for (let i = 0; i < rows.length; i++) {
        if (this.currentPairing() !== held) break;
        const row = rows.at(i);
        if (!row || row.state === 'joined' || row.state === 'host') continue;
        try {
          const result = await linkRoom(row.id, secretText, { ...(held.binds.get(row.id) ? { bindKey: held.binds.get(row.id) } : {}), expectKey });
          if (this.currentPairing() !== held) break;
          const linked = result['linked'] as { id?: unknown; publicKey?: unknown } | undefined;
          const device = linked?.id;
          // Only a link whose checked key matches the previewed key we compared words for pins the sync key.
          if (linked?.publicKey === expectKey) checkedKey = true;
          rows[i] = {
            ...row,
            // In (whether listed yet is the room's to say), or waiting for the host to admit its request.
            state: result['admitted'] === true || result['memberId'] ? 'joined' : 'host',
            ...(typeof device === 'string' ? { device } : {}),
          };
        } catch (err) {
          if (this.currentPairing() !== held) break;
          const miss = desktopLinkMiss(err);
          if (linkedInClosedRoom(err)) {
            // Linked, its proof checked on this device, in a room not open here (link-check.ts made this error; no error
            // from the room service is one, whatever its code): nothing vouched for the app's key, so the host confirms
            // it by hand.
            rows[i] = { ...row, state: 'joined', byHand: true };
          } else if (miss === 'limited') {
            rateLimited = true;
            rows[i] = { ...row, state: 'failed' };
          } else if (miss === 'not-asked') {
            // The app has not asked here yet (or is in the room already): tried again. The pairing's own expiry ends it
            // (PAIRING_TTL_MS, on the clock above), whatever the service says.
            rows[i] = { ...row, state: 'missing' };
            retry = true;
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
    // A room linked with a checked key matching the previewed app key, so this browser keeps the sync key + pinned app key.
    if (linked && checkedKey && outcome !== 'expired') {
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

  cancel(customLinker?: DesktopLinker): void {
    if (this.pairing && !this.pairing.stopped) {
      this.revokePending(this.pairing, customLinker);
    }
    this.forget();
    this._run.set(null);
  }

  private revokePending(held: ActiveSecret, customLinker?: DesktopLinker): void {
    const secretText = encodeSecret(held.secret);
    for (const roomId of held.rooms) {
      const req = customLinker
        ? customLinker(roomId, secretText, { revoke: true })
        : this.plane.command(roomId, 'link', { pairing: secretText, revoke: true });
      void Promise.resolve(req).catch(() => {});
    }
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

  /** Replaces the sync key and pinned app key of any earlier pairing: theirs are deleted. */
  private keepSyncKey(held: ActiveSecret): void {
    if (!held.device || !held.app) return;
    if (saveDesktopSync({ device: held.device, key: encodeSecret(held.sync), app: held.app }, this.doc.defaultView?.localStorage)) {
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
}
