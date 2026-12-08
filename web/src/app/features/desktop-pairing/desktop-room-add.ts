import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, Service, effect, inject, signal, untracked } from '@angular/core';
import { desktopLinkMiss, readAddTries, saveAddTries, type AddTries, type DesktopSync } from '@domain/browser/desktop-join';
import { addLink, decodeSecret, encodeSecret, pairBindKey, roomSecret } from '@domain/browser/pairing';
import { deviceId } from '@domain/browser/protocol';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Clock } from '../../platform/clock';
import { ErrorCopy } from '../../platform/i18n/error-copy';

/**
 * When the browser tries to link the app's request after Add to desktop app, in milliseconds after the press: the app,
 * started by the link if it wasn't running, has half a minute to ask.
 */
export const ADD_TRIES_AT = [4_000, 12_000, 30_000] as const;
/**
 * Each try that finds nothing counts against this device's wrong-code budget in the room (8 per 10 minutes on the room
 * service, server/browser/lobby.ts LINK_FAILURES), which pairing (up to 3 a room) and device codes need too. Add to
 * Meshrooms spends at most this many of them per room in that window, however often it is pressed, in any tab.
 */
export const ADD_MISSES = 4;
export const ADD_MISS_WINDOW_MS = 10 * 60_000;
/** How long a request that went to the host is left to them: the room service lets it wait 10 minutes. */
export const ADD_HOST_WAIT_MS = 10 * 60_000;

export type DesktopAddOutcome =
  /**
   * Linked into the room as this person's: `device` is the app's device, the one whose proof this device checked (the
   * link is refused otherwise). It is in once the room's verified roster lists it, which the room page follows.
   */
  | { readonly kind: 'added'; readonly device: string }
  /**
   * The room makes its host approve new devices (or the answer said nothing more): the app waits for them. `device` is
   * the app's device: the one whose proof this device checked, which the room engine takes only for the app key pinned
   * when this browser paired, so always that key's id. The room page follows it until the verified roster lists it.
   */
  | { readonly kind: 'host'; readonly device: string }
  /** The app never asked: not running, too old for add links, or paired with another browser. */
  | { readonly kind: 'no-answer' }
  | { readonly kind: 'rate-limited' }
  | { readonly kind: 'failed'; readonly message: string };

/**
 * What Add to desktop app spent, per room: misses against the room service's budget, and requests left to a host. Kept in
 * this browser's storage (desktop-join.ts ADD_TRIES_KEY), since the room service's count outlives a page or a tab.
 */
@Service()
export class DesktopAddLedger {
  private readonly doc = inject(DOCUMENT);

  private read(now: number) {
    return readAddTries(this.doc.defaultView?.localStorage, now, ADD_MISS_WINDOW_MS);
  }

  private write(tries: AddTries) {
    saveAddTries(tries, this.doc.defaultView?.localStorage);
  }

  /** Misses this browser may still spend in the room now. */
  left(roomId: string, now = Date.now()): number {
    return Math.max(0, ADD_MISSES - (this.read(now)[roomId]?.count ?? 0));
  }

  missed(roomId: string, now = Date.now()): void {
    const tries = this.read(now), spent = tries[roomId];
    tries[roomId] = spent && spent.count > 0 ? { ...spent, count: spent.count + 1 } : { ...spent, count: 1, since: now };
    this.write(tries);
  }

  /** Whether the app's request in the room waits for its host: another add would only miss. */
  withHost(roomId: string, now = Date.now()): boolean {
    const host = this.read(now)[roomId]?.host;
    return host !== undefined && now - host < ADD_HOST_WAIT_MS;
  }

  leftToHost(roomId: string, now = Date.now()): void {
    const tries = this.read(now);
    tries[roomId] = { count: tries[roomId]?.count ?? 0, since: tries[roomId]?.since ?? now, host: now };
    this.write(tries);
  }
}

/**
 * Add to desktop app (src/browser/pairing.ts addLink): one press in a room the paired app is not in sends the app a
 * meshrooms://add link made with the sync key, and the app asks to join as this person's companion. The browser then
 * links that request with the room secret of this add, so it is in at once, with no phrase and no host.
 */
