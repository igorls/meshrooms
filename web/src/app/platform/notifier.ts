import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, inject, signal } from '@angular/core';

/** What the browser says about notifications for this site; `unsupported` where it has none to offer. */
export type NotePermission = 'default' | 'granted' | 'denied' | 'unsupported';

/** What a click on a notification opens: a route of this app and, in it, what the room shows first. */
export interface NoteLink {
  readonly path: string;
  readonly target?: unknown;
}

export interface NotePost extends NoteLink {
  /** Names what the notification is about: a later one with the same tag replaces it, and `withdraw` takes it down. */
  readonly tag: string;
  readonly title: string;
  readonly body: string;
  readonly silent: boolean;
  /** Stays on screen until the person dismisses it. */
  readonly sticky: boolean;
}

/** The message the service worker sends the page when a notification is clicked (web/public/sw.js). */
const OPEN_MESSAGE = 'NOTIFICATION_OPEN';
const ICON = '/icons/icon-192.png';

type NoteWindow = Window & { Notification?: typeof Notification };

/**
 * The browser's notifications, in one place. A notification is shown through the service worker when the page has
 * one (the only way that works on Android, and the one that survives the page), and from the page itself otherwise.
 * Permission is asked only from `request`, which a press calls: never when the page loads.
 */
@Service()
export class Notifier {
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);

  private readonly _permission = signal<NotePermission>(this.read());
  private readonly shown = new Map<string, Notification>();
  private opener: ((link: NoteLink) => void) | undefined;

  readonly permission = this._permission.asReadonly();

  constructor() {
    const win = this.doc.defaultView as NoteWindow | null;
    if (!win) return;
    const sw = this.workers();
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; path?: unknown; target?: unknown } | null;
      if (data?.type === OPEN_MESSAGE && typeof data.path === 'string') this.open({ path: data.path, target: data.target });
    };
    sw?.addEventListener('message', onMessage);
    // Granted or blocked in the browser's own settings while the page is open: read again when the person comes back.
    const onFocus = () => {
      this.refresh();
    };
    win.addEventListener('focus', onFocus);
    this.destroyRef.onDestroy(() => {
      sw?.removeEventListener('message', onMessage);
      win.removeEventListener('focus', onFocus);
    });
  }

  /** Who is told when the person clicks a notification. */
  onOpen(opener: (link: NoteLink) => void): void {
    this.opener = opener;
  }

  refresh(): void {
    this._permission.set(this.read());
  }

  /** Asks the browser for permission. Call it from a press only. */
  async request(): Promise<NotePermission> {
    const ctor = (this.doc.defaultView as NoteWindow | null)?.Notification;
    if (!ctor) return 'unsupported';
    if (ctor.permission === 'default') {
      try {
        await ctor.requestPermission();
      } catch {
        // Some browsers reject the request outside a press; the state read below says what stands.
      }
    }
    this.refresh();
    return this._permission();
  }

  /** Shows a notification. False when the browser would not: no permission, or no way to show one. */
  async post(note: NotePost): Promise<boolean> {
    const win = this.doc.defaultView as NoteWindow | null;
    const ctor = win?.Notification;
    if (!win || !ctor || ctor.permission !== 'granted') return false;
    const options = {
      body: note.body,
      tag: note.tag,
      silent: note.silent,
      requireInteraction: note.sticky,
      // Replacing a notification is silent unless asked otherwise: one that may ring rings again.
      renotify: !note.silent,
      icon: ICON,
      badge: ICON,
      data: { path: note.path, target: note.target ?? null },
    } as NotificationOptions;
    try {
      const registration = await this.registration();
      if (registration) {
        await registration.showNotification(note.title, options);
        return true;
      }
    } catch {
      // No worker to show it: the page does, below.
    }
    try {
      const shown = new ctor(note.title, options);
      shown.onclick = () => {
        win.focus();
        this.open(note);
        shown.close();
      };
      shown.onclose = () => {
        if (this.shown.get(note.tag) === shown) this.shown.delete(note.tag);
      };
      this.shown.set(note.tag, shown);
      return true;
    } catch {
      // Android's browsers refuse notifications made by a page.
      return false;
    }
  }

  /** Takes down the notification with this tag: what it told is settled. */
  async withdraw(tag: string): Promise<void> {
    this.shown.get(tag)?.close();
    this.shown.delete(tag);
    try {
      const registration = await this.registration();
      for (const shown of (await registration?.getNotifications({ tag })) ?? []) shown.close();
    } catch {
      // Nothing to take down.
    }
  }

  private open(link: NoteLink): void {
    this.opener?.({ path: link.path, target: link.target });
  }

  private read(): NotePermission {
    const ctor = (this.doc.defaultView as NoteWindow | null)?.Notification;
    return ctor ? ctor.permission : 'unsupported';
  }

  private workers(): ServiceWorkerContainer | undefined {
    const win = this.doc.defaultView;
    if (!win) return undefined;
    // Absent outside a secure context, whatever the type says.
    const workers = win.navigator.serviceWorker as ServiceWorkerContainer | undefined;
    return workers;
  }

  /** This page's active service worker registration, when it has one. */
  private async registration(): Promise<ServiceWorkerRegistration | undefined> {
    const registration = await this.workers()?.getRegistration();
    return registration?.active ? registration : undefined;
  }
}
