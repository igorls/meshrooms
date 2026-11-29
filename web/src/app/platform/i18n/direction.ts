const RTL_LOCALES = new Set(['ar', 'ar-xb', 'he', 'fa', 'ur']);

export function isRtlLocale(locale: string): boolean {
  const base = locale.toLowerCase().split('-')[0];
  return RTL_LOCALES.has(locale.toLowerCase()) || RTL_LOCALES.has(base);
}
