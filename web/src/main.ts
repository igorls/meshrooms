import type { RoomSource } from '@domain/browser/source';
import { bootstrapApplication } from '@angular/platform-browser';
import { App } from './app/app';
import { appConfig } from './app/app.config';
import { ENTRY_CONTEXT, resolveEntryContext } from './app/boot/entry-context';
import { DATA_PLANE_FACTORY, ROOM_SOURCE } from './app/data-plane/data-plane';
import { loadCatalog } from './app/platform/i18n/catalog-loader';
import { FORMAT_LOCALE } from './app/platform/i18n/formatters';

if (typeof MR_DEV_ORIGIN !== 'undefined' && MR_DEV_ORIGIN) {
  (globalThis as { __MR_DEV_ORIGIN__?: string }).__MR_DEV_ORIGIN__ = MR_DEV_ORIGIN;
}

const entry = resolveEntryContext(document, window);

if (entry.locale !== 'en') {
  void loadCatalog(entry.locale, 'common').catch(() => undefined);
}

// Load only the room source this page uses (LocalSource for desktop-served pages, BrowserSource for the hosted site)
// alongside InThreadDataPlane so the browser/P2P stack stays out of the initial main.js bundle.
const dataPlaneDeps = Promise.all([
  import('./app/data-plane/in-thread-data-plane').then(m => m.InThreadDataPlane),
  entry.isLocal
    ? import('@domain/browser/local-source').then(m => (ticket: string | null) => new m.LocalSource(ticket))
    : import('@domain/browser/source').then(m => () => new m.BrowserSource()),
]);

dataPlaneDeps
  .then(([InThreadDataPlane, roomSource]) =>
    bootstrapApplication(App, {
      ...appConfig,
      providers: [
        ...appConfig.providers,
        { provide: ENTRY_CONTEXT, useValue: entry },
        { provide: FORMAT_LOCALE, useValue: entry.formatLocale },
        { provide: ROOM_SOURCE, useValue: roomSource },
        { provide: DATA_PLANE_FACTORY, useValue: (source: RoomSource) => new InThreadDataPlane(source) },
      ],
    })
  )
  .catch(err => console.error(err));
