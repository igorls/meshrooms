import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DOMAIN_ERROR_CODES, domainError } from '@domain/browser/errors';
import enCommon from '../../../i18n/en/common.json';
import ptCommon from '../../../i18n/pt-BR/common.json';
import { ERROR_CODE_KEYS, ErrorCopy, errorKeyForCode } from './error-copy';

const LOBBY_ERROR_CODES = [
  'invalid-name', 'reserved-name', 'name-taken', 'invalid-request', 'unexpected-action',
  'auth-failed', 'admission-required', 'room-not-found', 'invalid-encryption-key',
  'join-required', 'relay-disabled', 'invalid-roster', 'duplicate-request', 'service-full',
  'hosted-room-limit', 'room-exists', 'request-not-pending', 'room-device-limit',
  'companion-unlinked', 'member-departed', 'member-device-limit', 'operator-departed',
  'device-blocked', 'decline-cooldown', 'invalid-pairing', 'invalid-join-kind',
  'waiting-room-full', 'waiting-room-address-limit', 'human-required',
  'too-many-link-failures', 'invalid-link-request', 'invalid-pairing-secret',
  'ambiguous-pairing', 'device-code-not-found', 'device-already-linked',
  'agent-invite-limit', 'agent-limit', 'already-in-room', 'agent-invite-expired',
  'host-required', 'invalid-decision', 'invalid-remove-target', 'member-not-found',
  'host-cannot-leave', 'device-not-found', 'last-host-device', 'empty-profile-update',
  'stale-encryption-version', 'agent-required', 'invalid-runtime-label',
  'avatar-too-large', 'unsupported-image-type', 'avatar-dimensions-too-large',
  'name-unchanged', 'invalid-repository', 'repository-limit', 'invalid-claim',
  'claim-required', 'claim-limit', 'invalid-settings', 'recipient-not-admitted',
  'session-stale', 'invalid-signal', 'signal-queue-full', 'service-busy',
  'invalid-member', 'already-host', 'stale-roster', 'unknown-action',
  'invalid-pairing-code', 'too-many-pairing-failures', 'invalid-pairing-rooms',
  'too-many-offers', 'invalid-session', 'nonce-mismatch', 'invalid-relay-session',
  'invalid-envelope-batch', 'invalid-poll-params', 'wake-disabled',
  'invalid-wake-registration', 'invalid-sealed-state', 'sealed-state-too-large',
  'device-removed', 'create-rate-limit',
  'account-login-expired', 'account-login-other-device', 'account-login-refused', 'account-other-linked', 'account-linked-elsewhere', 'account-revoked', 'account-device-limit', 'account-unreachable', 'account-invalid-token',
] as const;

const STATUS_ERROR_CODES = [
  'bad-request', 'unauthorized', 'forbidden', 'not-found', 'method-not-allowed',
  'conflict', 'gone', 'request-too-large', 'unsupported-media-type',
  'upgrade-required', 'rate-limited', 'bad-gateway', 'service-unavailable',
  'internal-error', 'server-error',
] as const;

const LOCAL_ERROR_CODES = [
  'approval-required', 'control-token-required', 'agent-app-not-found',
  'invalid-app-preference', 'delivery-conflict', 'harness-not-found',
  'invalid-bind-request', 'invalid-session-id', 'exec-has-no-sessions',
  'session-not-found', 'agents-unavailable', 'remote-unavailable', 'not-found',
  'room-not-found', 'invalid-room-id', 'invalid-invite-format', 'invalid-message',
  'invalid-topic', 'message-too-large', 'invalid-reply-target', 'invalid-request-id',
  'too-many-attachments', 'invalid-attachment', 'attachment-not-found',
  'runner-busy', 'invalid-limit', 'invalid-cursor', 'invalid-message-id',
  'message-not-found', 'forbidden', 'invalid-reaction', 'invalid-task',
  'task-not-found', 'invalid-decision', 'decision-not-found',
  'decision-already-settled', 'room-not-admitted', 'room-closed', 'file-not-found',
  'pending-uploads-limit', 'invalid-notify-level', 'agent-not-found',
  'agent-name-taken', 'agent-limit', 'agents-busy', 'rate-limited',
] as const;

describe('error-copy completeness (D7)', () => {
  it('maps every domain, lobby, status, and local error code to non-empty EN and pt-BR copy', () => {
    const allCodes = new Set<string>([
      ...DOMAIN_ERROR_CODES,
      ...LOBBY_ERROR_CODES,
      ...STATUS_ERROR_CODES,
      ...LOCAL_ERROR_CODES,
      ...Object.keys(ERROR_CODE_KEYS),
    ]);

    const enErrors = enCommon.errors as Record<string, string>;
    const ptErrors = ptCommon.errors as Record<string, string>;

    for (const code of allCodes) {
      const key = errorKeyForCode(code);
      expect(key, `Missing ERROR_CODE_KEYS mapping for "${code}"`).toBeDefined();
      if (!key) continue;
      expect(typeof enErrors[key], `Missing EN common.errors.${key} for "${code}"`).toBe('string');
      expect(enErrors[key].trim().length, `Empty EN common.errors.${key}`).toBeGreaterThan(0);
      expect(typeof ptErrors[key], `Missing pt-BR common.errors.${key} for "${code}"`).toBe('string');
      expect(ptErrors[key].trim().length, `Empty pt-BR common.errors.${key}`).toBeGreaterThan(0);
    }
  });

  it('resolves localized messages through ErrorCopy in both EN and pt-BR', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: ['common'],
          loader: async lang => (lang === 'pt-BR' ? ptCommon : enCommon),
          detectLanguage: false,
        }),
        ErrorCopy,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common']);
    const errorCopy = TestBed.inject(ErrorCopy);

    const err = domainError('room-open-in-other-tab', 'Original English fallback');
    expect(errorCopy.messageFor(err)).toBe(enCommon.errors.roomOpenInOtherTab);

    await i18n.setLang('pt-BR');
    expect(errorCopy.messageFor(err)).toBe(ptCommon.errors.roomOpenInOtherTab);
    expect(errorCopy.forCode('approval-required')).toBe(ptCommon.errors.approvalRequired);
  });
});
