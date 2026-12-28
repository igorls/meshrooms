import { DOCUMENT } from '@angular/common';
import { DestroyRef, InjectionToken, Service, computed, effect, inject, signal } from '@angular/core';
import { DARK_SCHEME } from './breakpoints';

export type ThemeChoice = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';
/** Which palette the app wears when it is dark: Navy (the default, the brand's rail colour) or Graphite. */
export type DarkPalette = 'graphite' | 'navy';
/** The palette actually on screen: light, or one of the dark palettes. */
export type Appearance = 'light' | DarkPalette;

export interface ThemePersistence {
  read(): ThemeChoice;
  write(choice: ThemeChoice): void;
  readDarkPalette?(): DarkPalette;
  writeDarkPalette?(palette: DarkPalette): void;
}

export const THEME_PERSISTENCE = new InjectionToken<ThemePersistence>('THEME_PERSISTENCE');

@Service()
export class ThemeStore {
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly persistence = inject(THEME_PERSISTENCE, { optional: true });

  private readonly _systemDark = signal(false);
  private readonly _choice = signal<ThemeChoice>(this.persistence?.read() ?? 'system');

  private readonly _darkPalette = signal<DarkPalette>(this.persistence?.readDarkPalette?.() ?? 'navy');

  readonly choice = this._choice.asReadonly();
  readonly darkPalette = this._darkPalette.asReadonly();
  readonly resolved = computed<ResolvedTheme>(() => {
    const c = this._choice();
    if (c === 'light' || c === 'dark') return c;
    return this._systemDark() ? 'dark' : 'light';
  });
  /** Changes whenever the colours on screen do, including a switch between dark palettes. */
  readonly appearance = computed<Appearance>(() => (this.resolved() === 'dark' ? this._darkPalette() : 'light'));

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

    effect(() => {
      const palette = this._darkPalette();
      const root = this.doc.documentElement;
      if (palette === 'navy') {
        root.removeAttribute('data-dark-palette');
      } else {
        root.setAttribute('data-dark-palette', palette);
      }
    });
  }

  choose(next: ThemeChoice): void {
    this._choice.set(next);
    this.persistence?.write(next);
  }

  chooseDarkPalette(next: DarkPalette): void {
    this._darkPalette.set(next);
    this.persistence?.writeDarkPalette?.(next);
  }
}
