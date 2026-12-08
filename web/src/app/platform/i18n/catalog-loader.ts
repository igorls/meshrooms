import { CATALOG } from '../../../i18n/catalog.generated';

const served = new Set<string>();

export function servedNamespaces(): string[] {
  return [...served];
}

export function loadCatalog(lang: string, ns: string): Promise<Record<string, unknown>> {
  served.add(ns);
  const catalogByLang = CATALOG as Record<string, Record<string, (() => Promise<Record<string, unknown>>) | undefined> | undefined>;
  if (lang === 'en-XA' && MR_I18N_PSEUDO) {
    const enLoader = catalogByLang['en']?.[ns];
    if (!enLoader) {
      return Promise.reject(new Error(`No catalogue ${lang}/${ns}`));
    }
    return Promise.all([enLoader(), import('./pseudo')]).then(([dict, { pseudoDictionary }]) => pseudoDictionary(dict));
  }

  const load = catalogByLang[lang]?.[ns];
  if (!load) {
    return Promise.reject(new Error(`No catalogue ${lang}/${ns}`));
  }
  return load();
}
