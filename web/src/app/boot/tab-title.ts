import { DOCUMENT } from '@angular/common';
import { Service, computed, effect, inject, signal } from '@angular/core';
import { Copy } from '../platform/i18n/copy';

@Service()
export class TabTitle {
  private readonly doc = inject(DOCUMENT);
  private readonly copy = inject(Copy);
  private readonly text = this.copy.select('common');

  private readonly _base = signal<string | null>(null);
  private readonly _unread = signal(0);
  private readonly _waiting = signal(0);

  readonly composed = computed(() => {
    const appName = this.text().appName || 'Meshrooms';
    const base = this._base();
    const core = base ? `${base} \u00b7 ${appName}` : appName;
    const waiting = this._waiting();
    const unread = this._unread();
    if (waiting > 0) {
      const tmpl = this.text().shell.waitingTabCount;
      const waitingLabel =
        typeof tmpl === 'string' && tmpl.length > 0
          ? this.copy.format(tmpl, { n: waiting })
          : `${String(waiting)} waiting`;
      return `(${waitingLabel}) ${core}`;
    }
    if (unread > 0) return `(${String(unread)}) ${core}`;
    return core;
  });

  constructor() {
    effect(() => {
      this.doc.title = this.composed();
    });
  }

  setBaseTitle(title: string | null): void {
    this._base.set(title);
  }

  setCounts(unread: number, waiting = 0): void {
    this._unread.set(Math.max(0, unread));
    this._waiting.set(Math.max(0, waiting));
  }
}
