import { APP_BASE_HREF } from '@angular/common';
import { ApplicationConfig, inject, provideBrowserGlobalErrorListeners } from '@angular/core';
import {
  RouteReuseStrategy,
  TitleStrategy,
  provideRouter,
  withComponentInputBinding,
  withNavigationErrorHandler,
  withViewTransitions,
} from '@angular/router';
import { CURRENT_LANGUAGE, provideTranslation } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../i18n/catalog.generated';
import { routes } from './app.routes';
import { ENTRY_CONTEXT } from './boot/entry-context';
import { LoadFailure } from './boot/load-failure';
import { RoomRouteReuse } from './boot/room-route-reuse';
import { TabTitleStrategy } from './boot/title-strategy';
import { provideDataPlane } from './data-plane/data-plane';
import { LayoutState } from './platform/layout-state';
import { loadCatalog } from './platform/i18n/catalog-loader';
import { providePwaPersistence } from './state/prefs/pwa-pref';
import { provideThemePersistence } from './state/prefs/theme-pref';

const supportedLangs = typeof MR_LOCALES !== 'undefined' ? [...MR_LOCALES] : ['en', 'pt-BR'];
const isPseudo = typeof MR_I18N_PSEUDO !== 'undefined' && MR_I18N_PSEUDO;
const isStrict = typeof MR_I18N_STRICT !== 'undefined' && MR_I18N_STRICT;

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideTranslation({
      defaultLang: 'en',
      supportedLangs,
      fallbackChain: isPseudo ? { 'en-XA': ['en'] } : {},
      coreNamespaces: [...BOOT_NAMESPACES],
      loaderFactory: () => {
        const failure = inject(LoadFailure);
        return (lang, ns) =>
          loadCatalog(lang, ns).catch((err: unknown) => {
            failure.fromChunk(err);
            throw err;
          });
      },
      detectLanguage: false,
      missingKeyHandler: (key, { lang }) => {
        if (isStrict) console.error(`[i18n] missing ${lang} ${key}`);
        return key;
      },
    }),
    {
      provide: CURRENT_LANGUAGE,
      useFactory: () => inject(ENTRY_CONTEXT, { optional: true })?.locale ?? 'en',
    },
    provideThemePersistence(),
    providePwaPersistence(),
    provideDataPlane(),
    provideRouter(
      routes,
      withComponentInputBinding(),
      withViewTransitions({
        skipInitialTransition: true,
        onViewTransitionCreated: ({ transition }) => {
          if (inject(LayoutState).reducedMotion()) {
            transition.skipTransition();
          }
        },
      }),
      withNavigationErrorHandler(error => {
        inject(LoadFailure).fromNavigation(error);
      })
    ),
    { provide: APP_BASE_HREF, useValue: '/' },
    { provide: TitleStrategy, useClass: TabTitleStrategy },
    { provide: RouteReuseStrategy, useClass: RoomRouteReuse },
  ],
};
