import { describe, expect, test } from 'bun:test';
import { newIssueUrl, taskBody } from './board';
import { castVote, openDecision, reviseDecision, type Decision } from './decisions';
import { DOMAIN_ERROR_CODES, errorCodeOf, isDomainErrorCode } from './errors';
import { attachmentRef } from './files';
import { qrMatrix } from './qr';
import { phoneFragment, redeemOffer } from './phone-pairing';

function expectCodedError(fn: () => unknown, expectedCode: (typeof DOMAIN_ERROR_CODES)[number], expectedSubstring: string) {
  let caught: unknown;
  try { fn(); } catch (e) { caught = e; }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain(expectedSubstring);
  expect(errorCodeOf(caught)).toBe(expectedCode);
  expect(isDomainErrorCode(errorCodeOf(caught))).toBe(true);
}

async function expectCodedAsync(fn: () => Promise<unknown>, expectedCode: (typeof DOMAIN_ERROR_CODES)[number], expectedSubstring: string) {
  let caught: unknown;
  try { await fn(); } catch (e) { caught = e; }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain(expectedSubstring);
  expect(errorCodeOf(caught)).toBe(expectedCode);
  expect(isDomainErrorCode(errorCodeOf(caught))).toBe(true);
}

describe('structured domain error codes (D7)', () => {
  const roomId = crypto.randomUUID(), memberId = crypto.randomUUID(), deviceId = 'a'.repeat(64);
  const author = { roomId, memberId, deviceId };
  const sampleDecision: Decision = {
    key: `${memberId}:${roomId}`,
    id: roomId,
    question: 'Ship?',
    context: '',
    mode: 'choice',
    options: [{ id: 'o1', label: 'Yes', addedBy: memberId }, { id: 'o2', label: 'No', addedBy: memberId }],
    askAgents: false,
    closesAt: null,
    state: 'open',
    createdBy: memberId,
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    votes: [],
    tally: { result: 'no-votes', optionIds: [], tally: { o1: 0, o2: 0 }, voters: 0, people: 1 },
    settled: false,
    verified: true,
    uncounted: 0,
  };

  test('board & task validation errors carry structured codes while keeping English messages', () => {
    expectCodedError(() => newIssueUrl('../bad', 't', 'b'), 'board-invalid-repository', 'owner/name');
    expectCodedError(() => taskBody({ ...author, change: { title: '' } }), 'task-title-invalid', '120 characters');
    expectCodedError(() => taskBody({ ...author, change: { title: 'ok', notes: 'x'.repeat(2001) } }), 'task-notes-too-long', '2,000 characters');
    expectCodedError(() => taskBody({ ...author, change: { title: 'ok', issue: 'https://evil.example/a/b/issues/1' } }), 'task-issue-invalid', 'GitHub issue');
  });

  test('decision & vote validation errors carry structured codes while keeping English messages', () => {
    expectCodedError(() => openDecision({ ...author, question: '', options: ['A', 'B'] }), 'decision-invalid', '200 characters');
    expectCodedError(() => reviseDecision(author, { ...sampleDecision, mode: 'plan-review' }, { addOption: 'Maybe' }), 'decision-plan-review-fixed-options', 'Plan reviews');
    expectCodedError(() => reviseDecision(author, sampleDecision, { addOption: '   ' }), 'decision-option-empty', 'option a label');
    expectCodedError(() => reviseDecision(author, sampleDecision, { close: true, withdraw: true }), 'decision-conflicting-action', 'either close or withdraw');
    expectCodedError(() => reviseDecision(author, sampleDecision, {}), 'decision-no-change', 'Specify a change');
    expectCodedError(() => castVote(author, { ...sampleDecision, state: 'closed' }, 'o1'), 'decision-closed', 'closed');
    expectCodedError(() => castVote(author, sampleDecision, 'missing-opt'), 'decision-option-not-found', 'not part of this decision');
    expectCodedError(() => castVote(author, sampleDecision, 'o1', 'x'.repeat(501)), 'decision-reason-too-long', '500 characters');
  });

  test('attachment, qr, and phone-pairing errors carry structured codes', async () => {
    await expectCodedAsync(() => attachmentRef(new Uint8Array(0), 'empty.txt'), 'attachment-empty', 'empty');
    await expectCodedAsync(() => attachmentRef(new Uint8Array(10 * 1024 * 1024 + 1), 'big.bin'), 'attachment-too-large', '10 MB');
    expectCodedError(() => qrMatrix('x'.repeat(4000)), 'qr-data-too-large', 'QR code');
    expectCodedError(() => phoneFragment({ secret: new Uint8Array(32), device: 'bad', name: 'A', rooms: [roomId] }), 'pairing-invalid-device', 'trusted device');
    await expectCodedAsync(() => redeemOffer('bad', (async () => ({})) as never), 'offer-typo', 'sixteen letters');
  });
});
