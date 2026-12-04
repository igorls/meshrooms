/**
 * Machine-readable error codes for user-reachable domain errors in `src/browser/`.
 * English `Error.message` strings stay unchanged for bridge and CLI compatibility;
 * the Angular UI maps `code` to localized copy (EN and pt-BR).
 */
export const DOMAIN_ERROR_CODES = [
  // Board & tasks (`board.ts`, `peers.ts`)
  'board-invalid-repository',
  'board-full',
  'task-title-invalid',
  'task-notes-too-long',
  'task-issue-invalid',
  'task-not-joined',
  'task-member-limit',

  // Decisions (`decisions.ts`, `peers.ts`)
  'decision-invalid',
  'decision-plan-review-fixed-options',
  'decision-option-empty',
  'decision-conflicting-action',
  'decision-no-change',
  'decision-options-limit',
  'decision-closed',
  'decision-option-not-found',
  'decision-reason-too-long',
  'decisions-full',
  'decisions-member-limit',
  'decision-not-joined',

  // Messages, reactions, retractions & attachments (`files.ts`, `peers.ts`)
  'attachment-empty',
  'attachment-too-large',
  'send-not-joined',
  'message-text-invalid',
  'message-too-many-attachments',
  'message-invalid-attachments',
  'reply-target-not-in-browser',
  'reactions-full',
  'reaction-not-joined',
  'reaction-invalid-emoji',
  'retract-not-joined',
  'retract-not-author',
  'message-not-in-browser',
  'direct-offer-invalid',
  'direct-file-changed',
  'direct-file-too-large',

  // Room ownership & host transfer (`peers.ts`)
  'room-not-claimed',
  'host-transfer-no-roster',
  'host-transfer-not-host',
  'host-transfer-target-missing',

  // Room service HTTP & room lifecycle (`client.ts`, `source.ts`, `protocol.ts`)
  'room-service-unreachable',
  'room-service-rejected',
  'room-service-unexpected-response',
  'room-unavailable',
  'room-open-in-other-tab',
  'rate-limited',
  'upgrade-required',
  'room-closed',
  'invite-required',
  'invite-invalid',
  'invite-used',
  'invite-expired',
  'pairing-not-found',
  'pair-offer-not-found',

  // Local desktop API (`local-source.ts`)
  'local-sign-in-link-failed',
  'local-session-expired',
  'local-daemon-unreachable',
  'local-request-failed',
  'local-blob-unavailable',
  'local-status-unsupported',
  'local-change-dropped',

  // Browser storage & capabilities (`storage.ts`)
  'storage-quota-exceeded',
  'storage-write-failed',
  'storage-fenced',
  'storage-unavailable',
  'storage-blocked',
  'browser-capabilities-missing',

  // Phone pairing & QR (`phone-pairing.ts`, `qr.ts`)
  'pairing-invalid-device',
  'pairing-proof-failed',
  'offer-no-rooms',
  'offer-typo',
  'offer-invalid-response',
  'qr-data-too-large',

  // Remote control client (`control-client.ts`)
  'control-unknown-recipient',
  'control-too-large',
  'control-offline',
  'control-no-answer',
  'control-stopped',
  'control-rejected',
  'control-send-failed',
  'control-enrol-invalid-answer',
  'control-enrol-unbound-key',
  'control-enrol-bad-secret',

  // Operator-only private requests (`operator-requests.ts`, `peers.ts`)
  'operator-request-not-joined',
  'operator-request-not-agent',
  'operator-request-no-operator',
  'operator-request-limit',
  'operator-request-not-found',
  'operator-request-not-human',
  'operator-request-expired',
  'operator-request-settled',
  'operator-request-invalid-option',
  'operator-request-invalid',
] as const;

export type DomainErrorCode = (typeof DOMAIN_ERROR_CODES)[number];

const DOMAIN_ERROR_CODE_SET = new Set<string>(DOMAIN_ERROR_CODES);

export type CodedError = Error & { code: DomainErrorCode };

export function isDomainErrorCode(value: unknown): value is DomainErrorCode {
  return typeof value === 'string' && DOMAIN_ERROR_CODE_SET.has(value);
}

/** Creates an `Error` preserving `message` while attaching a structured `code` and optional metadata. */
export function domainError<T extends Record<string, unknown> = Record<string, never>>(
  code: DomainErrorCode,
  message: string,
  extra?: T,
): Error & { code: DomainErrorCode } & T {
  return Object.assign(new Error(message), { code }, extra) as Error & { code: DomainErrorCode } & T;
}

/** Extracts a non-empty string error `code` from an unknown thrown value, if present. */
export function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}
