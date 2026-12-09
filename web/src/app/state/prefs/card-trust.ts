import { DOCUMENT } from '@angular/common';
import { scheduleTimeout } from '../../platform/timers';
import { DestroyRef, Service, inject, signal } from '@angular/core';
import { choiceFor, forgetCardRoom, onCardChoicesForgotten } from './card-trust-forget';
import { STORAGE_PREFIXES } from './storage-names';

/**
 * Whose cards this device shows without asking, per room (#407).
 *
 * The reader chooses a signing device for one host-signed admission. A new device or a fresh admission asks again.
 * The choice lives on the reader's device.
 */
const MAX_DEVICES = 200;
const PAGE_MARKER = 'meshroomsCardPage';
const ASK_IN_TAB = 'ask|';

/** Files remembered as taken down, per room. Past it the oldest is forgotten, so a sender cannot grow the list. */
const MAX_STOPPED = 300;

/**
 * How long the page has to stay alive after a card was shown without asking before that showing counts as harmless.
 * A page that goes away sooner leaves a mark, and the next load stops showing that sender's cards without asking.
 */
export const CARD_UNASKED_SETTLE_MS = 5000;

/** Why a card was taken down: the page was moved while it ran, or the card itself misbehaved. */
export type CardStop = 'moved' | 'misbehaved';

@Service()
export class CardTrust {
  private readonly doc = inject(DOCUMENT);
  private readonly storage = storageOf(this.doc, 'localStorage');
  private readonly tab = storageOf(this.doc, 'sessionStorage');
  /** Interrupted shows this tab recovered. A duplicated history entry can only change consent in its own tab. */
  private readonly askInTab = new Map<string, Set<string>>();
  private readonly rooms = new Map<string, Set<string>>();
  /** Cards taken down in this visit, per room, by the file's hash. In memory only: a reload asks again. */
  private readonly stoppedIn = new Map<string, Map<string, CardStop>>();
  /** Bumped on every change, so a row that reads `always` in a computed sees the new answer. */
  private readonly version = signal(0);
  /** Pending removals of the mark left when a card is shown without asking, by room and device. */
  private readonly settling = new Map<string, () => void>();

  constructor() {
    // A room is forgotten, and a device removed, by code that does not load this store (card-trust-forget.ts); what is held here goes with it.
    const unlisten = onCardChoicesForgotten((roomId, deviceIds) => {
      if (deviceIds === null) {
        this.rooms.delete(roomId);
        this.askInTab.delete(roomId);
        this.stoppedIn.delete(roomId);
      } else {
        // Read again from storage on next use: the helper has already written the shorter list.
        this.rooms.delete(roomId);
      }
      this.version.update(v => v + 1);
    });
    // Another tab changed a room's choices: read them again on next use, so this tab does not write an old list back.
    const storageChanged = (event: StorageEvent) => {
      if (!event.key?.startsWith(STORAGE_PREFIXES.cardsAlways)) return;
      this.rooms.delete(event.key.slice(STORAGE_PREFIXES.cardsAlways.length));
      this.version.update(v => v + 1);
    };
    this.doc.defaultView?.addEventListener('storage', storageChanged);
    inject(DestroyRef).onDestroy(() => {
      unlisten();
      this.doc.defaultView?.removeEventListener('storage', storageChanged);
      for (const cancel of this.settling.values()) cancel();
    });
  }

  /** Whether cards signed by this device are shown in this room without asking. */
  always(roomId: string, deviceId: string, admittedAt: number | undefined): boolean {
    this.version();
    const choice = choiceFor(deviceId, admittedAt);
    return !!roomId && choice !== undefined && this.room(roomId).has(choice) && !this.askInTab.get(roomId)?.has(choice);
  }

  /**
   * Whether the card made from this file was taken down in this room, and why. It is kept apart from the row that
   * showed it, so a row that leaves the screen and comes back does not offer Show for it again.
   */
  stopped(roomId: string, sha256: string): CardStop | null {
    this.version();
    return this.stoppedIn.get(roomId)?.get(sha256) ?? null;
  }

