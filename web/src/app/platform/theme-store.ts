import { DOCUMENT } from '@angular/common';
import { DestroyRef, InjectionToken, Service, computed, effect, inject, signal } from '@angular/core';
import { DARK_SCHEME } from './breakpoints';

export type ThemeChoice = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export interface ThemePersistence {
  read(): ThemeChoice;
  write(choice: ThemeChoice): void;
}

export const THEME_PERSISTENCE = new InjectionToken<ThemePersistence>('THEME_PERSISTENCE');

@Service()
export class ThemeStore {
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly persistence = inject(THEME_PERSISTENCE, { optional: true });

  private readonly _systemDark = signal(false);
  private readonly _choice = signal<ThemeChoice>(this.persistence?.read() ?? 'system');

  readonly choice = this._choice.asReadonly();
  readonly resolved = computed<ResolvedTheme>(() => {
    const c = this._choice();
    if (c === 'light' || c === 'dark') return c;
    return this._systemDark() ? 'dark' : 'light';
  });

  constructor() {
    const win = this.doc.defaultView;
    if (win && typeof win.matchMedia === 'function') {
      const mql = win.matchMedia(DARK_SCHEME);
      this._systemDark.set(mql.matches);
      const onChange = (e: MediaQueryListEvent) => {
        this._systemDark.set(e.matches);
      };
      mql.addEventListener('change', onChange);
      this.destroyRef.onDestroy(() => {
        mql.removeEventListener('change', onChange);
      });
    }

    effect(() => {
      const current = this._choice();
      const root = this.doc.documentElement;
      if (current === 'system') {
        root.removeAttribute('data-theme');
      } else {
        root.setAttribute('data-theme', current);
      }
    });
  }

  choose(next: ThemeChoice): void {
    this._choice.set(next);
    this.persistence?.write(next);
  }
}
