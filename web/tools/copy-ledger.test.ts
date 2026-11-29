import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const webRoot = resolve(import.meta.dir, '..');
const enCommon = JSON.parse(readFileSync(join(webRoot, 'src', 'i18n', 'en', 'common.json'), 'utf8')) as {
  appName: string;
  actions: { reload: string; cancel: string; confirm: string; close: string };
  notices: { updateAvailable: string; chunkLoadFailed: string };
  locale: { label: string; browserDefault: string; english: string; ptBr: string };
  theme: { label: string; system: string; light: string; dark: string };
};

describe('copy ledger (pinned English strings)', () => {
  test('common.json preserves pinned English copy and endonyms', () => {
    expect(enCommon.appName).toBe('Meshrooms');
    expect(enCommon.actions.reload).toBe('Reload');
    expect(enCommon.actions.cancel).toBe('Cancel');
    expect(enCommon.actions.close).toBe('Close');
    expect(enCommon.locale.browserDefault).toBe('Browser default');
    expect(enCommon.locale.english).toBe('English');
    expect(enCommon.locale.ptBr).toBe('Português (Brasil)');
  });
});
