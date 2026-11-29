import { bootstrapApplication } from '@angular/platform-browser';
import { App } from './app/app';
import { appConfig } from './app/app.config';
import { ENTRY_CONTEXT, resolveEntryContext } from './app/boot/entry-context';
import { loadCatalog } from './app/platform/i18n/catalog-loader';
import { FORMAT_LOCALE } from './app/platform/i18n/formatters';

const entry = resolveEntryContext(document, window);

if (entry.locale !== 'en') {
  void loadCatalog(entry.locale, 'common').catch(() => undefined);
}

bootstrapApplication(App, {
  ...appConfig,
  providers: [
    ...appConfig.providers,
    { provide: ENTRY_CONTEXT, useValue: entry },
    { provide: FORMAT_LOCALE, useValue: entry.formatLocale },
  ],
}).catch(err => console.error(err));
