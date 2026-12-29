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

  // Room ownership, multi-admin & host transfer (`peers.ts`)
  'room-not-claimed',
  'host-transfer-no-roster',
  'host-transfer-not-host',
  'host-transfer-target-missing',
  'not-roster-host',
  'host-transfer-unsent',
  'set-admins-no-roster',
  'set-admins-not-host',
  'set-admins-invalid-target',
  'set-admins-unsent',
  'room-held',
  'admission-roster-upgrading',
  'roster-history-unreadable',
  'device-confirm-not-host',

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
  // A device code that matched nothing (device-code.ts).
  'device-code-not-found',
  // A device code whose linked device did not prove its key: the service may have linked a key of its own (device-code.ts).
  'device-code-unverified',
  // A device linked into a room not open on this device: linked, not confirmed (device-code.ts).
  'device-linked-room-closed',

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
  'removals-unreadable',
  'link-pin-other',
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
  'control-enrol-code',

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

/**
 * The codes above that the room service (its lobby and relay) sends too. Every other code in DOMAIN_ERROR_CODES is one
 * only this device's own code produces (`domainError`), never the room service.
 */
export const SERVICE_DOMAIN_CODES: ReadonlySet<DomainErrorCode> = new Set<DomainErrorCode>([
  'rate-limited', 'upgrade-required', 'room-closed', 'invite-required', 'invite-invalid', 'invite-used', 'invite-expired',
  'pairing-not-found', 'pair-offer-not-found', 'device-code-not-found',
]);

/**
 * Codes outside DOMAIN_ERROR_CODES that only this device's own code produces: `leader-stopping`, a leader tab stepping
 * down (multi-tab.ts), on which a follower tab waits for the next leader and shows "reconnecting";
 * `invalid-audit-footer`, this page refusing to sign anything but this room's audit export footer (source.ts
 * signAudit); and the bridge's own roster refusals of a one-shot command (server/browser-agent.ts): `ROSTER_RELINK`
 * (a room link from the host is needed), `ROSTER_HOST_CHANGED` (another host presented), `STALE_ROSTER` (a roster not
 * renewed, or dated ahead), `INVALID_ROSTER` (one that does not verify), `ROSTER_BEHIND` (a newer one claimed and not
 * supplied) and `NO_ROSTER` (none signed yet). Also the agent's own refusals around the host it remembers
 * (server/agent-cli.ts, server/browser-agent.ts): `CONNECT_CONFLICT` (a link or --new-host that names another host),
 * `CONNECT_BUSY` (another connect holds the lock) and `ROOM_HOSTS_UNREADABLE` (its record of room hosts cannot be read). The room service never sends one: its own
 * stale roster is `stale-roster`, which passes on.
 */
export const LOCAL_ONLY_CODES: ReadonlySet<string> = new Set([
  'leader-stopping', 'invalid-audit-footer', 'agent-enrollment-relay-required',
  'ROSTER_RELINK', 'ROSTER_HOST_CHANGED', 'STALE_ROSTER', 'INVALID_ROSTER', 'ROSTER_BEHIND', 'NO_ROSTER', 'ROSTER_WITHOUT_CAPABILITY',
  'CONNECT_CONFLICT', 'CONNECT_BUSY', 'ROOM_HOSTS_UNREADABLE',
]);

/**
 * The code an error the room service sent may carry on this device. The service is not trusted, so it never gets to name
 * an outcome that only this device decides (`device-linked-room-closed`, `device-code-unverified`,
 * `pairing-proof-failed`, any `local-*` code, `storage-fenced`, `leader-stopping`, and the rest): any domain code it is
 * not known to send, any of LOCAL_ONLY_CODES, and any of `ownCodes` (the codes the caller itself produces, such as the
 * local API's), becomes `room-service-rejected`. Applied
 * where a service error is made (client.ts, relay-client.ts, server/browser-agent.ts).
 */
export function serviceErrorCode(code: unknown, ownCodes?: ReadonlySet<string>): string | undefined {
  if (typeof code !== 'string' || !code) return undefined;
  if ((isDomainErrorCode(code) && !SERVICE_DOMAIN_CODES.has(code)) || LOCAL_ONLY_CODES.has(code) || ownCodes?.has(code)) return 'room-service-rejected';
  return code;
}

/**
 * Errors this device made after checking a link itself (link-check.ts): the device was linked, its proof checked here,
 * and the room is not open on this device. Kept by identity, so nothing that arrives over a wire, whatever its code,
 * is one: a screen that tells the person "linked, to be confirmed by hand" asks `linkedInClosedRoom`, never the code.
 */
const checkedClosed = new WeakSet<object>();
export function linkedInClosedRoomError(message: string): Error & { code: DomainErrorCode } {
  const error = domainError('device-linked-room-closed', message);
  checkedClosed.add(error);
  return error;
}
export function linkedInClosedRoom(error: unknown): boolean {
  return !!error && typeof error === 'object' && checkedClosed.has(error);
}
