import { describe, expect, test } from 'bun:test';
import { cleanDisplayName, confusableSkeleton, deviceFingerprint, encode, foldDisplayName, hasMixedConfusableScripts, isReservedDisplayName, MIN_PROTOCOL_VERSION, PROTOCOL_HEADER, PROTOCOL_VERSION, signerOf, UPGRADE_REQUIRED, verify, type FormerDevice } from './protocol';

describe('who may still sign a relayed record', () => {
  const current = { id: 'now', publicKey: 'k-now', memberId: 'sam', label: 'Desktop', admittedAt: 1 };
  const left: FormerDevice = { id: 'left', publicKey: 'k-left', memberId: 'sam', retiredAt: 1000 };
  const revoked: FormerDevice = { id: 'lost', publicKey: 'k-lost', memberId: 'sam', retiredAt: 1000, revoked: true };
  const legacy: FormerDevice = { id: 'old', publicKey: 'k-old', memberId: 'sam' };
  const status = { devices: [current], formerDevices: [left, revoked, legacy] };

  test('a device in the room signs at any time', () => {
    expect(signerOf(status, 'now', 5000)?.publicKey).toBe('k-now');
  });
  test('a device that left from itself signs up to when it left', () => {
    expect(signerOf(status, 'left', 1000)?.publicKey).toBe('k-left');
    expect(signerOf(status, 'left', 1001)).toBeUndefined();
    expect(signerOf(status, 'left', 'soon')).toBeUndefined();
  });
  test('a revoked device signs nothing more, even dated before its removal', () => {
    expect(signerOf(status, 'lost', 1)).toBeUndefined();
  });
  test('a former device kept before removals were stamped verifies as before', () => {
    expect(signerOf(status, 'old', 9e15)?.publicKey).toBe('k-old');
  });
  test('an unknown device, or no status yet, signs nothing', () => {
    expect(signerOf(status, 'stranger', 1)).toBeUndefined();
    expect(signerOf(undefined, 'now', 1)).toBeUndefined();
  });
});

