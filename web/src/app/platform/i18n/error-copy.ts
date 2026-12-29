import { Service, inject } from '@angular/core';
import { errorCodeOf } from '@domain/browser/errors';
import type { I18nTypes } from '../../../i18n/keys.generated';
import { Copy } from './copy';

export type ErrorCopyKey = keyof I18nTypes['common']['errors'];

/**
 * Exhaustive map from every user-reachable domain (`src/browser/errors.ts`),
 * lobby (`server/browser/http.ts`), status, and local API (`server/local-api.ts`)
 * error code to a semantic key under `common.errors` (Decision D7).
 */
export const ERROR_CODE_KEYS = {
  // Domain errors (`src/browser/errors.ts`)
  'board-invalid-repository': 'boardInvalidRepository',
  'board-full': 'boardFull',
  'task-title-invalid': 'taskTitleInvalid',
  'task-notes-too-long': 'taskNotesTooLong',
  'task-issue-invalid': 'taskIssueInvalid',
  'task-not-joined': 'taskNotJoined',
  'task-member-limit': 'taskMemberLimit',

  'decision-invalid': 'decisionInvalid',
  'decision-plan-review-fixed-options': 'decisionPlanReviewFixedOptions',
  'decision-option-empty': 'decisionOptionEmpty',
  'decision-conflicting-action': 'decisionConflictingAction',
  'decision-no-change': 'decisionNoChange',
  'decision-options-limit': 'decisionOptionsLimit',
  'decision-closed': 'decisionClosed',
  'decision-option-not-found': 'decisionOptionNotFound',
  'decision-reason-too-long': 'decisionReasonTooLong',
  'decisions-full': 'decisionsFull',
  'decisions-member-limit': 'decisionsMemberLimit',
  'decision-not-joined': 'decisionNotJoined',

  'attachment-empty': 'attachmentEmpty',
  'attachment-too-large': 'attachmentTooLarge',
  'send-not-joined': 'sendNotJoined',
  'message-text-invalid': 'messageTextInvalid',
  'message-too-many-attachments': 'messageTooManyAttachments',
  'message-invalid-attachments': 'messageInvalidAttachments',
  'reply-target-not-in-browser': 'replyTargetNotInBrowser',
  'reactions-full': 'reactionsFull',
  'reaction-not-joined': 'reactionNotJoined',
  'reaction-invalid-emoji': 'reactionInvalidEmoji',
  'retract-not-joined': 'retractNotJoined',
  'retract-not-author': 'retractNotAuthor',
  'message-not-in-browser': 'messageNotInBrowser',
  'direct-offer-invalid': 'directOfferInvalid',
  'direct-file-changed': 'directFileChanged',
  'direct-file-too-large': 'directFileTooLarge',

  'room-not-claimed': 'roomNotClaimed',
  'host-transfer-no-roster': 'hostTransferNoRoster',
  'host-transfer-not-host': 'hostTransferNotHost',
  'device-confirm-not-host': 'deviceConfirmNotHost',
  'device-confirm-removed': 'deviceConfirmRemoved',
  'host-transfer-target-missing': 'hostTransferTargetMissing',
  'not-roster-host': 'notRosterHost',
  'host-transfer-unsent': 'hostTransferUnsent',
  'set-admins-no-roster': 'setAdminsNoRoster',
  'set-admins-not-host': 'setAdminsNotHost',
  'set-admins-invalid-target': 'setAdminsInvalidTarget',
  'set-admins-unsent': 'setAdminsUnsent',
  'room-held': 'roomHeld',
  'admission-roster-upgrading': 'admissionRosterUpgrading',
  'agent-enrollment-relay-required': 'agentEnrollmentRelayRequired',
  'roster-history-unreadable': 'rosterHistoryUnreadable',

  'room-service-unreachable': 'roomServiceUnreachable',
  'room-service-rejected': 'roomServiceRejected',
  'room-service-unexpected-response': 'roomServiceUnexpectedResponse',
  'room-unavailable': 'roomUnavailable',
  'room-open-in-other-tab': 'roomOpenInOtherTab',
  'rate-limited': 'rateLimited',
  'upgrade-required': 'upgradeRequired',
  'room-closed': 'roomClosed',
  'invite-required': 'inviteRequired',
  'invite-invalid': 'inviteInvalid',
  'invite-used': 'inviteUsed',
  'invite-expired': 'inviteExpired',
  'pairing-not-found': 'pairingNotFound',
  'pair-offer-not-found': 'pairOfferNotFound',

  'local-sign-in-link-failed': 'localSignInLinkFailed',
  'local-session-expired': 'localSessionExpired',
  'local-daemon-unreachable': 'localDaemonUnreachable',
  'local-request-failed': 'localRequestFailed',
  'local-blob-unavailable': 'localBlobUnavailable',
  'local-status-unsupported': 'localStatusUnsupported',
  'local-change-dropped': 'localChangeDropped',
  'local-removals-unreadable': 'localRemovalsUnreadable',

  'storage-quota-exceeded': 'storageQuotaExceeded',
  'storage-write-failed': 'storageWriteFailed',
  'storage-fenced': 'storageFenced',
  'storage-unavailable': 'storageUnavailable',
  'storage-blocked': 'storageBlocked',
  'removals-unreadable': 'removalsUnreadable',
  'link-pin-other': 'linkPinOther',
  'browser-capabilities-missing': 'browserCapabilitiesMissing',

  'pairing-invalid-device': 'pairingInvalidDevice',
  'pairing-proof-failed': 'pairingProofFailed',
  'offer-no-rooms': 'offerNoRooms',
  'offer-typo': 'offerTypo',
  'offer-invalid-response': 'offerInvalidResponse',
  'qr-data-too-large': 'qrDataTooLarge',

  'control-unknown-recipient': 'controlUnknownRecipient',
  'control-too-large': 'controlTooLarge',
  'control-offline': 'controlOffline',
  'control-no-answer': 'controlNoAnswer',
  'control-stopped': 'controlStopped',
  'control-rejected': 'controlRejected',
  'control-send-failed': 'controlSendFailed',
  'control-enrol-invalid-answer': 'controlEnrolInvalidAnswer',
  'control-enrol-unbound-key': 'controlEnrolUnboundKey',
  'control-enrol-bad-secret': 'controlEnrolBadSecret',
  'control-enrol-code': 'controlEnrolCode',

  'operator-request-not-joined': 'operatorRequestNotJoined',
  'operator-request-not-agent': 'operatorRequestNotAgent',
  'operator-request-no-operator': 'operatorRequestNoOperator',
  'operator-request-limit': 'operatorRequestLimit',
  'operator-request-not-found': 'operatorRequestNotFound',
  'operator-request-not-human': 'operatorRequestNotHuman',
  'operator-request-expired': 'operatorRequestExpired',
  'operator-request-settled': 'operatorRequestSettled',
  'operator-request-invalid-option': 'operatorRequestInvalidOption',
  'operator-request-invalid': 'operatorRequestInvalid',

  // Lobby & HTTP errors (`server/browser/http.ts`)
  'invalid-name': 'invalidName',
  'reserved-name': 'reservedName',
  'name-taken': 'nameTaken',
  'invalid-request': 'invalidRequest',
  'unexpected-action': 'unexpectedAction',
  'auth-failed': 'authFailed',
  'admission-required': 'admissionRequired',
  'room-not-found': 'roomNotFound',
  'invalid-encryption-key': 'invalidEncryptionKey',
  'join-required': 'joinRequired',
  'relay-disabled': 'relayDisabled',
  'invalid-roster': 'invalidRoster',
  'duplicate-request': 'duplicateRequest',
  'service-full': 'serviceFull',
  'hosted-room-limit': 'hostedRoomLimit',
  'room-exists': 'roomExists',
  'request-not-pending': 'requestNotPending',
  'room-device-limit': 'roomDeviceLimit',
  'companion-unlinked': 'companionUnlinked',
  'member-departed': 'memberDeparted',
  'member-device-limit': 'memberDeviceLimit',
  'operator-departed': 'operatorDeparted',
  'device-blocked': 'deviceBlocked',
  'decline-cooldown': 'declineCooldown',
  'invalid-pairing': 'invalidPairing',
  'invalid-join-kind': 'invalidJoinKind',
  'waiting-room-full': 'waitingRoomFull',
  'waiting-room-address-limit': 'waitingRoomAddressLimit',
  'human-required': 'humanRequired',
  'too-many-link-failures': 'tooManyLinkFailures',
  'invalid-link-request': 'invalidLinkRequest',
  'invalid-pairing-secret': 'invalidPairingSecret',
  'ambiguous-pairing': 'ambiguousPairing',
  'device-code-not-found': 'deviceCodeNotFound',
  'device-code-unverified': 'deviceCodeUnverified',
  'device-linked-room-closed': 'deviceLinkedRoomClosed',
  'device-already-linked': 'deviceAlreadyLinked',
  'agent-invite-limit': 'agentInviteLimit',
  'agent-limit': 'agentLimit',
  'already-in-room': 'alreadyInRoom',
  'agent-invite-expired': 'agentInviteExpired',
  'replaced-agent-departed': 'replacedAgentDeparted',
  'operator-required': 'operatorRequired',
  'invalid-replace-target': 'invalidReplaceTarget',
  'host-required': 'hostRequired',
  'invalid-decision': 'invalidDecision',
  'invalid-remove-target': 'invalidRemoveTarget',
  'member-not-found': 'memberNotFound',
  'host-cannot-leave': 'hostCannotLeave',
  'device-not-found': 'deviceNotFound',
  'last-host-device': 'lastHostDevice',
  'empty-profile-update': 'emptyProfileUpdate',
  'stale-encryption-version': 'staleEncryptionVersion',
  'agent-required': 'agentRequired',
  'invalid-runtime-label': 'invalidRuntimeLabel',
  'avatar-too-large': 'avatarTooLarge',
  'unsupported-image-type': 'unsupportedImageType',
  'avatar-dimensions-too-large': 'avatarDimensionsTooLarge',
  'name-unchanged': 'nameUnchanged',
  'invalid-repository': 'invalidRepository',
  'repository-limit': 'repositoryLimit',
  'invalid-claim': 'invalidClaim',
  'claim-required': 'claimRequired',
  'claim-limit': 'claimLimit',
  'invalid-settings': 'invalidSettings',
  'recipient-not-admitted': 'recipientNotAdmitted',
  'session-stale': 'sessionStale',
  'invalid-signal': 'invalidSignal',
  'signal-queue-full': 'signalQueueFull',
  'service-busy': 'serviceBusy',
  'invalid-member': 'invalidMember',
  'already-host': 'alreadyHost',
  'stale-roster': 'staleRoster',
  'unknown-action': 'unknownAction',
  'invalid-pairing-code': 'invalidPairingCode',
  'too-many-pairing-failures': 'tooManyPairingFailures',
  'invalid-pairing-rooms': 'invalidPairingRooms',
  'too-many-offers': 'tooManyOffers',
  'invalid-session': 'invalidSession',
  'nonce-mismatch': 'nonceMismatch',
  'invalid-relay-session': 'invalidRelaySession',
  'invalid-envelope-batch': 'invalidEnvelopeBatch',
  'invalid-poll-params': 'invalidPollParams',
  'wake-disabled': 'wakeDisabled',
  'invalid-wake-registration': 'invalidWakeRegistration',
  'invalid-sealed-state': 'invalidSealedState',
  'sealed-state-too-large': 'sealedStateTooLarge',
  'device-removed': 'deviceRemoved',
  'create-rate-limit': 'createRateLimit',

  // BentoKit Account sign-in (`server/browser/account.ts`)
  'account-login-expired': 'accountLoginExpired',
  'account-login-other-device': 'accountLoginOtherDevice',
  'account-login-refused': 'accountLoginRefused',
  'account-other-linked': 'accountOtherLinked',
  'account-linked-elsewhere': 'accountLinkedElsewhere',
  'account-revoked': 'accountRevoked',
  'account-device-limit': 'accountDeviceLimit',
  'account-unreachable': 'accountUnreachable',
  'account-invalid-token': 'accountInvalidToken',

  // Status & HTTP transport codes
  'bad-request': 'badRequest',
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  'not-found': 'notFound',
  'method-not-allowed': 'methodNotAllowed',
  conflict: 'conflict',
  gone: 'gone',
  'request-too-large': 'requestTooLarge',
  'unsupported-media-type': 'unsupportedMediaType',
  'bad-gateway': 'badGateway',
  'service-unavailable': 'serviceUnavailable',
  'internal-error': 'internalError',
  'server-error': 'serverError',
  'body-required': 'bodyRequired',
  'invalid-json': 'invalidJson',
  'forbidden-request': 'forbiddenRequest',
  'unexpected-host': 'unexpectedHost',
  'unexpected-origin': 'unexpectedOrigin',
  'upgrade-failed': 'upgradeFailed',
  'agent-bridge-unavailable': 'agentBridgeUnavailable',
  'ui-not-built': 'uiNotBuilt',

  // Local API errors (`server/local-api.ts`)
  'approval-required': 'approvalRequired',
  'control-token-required': 'controlTokenRequired',
  'agent-app-not-found': 'agentAppNotFound',
  'invalid-app-preference': 'invalidAppPreference',
  'delivery-conflict': 'deliveryConflict',
  'harness-not-found': 'harnessNotFound',
  'invalid-bind-request': 'invalidBindRequest',
  'invalid-session-id': 'invalidSessionId',
  'exec-has-no-sessions': 'execHasNoSessions',
  'session-not-found': 'sessionNotFound',
  'agents-unavailable': 'agentsUnavailable',
  'remote-unavailable': 'remoteUnavailable',
  'invalid-room-id': 'invalidRoomId',
  'invalid-invite-format': 'invalidInviteFormat',
  'invalid-message': 'invalidMessage',
  'invalid-topic': 'invalidTopic',
  'message-too-large': 'messageTooLarge',
  'invalid-reply-target': 'invalidReplyTarget',
  'invalid-request-id': 'invalidRequestId',
  'too-many-attachments': 'tooManyAttachments',
  'invalid-attachment': 'invalidAttachment',
  'attachment-not-found': 'attachmentNotFound',
  'runner-busy': 'runnerBusy',
  'invalid-limit': 'invalidLimit',
  'invalid-cursor': 'invalidCursor',
  'invalid-message-id': 'invalidMessageId',
  'message-not-found': 'messageNotFound',
  'invalid-reaction': 'invalidReaction',
  'invalid-task': 'invalidTask',
  'task-not-found': 'taskNotFound',
  'decision-not-found': 'decisionNotFound',
  'decision-already-settled': 'decisionAlreadySettled',
  'room-not-admitted': 'roomNotAdmitted',
  'file-not-found': 'fileNotFound',
  'pending-uploads-limit': 'pendingUploadsLimit',
  'invalid-notify-level': 'invalidNotifyLevel',
  'agent-not-found': 'agentNotFound',
  'agent-name-taken': 'agentNameTaken',
  'agents-busy': 'agentsBusy',
} as const satisfies Readonly<Record<string, ErrorCopyKey>>;

export function errorKeyForCode(code: string | undefined): ErrorCopyKey | undefined {
  if (!code) return undefined;
  return (ERROR_CODE_KEYS as Readonly<Record<string, ErrorCopyKey | undefined>>)[code];
}

@Service()
export class ErrorCopy {
  private readonly copy = inject(Copy);
  private readonly common = this.copy.select('common');

  forCode(code: string | undefined, fallback?: string): string {
    const key = errorKeyForCode(code);
    const errors = this.common().errors;
    if (key) {
      return errors[key];
    }
    return fallback || errors.serverError;
  }

  messageFor(error: unknown, fallback?: string): string {
    const code = errorCodeOf(error);
    const errors = this.common().errors;
    if (code) {
      const key = errorKeyForCode(code);
      if (key) return errors[key];
    }
    if (error instanceof Error && error.message) {
      return error.message;
    }
    if (error && typeof error === 'object') {
      const maybe = (error as { message?: unknown; error?: unknown }).message
        ?? (error as { error?: unknown }).error;
      if (typeof maybe === 'string' && maybe.length > 0) {
        return maybe;
      }
    }
    if (typeof error === 'string' && error.length > 0) {
      return error;
    }
    return fallback || errors.serverError;
  }
}