@Injectable()
export class DesktopRoomAdd {
  private readonly doc = inject(DOCUMENT);
  private readonly plane = inject(DATA_PLANE);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly clock = inject(Clock);
  private readonly ledger = inject(DesktopAddLedger);
  private readonly destroyRef = inject(DestroyRef);

  private readonly _adding = signal<string | null>(null);
  /** The room an add is running for. */
  readonly adding = this._adding.asReadonly();

  private stopped = false;
  /**
   * Pending waits, ended by the second clock (held while one waits). The page going away ends them at once, so an add in
   * progress stops and wipes its key.
   */
  private readonly waits = new Set<{ readonly until: number; readonly end: () => void }>();

  constructor() {
    effect(() => {
      const now = this.clock.second();
      untracked(() => {
        for (const wait of [...this.waits]) {
          if (now >= wait.until) {
            this.waits.delete(wait);
            wait.end();
          }
        }
      });
    });
    this.destroyRef.onDestroy(() => {
      this.stopped = true;
      for (const wait of this.waits) wait.end();
      this.waits.clear();
    });
  }

  /** Undefined when another add runs, or the page went away. */
  async add(roomId: string, sync: DesktopSync, now = Date.now()): Promise<DesktopAddOutcome | undefined> {
    if (this._adding()) return undefined;
    // The app asked already and waits for the host: a new link would make a new request that only misses.
    if (this.ledger.withHost(roomId)) return { kind: 'host', device: await deviceId(sync.app) };
    if (this.ledger.left(roomId) === 0) return { kind: 'rate-limited' };
    const key = decodeSecret(sync.key);
    if (!key) return undefined;
    this._adding.set(roomId);
    try {
      const at = String(now);
      const origin = this.doc.location.origin;
      const href = await addLink({ origin, room: roomId, device: sync.device, at, key });
      // With the key the app's proof binds its key with (pairBindKey): stays on this device, never sent.
      const [secretBytes, bindKey] = await Promise.all([roomSecret(key, roomId, at), pairBindKey(key, roomId)]);
      const secret = encodeSecret(secretBytes);
      secretBytes.fill(0);
      if (this.gone()) return undefined;
      this.open(href);
      // Fewer misses left than tries: the latest ones, which give the app the most time.
      let waited = 0;
      for (const due of ADD_TRIES_AT.slice(-this.ledger.left(roomId))) {
        await this.wait(due - waited);
        waited = due;
        if (this.gone()) return undefined;
        if (this.ledger.left(roomId) === 0) return { kind: 'rate-limited' };
        try {
          // Only for the app's key this browser pinned when it paired (desktop-join.ts): someone else who holds the sync key
          // links no key of their own here, whatever the room service links.
          const answer = await this.plane.command(roomId, 'link', { pairing: secret, bindKey, expectKey: sync.app });
          const linked = answer['linked'] as { id?: unknown } | undefined;
          // Only an answer that says admitted, for the device whose proof was checked, is an add; anything else waits.
          if (answer['admitted'] !== true || typeof linked?.id !== 'string') {
            this.ledger.leftToHost(roomId);
            // The pinned key's device: the only one the engine takes for this link (any other is refused), so the device
            // it checked when it names one, and the one the app asks as when it does not.
            return { kind: 'host', device: await deviceId(sync.app) };
          }
          return { kind: 'added', device: linked.id };
        } catch (err) {
          // The app has not asked yet: a miss against the room's budget, and the next try; limited: back off.
          const miss = desktopLinkMiss(err);
          if (miss === 'limited') return { kind: 'rate-limited' };
          if (miss !== 'not-asked') return { kind: 'failed', message: this.errorCopy.messageFor(err) };
          this.ledger.missed(roomId);
        }
      }
      return { kind: 'no-answer' };
    } finally {
      key.fill(0);
      this._adding.set(null);
    }
  }

  /** Whether the page went away; a call, so a check after an await is not taken as one before it. */
  private gone(): boolean {
    return this.stopped;
  }

  /** As the person's own press on a link to the app: the site can't tell whether the app is installed. */
  private open(href: string): void {
    const link = this.doc.createElement('a');
    link.href = href;
    link.rel = 'noreferrer';
    link.click();
  }

  private wait(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const release = this.clock.acquireSecond();
    return new Promise(resolve => {
      this.waits.add({
        until: Date.now() + ms,
        end: () => {
          release();
          resolve();
        },
      });
    });
  }
}