  stop(roomId: string, sha256: string, why: CardStop): void {
    if (!roomId || !sha256) return;
    let files = this.stoppedIn.get(roomId);
    if (!files) {
      files = new Map();
      this.stoppedIn.set(roomId, files);
    }
    if (files.has(sha256)) return;
    files.set(sha256, why);
    while (files.size > MAX_STOPPED) files.delete(files.keys().next().value as string);
    this.version.update(v => v + 1);
  }

  setAlways(roomId: string, deviceId: string, admittedAt: number | undefined, on: boolean): void {
    const choice = choiceFor(deviceId, admittedAt);
    if (!roomId || choice === undefined) return;
    this.room(roomId);
    if (this.askInTab.get(roomId)?.delete(choice)) {
      const left = this.read(roomId, STORAGE_PREFIXES.cardsUnasked, this.tab).filter(mark => mark !== ASK_IN_TAB + choice);
      this.keepMarks(roomId, left);
    }
    // From storage, not from memory: another tab may have dropped a choice since this one last read the list.
    const devices = new Set(this.read(roomId, STORAGE_PREFIXES.cardsAlways, this.storage));
    this.rooms.set(roomId, devices);
    if (devices.has(choice) === on) {
      this.version.update(v => v + 1);
      return;
    }
    if (on) {
      devices.add(choice);
      // Bounded: the oldest choice goes first.
      while (devices.size > MAX_DEVICES) devices.delete(devices.values().next().value as string);
    } else {
      devices.delete(choice);
    }
    this.write(STORAGE_PREFIXES.cardsAlways + roomId, [...devices], this.storage);
    this.version.update(v => v + 1);
  }

  /**
   * A card signed by this device is about to run without the reader asking for it. A mark is kept until the page has
   * stayed alive a few seconds. A card that throws the reader out of the page leaves the mark behind, and the next
   * load drops the always choice for that device, so it cannot do the same on every visit.
   */
  shownUnasked(roomId: string, deviceId: string, admittedAt: number | undefined): boolean {
    const choice = choiceFor(deviceId, admittedAt);
    if (!roomId || choice === undefined) return false;
    this.room(roomId);
    if (this.askInTab.get(roomId)?.has(choice)) return false;
    const owner = pageMarker(this.doc, true);
    if (!owner) return false;
    const key = STORAGE_PREFIXES.cardsUnasked + roomId;
    const mark = owner + '|' + choice;
    const marked = this.read(roomId, STORAGE_PREFIXES.cardsUnasked, this.tab);
    if (!marked.includes(mark)) this.write(key, [...marked, mark], this.tab);
    if (!this.read(roomId, STORAGE_PREFIXES.cardsUnasked, this.tab).includes(mark)) return false;
    const timer = `${roomId}
${choice}`;
    this.settling.get(timer)?.();
    this.settling.set(
      timer,
      scheduleTimeout(() => {
        this.settling.delete(timer);
        const left = this.read(roomId, STORAGE_PREFIXES.cardsUnasked, this.tab).filter(id => id !== mark);
        if (left.length > 0) this.write(key, left, this.tab);
        else this.remove(key, this.tab);
      }, CARD_UNASKED_SETTLE_MS)
    );
    return true;
  }

  /** Drops everything kept for a room: the reader left it, or it is gone. */
  forgetRoom(roomId: string): void {
    forgetCardRoom(this.doc, roomId);
  }

  private room(roomId: string): Set<string> {
    let devices = this.rooms.get(roomId);
    if (!devices) {
      devices = new Set(this.read(roomId, STORAGE_PREFIXES.cardsAlways, this.storage));
      if (!this.askInTab.has(roomId)) this.recover(roomId, devices);
      this.rooms.set(roomId, devices);
    }
    return devices;
  }

