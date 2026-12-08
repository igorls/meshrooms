import { describe, expect, test } from 'bun:test';
import { typedOfferCode } from './phone-pairing';

describe('the code field on the phone', () => {
  test('shows what is typed as XXXX-XXXX-XXXX-XXXX, upper case, without anything that cannot be in a code', () => {
    expect(typedOfferCode('')).toBe('');
    expect(typedOfferCode('k7m2')).toBe('K7M2');
    expect(typedOfferCode('k7m2p')).toBe('K7M2-P');
    expect(typedOfferCode('k7m2p9xq4')).toBe('K7M2-P9XQ-4');
    expect(typedOfferCode(' k7m2-p9xq-4d8f-h3nb ')).toBe('K7M2-P9XQ-4D8F-H3NB');
    expect(typedOfferCode('K7M2-P9XQ-4D8F-H3NB-EXTRA')).toBe('K7M2-P9XQ-4D8F-H3NB');
    expect(typedOfferCode('k7m2p9xq4d8fh3nb')).toBe('K7M2-P9XQ-4D8F-H3NB');
    // Pasted with the earlier grouping, or with spaces: the same code.
    expect(typedOfferCode('K7M2P-9XQ4D-8FH3N-B')).toBe('K7M2-P9XQ-4D8F-H3NB');
    expect(typedOfferCode('k7m2 p9xq 4d8f h3nb')).toBe('K7M2-P9XQ-4D8F-H3NB');
  });
  test('reads look-alikes as Crockford does and drops the letter U', () => {
    expect(typedOfferCode('oil-ooo')).toBe('0110-00');
    expect(typedOfferCode('u7u7')).toBe('77');
    expect(typedOfferCode('!!K7**')).toBe('K7');
  });
});
