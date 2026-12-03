const cache = new Map<string, Intl.Collator>();

/**
 * Cached locale-aware natural-order collator (`file2` < `file10`, case-insensitive).
 * Lives in a standalone module so only lazy features that need natural sorting bundle it.
 */
export function naturalCollator(locale: string): Intl.Collator {
  let collator = cache.get(locale);
  if (!collator) {
    collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
    cache.set(locale, collator);
  }
  return collator;
}