describe('SEC-8 display-name normalization and device fingerprints', () => {
  test('cleanDisplayName normalizes NFKC, strips control/format/default-ignorable/filler chars while preserving emoji variation selectors, and collapses whitespace', () => {
    expect(cleanDisplayName('  Alex   Smith  ')).toBe('Alex Smith');
    expect(cleanDisplayName('Ａｌｅｘ')).toBe('Alex');
    expect(cleanDisplayName('A\u200blex\u200c\u200d\ufeff')).toBe('Alex');
    expect(cleanDisplayName('\u202eAlex\u202c')).toBe('Alex');
    expect(cleanDisplayName('A\u0000l\u001fe\u007fx')).toBe('Alex');
    expect(cleanDisplayName('Ada\u3164')).toBe('Ada');
    expect(cleanDisplayName('A\u115fd\u1160a\uffa0')).toBe('Ada');
    expect(cleanDisplayName('Ada\u2800')).toBe('Ada');
    expect(cleanDisplayName('Alex\u2800M.')).toBe('Alex M.');
    expect(cleanDisplayName('A\u034fda')).toBe('Ada');
    expect(cleanDisplayName('Kai ❤️')).toBe('Kai ❤️');
    expect(cleanDisplayName('Kai \u2764\ufe0e')).toBe('Kai \u2764\ufe0e');
    expect(cleanDisplayName('\ufe0f\ufe0e')).toBe('');
    // A variation selector survives only right after an emoji, so it can't pad a name invisibly.
    expect(cleanDisplayName('Ada\ufe0f\ufe0f')).toBe('Ada');
    expect(cleanDisplayName('Kai \u2764\ufe0f\ufe0f')).toBe('Kai \u2764\ufe0f');
    expect(cleanDisplayName('cafe\u0301')).toBe('café');
    expect(cleanDisplayName(' \u200b\u202e\u2066\u3164\u2800\t\n ')).toBe('');
  });
  test('foldDisplayName produces matching keys for spoofing variants', () => {
    const base = foldDisplayName('Alex');
    expect(base).toBe('alex');
    expect(foldDisplayName('ALEX')).toBe(base);
    expect(foldDisplayName('  ＡＬＥＸ  ')).toBe(base);
    expect(foldDisplayName('A\u200ble\u202ex')).toBe(base);
    expect(foldDisplayName('Alex\u3164')).toBe(base);
    expect(foldDisplayName('Alex\u2800')).toBe(base);
    expect(foldDisplayName('Alex\ufe0f')).toBe(base);
    expect(foldDisplayName('Kai ❤️')).toBe(foldDisplayName('Kai ❤'));
    expect(foldDisplayName('Alex  Smith')).toBe(foldDisplayName('alex smith'));
  });
  test('confusableSkeleton, hasMixedConfusableScripts, and isReservedDisplayName block homoglyph, invisible-filler, and system-label spoofing without false positives on real names', () => {
    // Cyrillic "Аda", accented "Áda", Greek "Νina", Armenian "Bօb", Lisu "ꓮda", Cherokee "Ꭺda"/"ꭺda", small-caps "ᴀda", variation selectors, and Hangul/Braille fillers fold to Latin skeletons.
    expect(confusableSkeleton('\u0410da')).toBe('ada');
    expect(confusableSkeleton('Áda')).toBe('ada');
    expect(confusableSkeleton('Ada')).toBe('ada');
    expect(confusableSkeleton('Ada\u3164')).toBe('ada');
    expect(confusableSkeleton('Ada\u2800')).toBe('ada');
    expect(confusableSkeleton('Ada\ufe0f')).toBe('ada');
    expect(confusableSkeleton('\ua4eeda')).toBe('ada');
    expect(confusableSkeleton('\u13aada')).toBe('ada');
    expect(confusableSkeleton('\uab7ada')).toBe('ada');
    expect(confusableSkeleton('\u1d00da')).toBe('ada');
    expect(confusableSkeleton('\u039dina')).toBe('nina');
    expect(confusableSkeleton('Nina')).toBe('nina');
    expect(confusableSkeleton('\u03bdina')).toBe('vina');
    expect(confusableSkeleton('B\u0585b')).toBe('bob');
    expect(confusableSkeleton('B\u0555b')).toBe('bob');
    expect(confusableSkeleton('Bob')).toBe('bob');
    expect(confusableSkeleton('C\u0570ris')).toBe('chris');
    expect(confusableSkeleton('\u0540ugo')).toBe('hugo');
    expect(confusableSkeleton('A\u0578na')).toBe('anna');
    expect(confusableSkeleton('\u054dam')).toBe('uam');
    expect(confusableSkeleton('Jean\u2013Luc')).toBe('jean-luc');
    expect(hasMixedConfusableScripts('\u0410da')).toBe(true);
    expect(hasMixedConfusableScripts('\u039dina')).toBe(true);
    expect(hasMixedConfusableScripts('B\u0585b')).toBe(true);
    expect(hasMixedConfusableScripts('\ua4eeda')).toBe(true);
    expect(hasMixedConfusableScripts('\u13aada')).toBe(true);
    // Scripts outside the bilingual allowlist stay flagged, e.g. Canadian Syllabics "ᗅda" / "ᑭat".
    expect(hasMixedConfusableScripts('\u15c5da')).toBe(true);
    expect(hasMixedConfusableScripts('\u146dat')).toBe(true);
    expect(hasMixedConfusableScripts('Ada')).toBe(false);
    // Legitimate single-script, Hawaiian/Polynesian modifier-apostrophe, Kana prolonged-mark, and bilingual Arabic/Hebrew/Devanagari/Thai/Persian/CJK+Latin names are NOT flagged.
    for (const genuine of [
      'Иван', 'Олег', 'Νίκος', 'Ελένη', 'Μαρία', 'Արամ', 'Հայկ', 'Սոնա',
      '太郎', '花子', '田中 Taro', 'さくら Sakura', '김철수 Kim', 'João', 'Ngọc Anh', 'Kai ❤️',
      'ʻIolani', 'Kaʼiulani', 'ユーキ Yuki',
      'أحمد Ahmed', 'سارا Sara', 'דוד David', 'प्रिया Priya', 'สมชาย Somchai',
    ]) {
      expect(hasMixedConfusableScripts(genuine)).toBe(false);
      expect(isReservedDisplayName(genuine)).toBe(false);
    }
    expect(confusableSkeleton('Νίκος')).not.toBe(confusableSkeleton('Ελένη'));
    expect(confusableSkeleton('Արամ')).not.toBe(confusableSkeleton('Հայկ'));
    expect(confusableSkeleton('太郎')).not.toBe(confusableSkeleton('花子'));
    // Reserved UI pronouns & departed-author labels (including accented, filler, Unicode dash/hyphen/minus, and homoglyph variants) are blocked.
    for (const reserved of [
      'you', 'You', 'YOU', 'você', 'voce', 'Você', '\u0443\u043eu', '\u03a5\u039fu', 'y\u0585u', 'yo\u057d',
      'someone', 'alguém', 'Former member', 'FORMER  MEMBER', 'former-member', 'Former\u2010member', 'Former\u2013member', 'F\u0585rmer member',
      'Former\u2800member', 'Ex-membro', 'EX-MEMBRO', 'Ex membro', 'Ex\u3164-membro',
      'Ex\u2010membro', 'Ex\u2013membro', 'Ex\u2014membro', 'Ex\u2212membro', 'Ex\uff0dmembro', 'Ex - membro',
    ]) {
      expect(isReservedDisplayName(reserved)).toBe(true);
    }
    expect(isReservedDisplayName('Yuki')).toBe(false);
    expect(isReservedDisplayName('Alice')).toBe(false);
  });
  test('deviceFingerprint formats deterministic XXXX-XXXX uppercase hex from deviceId', () => {
    expect(deviceFingerprint('a1b2c3d4e5f6070899aabbccddeeff00')).toBe('A1B2-C3D4');
    expect(deviceFingerprint('deadbeef12345678')).toBe('DEAD-BEEF');
    expect(deviceFingerprint('a1b2c3d4e5f6070899aabbccddeeff00')).toBe(deviceFingerprint('a1b2c3d4e5f6070899aabbccddeeff00'));
    expect(deviceFingerprint('abcd')).toBe('ABCD');
  });
  test('OPS-6 protocol compatibility constants are exported', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(MIN_PROTOCOL_VERSION).toBe(1);
    expect(PROTOCOL_HEADER).toBe('x-meshrooms-protocol');
    expect(UPGRADE_REQUIRED).toBe('upgrade-required');
  });
});

describe('verify imported CryptoKey cache', () => {
  test('caches imported P-256 public keys across verify calls without affecting validity checks', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
    const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
    const sign = async (value: unknown) => Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, encode(value))).toString('base64');

    const payloadA = { kind: 'message', n: 1 };
    const payloadB = { kind: 'message', n: 2 };
    const sigA = await sign(payloadA);
    const sigB = await sign(payloadB);

    const originalImportKey = crypto.subtle.importKey.bind(crypto.subtle);
    let imports = 0;
    crypto.subtle.importKey = ((...args: Parameters<typeof crypto.subtle.importKey>) => {
      imports++;
      return originalImportKey(...args);
    }) as typeof crypto.subtle.importKey;
    try {
      expect(await verify(publicKey, payloadA, sigA)).toBe(true);
      expect(await verify(publicKey, payloadB, sigB)).toBe(true);
      expect(await verify(publicKey, { kind: 'message', n: 999 }, sigA)).toBe(false);
      expect(imports).toBe(1);
    } finally {
      crypto.subtle.importKey = originalImportKey;
    }
  });
});
