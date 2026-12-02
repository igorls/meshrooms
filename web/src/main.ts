import { bootstrapApplication } from '@angular/platform-browser';
import { App } from './app/app';
import { appConfig } from './app/app.config';
import { ENTRY_CONTEXT, resolveEntryContext } from './app/boot/entry-context';
import { LOCAL_SOURCE } from './app/data-plane/data-plane';
import { loadCatalog } from './app/platform/i18n/catalog-loader';
import { FORMAT_LOCALE } from './app/platform/i18n/formatters';

const entry = resolveEntryContext(document, window);

if (entry.locale !== 'en') {
  void loadCatalog(entry.locale, 'common').catch(() => undefined);
}

// Only the page the desktop app serves talks to the local API, so only it loads that client, before the app starts.
const localSource = entry.isLocal
  ? import('@domain/browser/local-source').then(m => m.LocalSource)
  : Promise.resolve(undefined);

localSource
  .then(LocalSource => bootstrapApplication(App, {
    ...appConfig,
    providers: [
      ...appConfig.providers,
      { provide: ENTRY_CONTEXT, useValue: entry },
      { provide: FORMAT_LOCALE, useValue: entry.formatLocale },
      ...(LocalSource ? [{ provide: LOCAL_SOURCE, useValue: (ticket: string | null) => new LocalSource(ticket) }] : []),
    ],
  }))
  .catch(err => console.error(err));
