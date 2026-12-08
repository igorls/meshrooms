import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injector, Service, afterNextRender, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  NOTIFY_LEVELS,
  defaultNotifySettings,
  normalizeNotifySettings,
  notifyAllows,
  notifyHeld,
  notifySilent,
  type NotifyKind,
  type NotifyLevel,
  type NotifySettings,
  type NotifySurface,
  type NotifyTier,
} from '@domain/browser/notify-catalog';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Clock } from '../../platform/clock';
import { Copy } from '../../platform/i18n/copy';
import { scheduleTimeout } from '../../platform/timers';
import { PrefsStore } from '../prefs/prefs-store';
import { STORAGE_PREFIXES } from '../prefs/storage-names';

const SETTINGS_KEY = 'notify-settings';
const LEVELS_KEY = 'notify-levels';
/** The switch this replaces: join-request alerts, off unless asked for. */
const LEGACY_JOIN_KEY = 'host-join-notifications';
const ROOM_ID = /^[a-f0-9-]{36}$/;

export type NotifySettingsState = 'loading' | 'ready' | 'error';

/**
 * The person's notification settings where this page runs: the desktop app's, kept by the daemon (the local page), or
 * this browser's own, kept in its storage (the hosted site). Each room's message level sits beside them. A change shows
 * at once and is saved behind it; a save that fails puts the last saved value back and says so.
 */
