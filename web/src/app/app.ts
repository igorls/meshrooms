import { Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { PwaService } from './platform/pwa.service';
import { ThemeStore } from './platform/theme-store';
import { LocaleStore } from './state/prefs/locale-store';

@Component({
  selector: 'mr-root',
  imports: [RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  private readonly _theme = inject(ThemeStore);
  private readonly _locale = inject(LocaleStore);
  private readonly _pwa = inject(PwaService);
}
