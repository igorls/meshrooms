/**
 * What of the room service's answer to a command anything on this device reads. The service is not trusted: each command
 * declares the fields its callers read, and no other field of its answer is looked at (by the vouches a link makes, by
 * the desktop app's local API, the page, or the room engine's roster reads). A preview or a revoke is a link that links nothing: `admitted` and
 * `linked` in its answer are never read, whatever the service puts there.
 */
const LINKED = ['admitted', 'linked', 'memberId'] as const;

/** The answer fields a command's callers read, by the command and, for a link, what it was sent. */
export function answerFieldsFor(action: string, sent: Record<string, unknown>): readonly string[] {
  switch (action) {
    case 'link':
      if (sent.preview !== undefined) return ['preview'];
      if (sent.revoke !== undefined) return ['revoked'];
      if (sent.codeRequests !== undefined) return ['codeRequests'];
      if (sent.attest !== undefined) return [];
      // By a pairing secret or a typed code's lookups (or the code, which the source turns into lookups).
      return sent.pairing !== undefined || sent.lookups !== undefined || sent.code !== undefined ? LINKED : [];
    case 'status': return ['roomId', 'deviceId', 'memberId', 'request', 'title'];
    case 'agent-invite': return sent.cancel === true ? [] : ['token'];
    case 'role-opt-in': return ['roleOptIn'];
    case 'role-lease': return ['roleLease'];
    case 'creation-status': return ['admitted'];
    case 'pair-offer': return ['offer'];
    case 'pair-redeem': return ['offer'];
    // The room engine's own reads: the rosters after a version (each verified on its own, roster-check.ts), and the
    // roster the service holds once one is published (the host checks it is the one it sent).
    case 'roster-chain': return ['steps', 'complete'];
    case 'roster-publish': return ['roster'];
    case 'transfer-host': return sent.roster !== undefined ? ['roster'] : [];
    case 'set-admins': return sent.roster !== undefined ? ['roster'] : [];
    default: return [];
  }
}

/** Only the fields `action` declares (answerFieldsFor), as the service sent them; nothing else of the answer. */
export function answerFields(action: string, sent: Record<string, unknown>, answer: unknown): Record<string, unknown> {
  const served = answer && typeof answer === 'object' ? answer as Record<string, unknown> : {};
  const kept: Record<string, unknown> = {};
  for (const field of answerFieldsFor(action, sent)) if (Object.hasOwn(served, field)) kept[field] = served[field];
  return kept;
}