@Service()
export class NotifySettingsStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly prefs = inject(PrefsStore);
  private readonly copy = inject(Copy);
  private readonly clock = inject(Clock);
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);

  /** Who posts the notifications these settings are for. */
  readonly surface: NotifySurface = this.plane.isLocal ? 'desktop' : 'browser';

  private readonly _settings = signal<NotifySettings>(defaultNotifySettings());
  private readonly _levels = signal<Readonly<Record<string, NotifyLevel>>>({});
  private readonly _state = signal<NotifySettingsState>(this.plane.isLocal ? 'loading' : 'ready');
  private readonly _saveFailed = signal(false);
  private readonly _saved = signal(false);
  private readonly _appPosts = signal(true);
  /** The language the daemon writes the notifications in, as it last said. */
  private readonly appLocale = signal<string | null>(null);
  private saves = 0;

  readonly settings = this._settings.asReadonly();
  readonly levels = this._levels.asReadonly();
  readonly state = this._state.asReadonly();
  readonly saveFailed = this._saveFailed.asReadonly();
  /** The last change was saved (until the next one starts). */
  readonly saved = this._saved.asReadonly();
  /** The desktop app posts notifications: false when the daemon runs without the app. */
  readonly appPosts = this._appPosts.asReadonly();
  /** Paused or in the quiet hours right now, to the minute. */
  readonly held = computed(() => notifyHeld(this._settings(), this.clock.minute()));
  readonly pausedUntil = computed(() => {
    const until = this._settings().pausedUntil;
    return until > this.clock.minute() ? until : 0;
  });

  constructor() {
    if (this.plane.isLocal) {
      void this.load();
      // The daemon writes the notifications, so it has to know the language the page is read in.
      effect(() => {
        const lang = this.copy.lang(), known = this.appLocale();
        if (known === null || known === lang) return;
        untracked(() => {
          const api = this.plane.roomNotifications;
          if (!api?.saveSettings) return;
          this.appLocale.set(lang);
          void api.saveSettings({ locale: lang }).catch(() => undefined);
        });
      });
      return;
    }
    this.readStored();
    const win = this.doc.defaultView;
    if (!win) return;
    // Another tab of this browser changed them.
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === `${STORAGE_PREFIXES.pref}${SETTINGS_KEY}` || event.key === `${STORAGE_PREFIXES.pref}${LEVELS_KEY}`) this.readStored();
    };
    win.addEventListener('storage', onStorage);
    this.destroyRef.onDestroy(() => {
      win.removeEventListener('storage', onStorage);
    });
  }

  /** Reads the desktop app's settings again (the local page only): after a failed read, or when Settings opens. */
  async load(): Promise<void> {
    const api = this.plane.roomNotifications;
    if (!this.plane.isLocal) return;
    if (!api?.settings) {
      this._state.set('error');
      return;
    }
    const seq = ++this.saves;
    if (this._state() !== 'ready') this._state.set('loading');
    try {
      const answer = await api.settings();
      if (seq !== this.saves) return;
      this._settings.set(normalizeNotifySettings(answer.settings));
      this._levels.set(answer.rooms);
      this._appPosts.set(answer.available !== false);
      this.appLocale.set(answer.locale);
      this._state.set('ready');
    } catch {
      if (seq === this.saves) this._state.set('error');
    }
  }

  /** Whether a kind may be told now: its switch, the master switch, a pause and the quiet hours. */
  allows(kind: NotifyKind, now = Date.now()): boolean {
    return notifyAllows(this._settings(), kind, now);
  }

  silent(tier: NotifyTier): boolean {
    return notifySilent(this._settings(), tier);
  }

  /** Which messages of a room notify: those for the person unless they chose otherwise. */
  levelOf(roomId: string): NotifyLevel {
    const levels = this._levels();
    return Object.hasOwn(levels, roomId) ? levels[roomId] : 'mentions';
  }

  update(patch: Partial<NotifySettings>): void {
    void this.save(normalizeNotifySettings({ ...this._settings(), ...patch }));
  }

  setKind(kind: NotifyKind, on: boolean): void {
    this.update({ kinds: { ...this._settings().kinds, [kind]: on } });
  }

  /** Sets a room's level; rejects when it could not be saved, with the level left as it was. */
  async setLevel(roomId: string, level: NotifyLevel): Promise<void> {
    const before = this._levels();
    const next = { ...before };
    if (level === 'mentions') Reflect.deleteProperty(next, roomId);
    else next[roomId] = level;
    this._levels.set(next);
    this._saved.set(false);
    this._saveFailed.set(false);
    try {
      if (this.plane.isLocal) {
        const api = this.plane.roomNotifications;
        if (!api) throw new Error('unavailable');
        await api.save(roomId, level);
      } else {
        this.prefs.writeLocalPref(LEVELS_KEY, Object.keys(next).length ? next : null);
      }
      this._saved.set(true);
    } catch (error) {
      await this.rendered();
      this._levels.set(before);
      this._saveFailed.set(true);
      throw error;
    }
  }

  private async save(next: NotifySettings): Promise<void> {
    const before = this._settings(), seq = ++this.saves;
    this._settings.set(next);
    this._saved.set(false);
    this._saveFailed.set(false);
    if (!this.plane.isLocal) {
      const changed = JSON.stringify(next) !== JSON.stringify(defaultNotifySettings());
      this.prefs.writeLocalPref(SETTINGS_KEY, changed ? next : null);
      this._saved.set(true);
      return;
    }
    try {
      const api = this.plane.roomNotifications;
      if (!api?.saveSettings) throw new Error('unavailable');
      const answer = await api.saveSettings({ settings: next });
      // A newer change is on its way: its answer is the one to keep.
      if (seq !== this.saves) return;
      this._settings.set(normalizeNotifySettings(answer.settings));
      this._saved.set(true);
    } catch {
      await this.rendered();
      if (seq !== this.saves) return;
      this._settings.set(before);
      this._saveFailed.set(true);
    }
  }

  /**
   * Resolves once the page has drawn the change being undone. A control keeps what the person set until its input
   * changes, so a value put back before it was ever drawn would leave the control showing what was refused.
   */
  private rendered(): Promise<void> {
    return new Promise(resolve => {
      // Nothing may be on screen to draw it (the store is used without a page): then the wait ends by itself.
      const cancel = scheduleTimeout(resolve, 250);
      afterNextRender(
        () => {
          cancel();
          resolve();
        },
        { injector: this.injector }
      );
    });
  }

  private readStored(): void {
    const stored = this.prefs.readLocalPref(SETTINGS_KEY);
    let settings = normalizeNotifySettings(stored);
    // Someone who turned the old join-request switch off said no to exactly that.
    if (stored === undefined && this.prefs.readLocalPref(LEGACY_JOIN_KEY) === false) {
      settings = normalizeNotifySettings({ ...settings, kinds: { 'join-request': false } });
    }
    this._settings.set(settings);
    const levels = this.prefs.readLocalPref(LEVELS_KEY);
    const out: Record<string, NotifyLevel> = {};
    if (levels && typeof levels === 'object' && !Array.isArray(levels)) {
      for (const [roomId, level] of Object.entries(levels)) {
        if (ROOM_ID.test(roomId) && NOTIFY_LEVELS.includes(level as NotifyLevel) && level !== 'mentions') out[roomId] = level as NotifyLevel;
      }
    }
    this._levels.set(out);
  }
}