  private recover(roomId: string, devices: Set<string>): void {
    const ask = new Set<string>();
    this.askInTab.set(roomId, ask);
    const marks = this.read(roomId, STORAGE_PREFIXES.cardsUnasked, this.tab);
    if (!marks.length) return;
    const owner = pageMarker(this.doc, false);
    const reload = reloaded(this.doc);
    const interrupted = new Set<string>();
    for (const mark of marks) {
      const [origin, choice] = mark.split('|');
      if (!choice) continue;
      if (mark.startsWith(ASK_IN_TAB)) ask.add(choice);
      else if (origin === owner) {
        // Duplicate Tab can copy both history.state and sessionStorage. Only a confirmed reload revokes shared consent.
        if (reload) interrupted.add(choice);
        else ask.add(choice);
      }
    }
    if (interrupted.size) {
      for (const choice of interrupted) devices.delete(choice);
      if (!this.revoke(roomId, interrupted)) {
        for (const choice of interrupted) ask.add(choice);
      }
    }
    this.keepMarks(roomId, [...ask].map(choice => ASK_IN_TAB + choice));
  }

  /** Remove precisely these grants from fresh shared storage. A failed read or write keeps the prompt in this tab. */
  private revoke(roomId: string, interrupted: Set<string>): boolean {
    if (!this.storage) return false;
    const key = STORAGE_PREFIXES.cardsAlways + roomId;
    try {
      const raw = this.storage.getItem(key);
      if (raw === null) return true;
      const choices: unknown = JSON.parse(raw);
      if (!Array.isArray(choices) || !choices.every((choice): choice is string => typeof choice === 'string')) return false;
      const left = choices.filter(choice => !interrupted.has(choice));
      if (left.length === choices.length) return true;
      const next = JSON.stringify(left);
      this.storage.setItem(key, next);
      return this.storage.getItem(key) === next;
    } catch { return false; }
  }

  private keepMarks(roomId: string, marks: readonly string[]): void {
    const key = STORAGE_PREFIXES.cardsUnasked + roomId;
    if (marks.length) this.write(key, marks, this.tab);
    else this.remove(key, this.tab);
  }

  private write(key: string, ids: readonly string[], storage: Storage | undefined): void {
    try {
      storage?.setItem(key, JSON.stringify(ids));
    } catch {
      // Storage is full or refused: the choice still holds for this visit.
    }
  }

  private remove(key: string, storage: Storage | undefined): void {
    try {
      storage?.removeItem(key);
    } catch {
      // Storage refused: nothing more to do.
    }
  }

  private read(roomId: string, prefix: string, storage: Storage | undefined): string[] {
    try {
      const raw = storage?.getItem(prefix + roomId);
      const value: unknown = raw ? JSON.parse(raw) : undefined;
      if (!Array.isArray(value)) return [];
      return value.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128).slice(-MAX_DEVICES);
    } catch {
      return [];
    }
  }
}

function storageOf(doc: Document, name: 'localStorage' | 'sessionStorage'): Storage | undefined {
  try {
    return doc.defaultView?.[name];
  } catch {
    return undefined;
  }
}

/** Session history is restored on reload. A new tab opened to the same URL has its own initial entry. */
function pageMarker(doc: Document, create: boolean): string | undefined {
  try {
    const history = doc.defaultView?.history;
    if (!history) return undefined;
    const state = history.state as Record<string, unknown> | null;
    const marker = state?.[PAGE_MARKER];
    if (typeof marker === 'string') return marker;
    if (!create) return undefined;
    const id = crypto.randomUUID();
    history.replaceState({ ...state, [PAGE_MARKER]: id }, '');
    const next = history.state as Record<string, unknown> | null;
    return next?.[PAGE_MARKER] === id ? id : undefined;
  } catch { return undefined; }
}

function reloaded(doc: Document): boolean {
  const performance = doc.defaultView?.performance;
  if (!performance || typeof performance.getEntriesByType !== 'function') return false;
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  return navigation?.type === 'reload';
}
