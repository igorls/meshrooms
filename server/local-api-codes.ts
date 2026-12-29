/**
 * The error codes the local API (server/local-api.ts) produces itself and the room service never sends. An error the
 * room service sent never carries one of these here (src/browser/errors.ts serviceErrorCode, applied where the runner
 * makes a service error, server/browser-agent.ts): the page cannot be told, by the service, an outcome only this computer
 * decides. local-api-codes.test.ts derives the list from local-api.ts and the room service's sources, and fails when a new
 * code is missing here.
 */
export const LOCAL_API_CODES: ReadonlySet<string> = new Set([
  'agent-app-not-found', 'agent-name-taken', 'agent-not-found', 'agents-busy', 'agents-unavailable',
  'approval-required', 'attachment-not-found', 'avatar-not-found', 'control-token-forbidden',
  'control-token-required', 'control-unavailable', 'decision-already-settled', 'decision-not-found',
  'admission-roster-upgrading', 'agent-enrollment-relay-required', 'host-transfer-no-roster', 'host-transfer-not-host',
  'host-transfer-target-missing', 'host-transfer-unsent', 'set-admins-no-roster', 'set-admins-not-host',
  'set-admins-invalid-target', 'set-admins-unsent', 'local-removals-unreadable', 'not-roster-host', 'roster-history-unreadable',
  'delivery-conflict', 'device-confirm-not-host', 'device-confirm-removed', 'exec-has-no-sessions', 'file-not-found', 'file-unavailable',
  'forbidden-origin', 'harness-not-found', 'invalid-app-preference', 'invalid-attachment', 'invalid-audit-footer',
  'invalid-auth-header', 'invalid-avatar-params', 'invalid-bind-request', 'invalid-command-action',
  'invalid-command-payload', 'invalid-cursor', 'invalid-file-name', 'invalid-invite-format', 'invalid-limit',
  'invalid-message', 'invalid-message-id', 'invalid-nonce', 'invalid-notify-level', 'invalid-reaction',
  'invalid-reply-target', 'invalid-request-id', 'invalid-room-id', 'invalid-session-id', 'invalid-task',
  'invalid-ticket', 'invalid-topic', 'invalid-wait', 'message-not-found', 'message-too-large',
  'notifications-unavailable', 'pairing-proof-failed', 'pending-uploads-limit', 'remote-control-off',
  'remote-unavailable', 'not-served', 'room-not-admitted', 'runner-busy', 'session-not-found', 'session-required',
  'task-not-found', 'too-many-attachments', 'too-many-event-waiters', 'too-many-sessions', 'too-many-tickets',
  'upstream-unavailable',
]);
