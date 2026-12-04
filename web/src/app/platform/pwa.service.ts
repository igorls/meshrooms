import { DOCUMENT } from '@angular/common';
import { DestroyRef, InjectionToken, Service, computed, inject, isDevMode, signal } from '@angular/core';

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: readonly string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt: () => Promise<void>;
}

export interface PwaPersistence {
  readDismissed(): boolean;
  writeDismissed(dismissed: boolean): void;
}

export const PWA_PERSISTENCE = new InjectionToken<PwaPersistence>('PWA_PERSISTENCE');

export interface PwaConfig {
  /** Override whether service worker registration runs (defaults to production, secure context, non-local page). */
  readonly registerServiceWorker?: boolean;
  /** Throttle interval for visibility/focus update checks in ms (defaults to 30 minutes). */
  readonly updateCheckIntervalMs?: number;
  /** Override clock for testing. */
  readonly now?: () => number;
}

export const PWA_CONFIG = new InjectionToken<PwaConfig>('PWA_CONFIG');

export const UPDATE_CHECK_INTERVAL_MS = 30 * 60_000;

function detectStandalone(win: Window | null | undefined): boolean {
  if (!win) return false;
  if (typeof win.matchMedia === 'function') {
    if (win.matchMedia('(display-mode: standalone)').matches) return true;
    if (win.matchMedia('(display-mode: window-controls-overlay)').matches) return true;
  }
  return (win.navigator as { standalone?: boolean } | undefined)?.standalone === true;
}

function detectIosSafari(win: Window | null | undefined): boolean {
  const nav = win?.navigator;
  if (!nav) return false;
  const ua = nav.userAgent || '';
  const isIosDevice =
    /iPad|iPhone|iPod/i.test(ua) || (/Macintosh/i.test(ua) && (nav.maxTouchPoints || 0) > 1);
  if (!isIosDevice) return false;
  return /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(ua);
}

/**
 * Progressive Web App lifecycle: service worker registration and throttled update checks,
 * calm install prompt capture, standalone mode detection, and iOS Safari home-screen hints.
 */
@Service()
export class PwaService {
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly persistence = inject(PWA_PERSISTENCE, { optional: true });
  private readonly config = inject(PWA_CONFIG, { optional: true });

  private readonly now = this.config?.now ?? Date.now;
  private readonly updateCheckIntervalMs =
    this.config?.updateCheckIntervalMs ?? UPDATE_CHECK_INTERVAL_MS;

  private readonly _deferredPrompt = signal<BeforeInstallPromptEvent | null>(null);
  private readonly _isStandalone = signal<boolean>(detectStandalone(this.doc.defaultView));
  private readonly _isIosSafari = signal<boolean>(detectIosSafari(this.doc.defaultView));
  private readonly _installDismissed = signal<boolean>(this.persistence?.readDismissed() ?? false);
  private readonly _updateAvailable = signal<boolean>(false);

  private registration: ServiceWorkerRegistration | null = null;
  private lastUpdateCheckAt = 0;
  private reloadingOnControllerChange = false;
  private destroyed = false;

  /** True when running as an installed standalone PWA. */
  readonly isStandalone = this._isStandalone.asReadonly();
  /** True when the user previously dismissed the inline install prompt. */
  readonly installDismissed = this._installDismissed.asReadonly();
  /** True when an install prompt is captured and the app is not already standalone (ignores dismissal, for Settings). */
  readonly canPromptInstall = computed(() => !this._isStandalone() && this._deferredPrompt() !== null);
  /** True when an install button should be surfaced inline (captured prompt, not standalone, not dismissed). */
  readonly canInstall = computed(() => this.canPromptInstall() && !this._installDismissed());
  /** True on iOS Safari when not running standalone. */
  readonly isIosInstallHint = computed(() => !this._isStandalone() && this._isIosSafari());
  /** True when a new service worker is installed and waiting to activate. */
  readonly updateAvailable = this._updateAvailable.asReadonly();

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
    });

    const win = this.doc.defaultView;
    if (!win) return;

    this.observeInstallEvents(win);
    this.observeDisplayMode(win);
    this.registerServiceWorker(win);
  }

  /** Prompts the browser's native install sheet when available. */
  async promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    const promptEvent = this._deferredPrompt();
    if (!promptEvent) return 'unavailable';
    this._deferredPrompt.set(null);
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice.outcome === 'accepted') {
        this._isStandalone.set(true);
      }
      return choice.outcome;
    } catch {
      return 'unavailable';
    }
  }

  /** Persists dismissal of the inline install prompt so it stays unobtrusive. */
  dismissInstall(): void {
    this._installDismissed.set(true);
    this.persistence?.writeDismissed(true);
  }

  /** Updates the PWA app icon badge when supported by the browser (no-op otherwise). */
  setAppBadge(count: number): void {
    const nav = this.doc.defaultView?.navigator;
    if (!nav) return;
    try {
      if (count > 0 && typeof nav.setAppBadge === 'function') {
        void nav.setAppBadge(count).catch(() => undefined);
      } else if (count <= 0 && typeof nav.clearAppBadge === 'function') {
        void nav.clearAppBadge().catch(() => undefined);
      }
    } catch {
      // Badging API unavailable or rejected in this browsing context.
    }
  }

  /** Triggers a service worker update check, throttled to once per updateCheckIntervalMs unless forced. */
  async checkForUpdate(force = false): Promise<boolean> {
    const reg = this.registration;
    if (!reg) return false;
    const current = this.now();
    if (
      !force &&
      this.lastUpdateCheckAt > 0 &&
      current - this.lastUpdateCheckAt < this.updateCheckIntervalMs
    ) {
      return false;
    }
    this.lastUpdateCheckAt = current;
    try {
      await reg.update();
      return true;
    } catch {
      return false;
    }
  }

  /** Activates a waiting service worker and reloads once it takes control. */
  applyUpdate(): void {
    const win = this.doc.defaultView;
    const sw = win?.navigator.serviceWorker;
    const waiting = this.registration?.waiting;
    if (waiting && sw) {
      if (!this.reloadingOnControllerChange) {
        this.reloadingOnControllerChange = true;
        const onControllerChange = () => {
          sw.removeEventListener('controllerchange', onControllerChange);
          win.location.reload();
        };
        sw.addEventListener('controllerchange', onControllerChange);
        this.destroyRef.onDestroy(() => {
          sw.removeEventListener('controllerchange', onControllerChange);
        });
      }
      waiting.postMessage({ type: 'SKIP_WAITING' });
      return;
    }
    win?.location.reload();
  }

  private observeInstallEvents(win: Window): void {
    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      this._deferredPrompt.set(event as BeforeInstallPromptEvent);
    };
    const onAppInstalled = () => {
      this._deferredPrompt.set(null);
      this._isStandalone.set(true);
    };
    win.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    win.addEventListener('appinstalled', onAppInstalled);
    this.destroyRef.onDestroy(() => {
      win.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      win.removeEventListener('appinstalled', onAppInstalled);
    });
  }

  private observeDisplayMode(win: Window): void {
    if (typeof win.matchMedia !== 'function') return;
    const queries = ['(display-mode: standalone)', '(display-mode: window-controls-overlay)'];
    const cleanups: Array<() => void> = [];
    for (const query of queries) {
      const mql = win.matchMedia(query);
      const onChange = () => {
        this._isStandalone.set(detectStandalone(win));
      };
      mql.addEventListener('change', onChange);
      cleanups.push(() => {
        mql.removeEventListener('change', onChange);
      });
    }
    this.destroyRef.onDestroy(() => {
      for (const cleanup of cleanups) cleanup();
    });
  }

  private registerServiceWorker(win: Window): void {
    const sw = win.navigator.serviceWorker as ServiceWorkerContainer | undefined;
    if (!sw || typeof sw.register !== 'function') return;

    const isLocalPage = Boolean(
      this.doc.querySelector('meta[name="meshrooms-source"][content="local"]')
    );
    const shouldRegister =
      this.config?.registerServiceWorker ??
      (!isDevMode() && !isLocalPage && win.isSecureContext);
    if (!shouldRegister) return;

    void sw
      .register('/sw.js', { scope: '/' })
      .then(reg => {
        if (this.destroyed) return;
        this.registration = reg;
        this.lastUpdateCheckAt = this.now();
        this.bindRegistration(reg, sw, win);
      })
      .catch(() => undefined);
  }

  private bindRegistration(
    reg: ServiceWorkerRegistration,
    sw: ServiceWorkerContainer,
    win: Window
  ): void {
    if (reg.waiting && sw.controller) {
      this._updateAvailable.set(true);
    }

    const watchWorker = (worker: ServiceWorker | null) => {
      if (!worker) return;
      const onStateChange = () => {
        if (worker.state === 'installed' && sw.controller) {
          this._updateAvailable.set(true);
        }
      };
      worker.addEventListener('statechange', onStateChange);
      this.destroyRef.onDestroy(() => {
        worker.removeEventListener('statechange', onStateChange);
      });
    };

    watchWorker(reg.installing);
    const onUpdateFound = () => {
      watchWorker(reg.installing);
    };
    reg.addEventListener('updatefound', onUpdateFound);

    const onFocus = () => {
      void this.checkForUpdate();
    };
    const onVisibilityChange = () => {
      if (this.doc.visibilityState === 'visible') {
        void this.checkForUpdate();
      }
    };
    win.addEventListener('focus', onFocus);
    this.doc.addEventListener('visibilitychange', onVisibilityChange);

    this.destroyRef.onDestroy(() => {
      reg.removeEventListener('updatefound', onUpdateFound);
      win.removeEventListener('focus', onFocus);
      this.doc.removeEventListener('visibilitychange', onVisibilityChange);
    });
  }
}
