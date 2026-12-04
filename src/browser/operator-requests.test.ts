import { describe, expect, test } from 'bun:test';
import {
  OPERATOR_REQUEST_DEFAULT_TTL_MS,
  OPERATOR_REQUEST_HISTORY_TTL_MS,
  OPERATOR_REQUEST_MAX_COMMAND,
  OPERATOR_REQUEST_MAX_HISTORY,
  OPERATOR_REQUEST_MAX_NOTE,
  OPERATOR_REQUEST_MAX_OPTION_LABEL,
  OPERATOR_REQUEST_MAX_OPTIONS,
  OPERATOR_REQUEST_MAX_PENDING,
  OPERATOR_REQUEST_MAX_SUMMARY,
  OPERATOR_REQUEST_MAX_TITLE,
  OPERATOR_REQUEST_MAX_TTL_MS,
  OPERATOR_REQUEST_MIN_TTL_MS,
  OperatorRequestStore,
  buildOperatorRequestBody,
  defaultOptionsForKind,
  foldOperatorRequests,
  formatOperatorAuditJsonl,
  isOperatorRequestPacketKind,
  operatorRequestCancelSignPayload,
  operatorRequestSignPayload,
  operatorResponseSignPayload,
  signOperatorRequest,
  signOperatorRequestCancel,
  signOperatorResponse,
  validOperatorRequest,
  validOperatorRequestCancel,
  validOperatorResponse,
  verifyOperatorRequestCancelSignature,
  verifyOperatorRequestSignature,
  verifyOperatorResponseSignature,
  type OperatorRequestDraft,
  type OperatorRequestPacket,
} from './operator-requests';
import { base64, deviceId as deriveDeviceId, encode, verify } from './protocol';

const ROOM_ID = '00000000-0000-4000-8000-000000000001';
const AGENT_MEMBER_ID = '00000000-0000-4000-8000-000000000010';
const OPERATOR_ID = '00000000-0000-4000-8000-000000000020';

async function makeTestKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', pair.publicKey));
  const id = await deriveDeviceId(publicKey);
  const signFn = async (value: unknown) =>
    base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, encode(value)));
  return { publicKey, id, signFn };
}

async function makeSignedRequest(
  agentKey: Awaited<ReturnType<typeof makeTestKey>>,
  overrides: Partial<OperatorRequestDraft> & { at?: number; requestId?: string; agentMemberId?: string; operatorId?: string; roomId?: string } = {},
): Promise<OperatorRequestPacket> {
  const body = buildOperatorRequestBody({
    roomId: overrides.roomId ?? ROOM_ID,
    agentMemberId: overrides.agentMemberId ?? AGENT_MEMBER_ID,
    agentDeviceId: agentKey.id,
    operatorId: overrides.operatorId ?? OPERATOR_ID,
    at: overrides.at ?? 1_700_000_000_000,
    requestId: overrides.requestId,
    draft: {
      title: overrides.title ?? 'Approve nginx reload',
      summary: overrides.summary ?? 'Reload nginx after updating routes.',
      requestKind: overrides.requestKind ?? 'approval',
      risk: overrides.risk ?? 'normal',
      ...(overrides.command !== undefined ? { command: overrides.command } : {}),
      ...(overrides.options !== undefined ? { options: overrides.options } : {}),
      ...(overrides.allowReply !== undefined ? { allowReply: overrides.allowReply } : {}),
      ...(overrides.ttlMs !== undefined ? { ttlMs: overrides.ttlMs } : {}),
    },
  });
  return signOperatorRequest(body, agentKey.signFn, agentKey.publicKey);
}

describe('operator-requests pure domain module', () => {
  test('constants and default options match v1 spec', () => {
    expect(OPERATOR_REQUEST_MAX_PENDING).toBe(3);
    expect(OPERATOR_REQUEST_DEFAULT_TTL_MS).toBe(15 * 60_000);
    expect(OPERATOR_REQUEST_MIN_TTL_MS).toBe(60_000);
    expect(OPERATOR_REQUEST_MAX_TTL_MS).toBe(60 * 60_000);
    expect(OPERATOR_REQUEST_MAX_TITLE).toBe(120);
    expect(OPERATOR_REQUEST_MAX_SUMMARY).toBe(2000);
    expect(OPERATOR_REQUEST_MAX_COMMAND).toBe(1000);
    expect(OPERATOR_REQUEST_MAX_NOTE).toBe(2000);
    expect(OPERATOR_REQUEST_MAX_OPTION_LABEL).toBe(48);
    expect(OPERATOR_REQUEST_MAX_OPTIONS).toBe(4);
    expect(OPERATOR_REQUEST_MAX_HISTORY).toBe(50);

    expect(defaultOptionsForKind('approval')).toEqual([
      { id: 'approve', label: 'Approve', tone: 'primary' },
      { id: 'deny', label: 'Deny', tone: 'danger' },
    ]);
    expect(defaultOptionsForKind('confirm').map(o => o.id)).toEqual(['confirm', 'cancel']);
    expect(defaultOptionsForKind('question').map(o => o.id)).toEqual(['yes', 'no']);
    expect(isOperatorRequestPacketKind('operator-request')).toBe(true);
    expect(isOperatorRequestPacketKind('operator-response')).toBe(true);
    expect(isOperatorRequestPacketKind('operator-request-cancel')).toBe(true);
    expect(isOperatorRequestPacketKind('secret')).toBe(false);
  });

  test('validates bounds, rejects secret kind, unknown fields, and invalid TTLs', async () => {
    const agentKey = await makeTestKey();
    const valid = await makeSignedRequest(agentKey, { command: 'sudo nginx -t' });
    expect(validOperatorRequest(valid, ROOM_ID)).toBe(true);
    expect(validOperatorRequest(valid, '00000000-0000-4000-8000-000000000099')).toBe(false);

    // Reject 'secret' kind (deferred to v1.1)
    expect(validOperatorRequest({ ...valid, requestKind: 'secret' })).toBe(false);
    // Reject extra field
    expect(validOperatorRequest({ ...valid, extraField: 1 })).toBe(false);
    // Reject title > 120, blank title, summary > 2000, command > 1000
    expect(validOperatorRequest({ ...valid, title: 'x'.repeat(OPERATOR_REQUEST_MAX_TITLE + 1) })).toBe(false);
    expect(validOperatorRequest({ ...valid, title: '   ' })).toBe(false);
    expect(validOperatorRequest({ ...valid, summary: 'x'.repeat(OPERATOR_REQUEST_MAX_SUMMARY + 1) })).toBe(false);
    expect(validOperatorRequest({ ...valid, command: 'x'.repeat(OPERATOR_REQUEST_MAX_COMMAND + 1) })).toBe(false);
    // Reject < 2 or > 4 options, duplicate option ids, label > 48
    expect(validOperatorRequest({ ...valid, options: [{ id: 'only', label: 'Only' }] })).toBe(false);
    expect(validOperatorRequest({
      ...valid,
      options: [
        { id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' },
        { id: 'd', label: 'D' }, { id: 'e', label: 'E' },
      ],
    })).toBe(false);
    expect(validOperatorRequest({
      ...valid,
      options: [{ id: 'dup', label: 'A' }, { id: 'dup', label: 'B' }],
    })).toBe(false);
    expect(validOperatorRequest({
      ...valid,
      options: [{ id: 'a', label: 'x'.repeat(OPERATOR_REQUEST_MAX_OPTION_LABEL + 1) }, { id: 'b', label: 'B' }],
    })).toBe(false);
    // Reject TTL below min or above max
    expect(validOperatorRequest({ ...valid, expiresAt: valid.at + OPERATOR_REQUEST_MIN_TTL_MS - 1 })).toBe(false);
    expect(validOperatorRequest({ ...valid, expiresAt: valid.at + OPERATOR_REQUEST_MAX_TTL_MS + 1 })).toBe(false);

    // Build throws on out-of-bounds inputs
    expect(() => buildOperatorRequestBody({
      roomId: ROOM_ID,
      agentMemberId: AGENT_MEMBER_ID,
      agentDeviceId: agentKey.id,
      operatorId: OPERATOR_ID,
      draft: { title: 't', summary: 's', requestKind: 'secret' as never },
    })).toThrow();
  });

  test('ECDSA signing & verification detect tampering', async () => {
    const agentKey = await makeTestKey();
    const operatorKey = await makeTestKey();
    const req = await makeSignedRequest(agentKey, { allowReply: true });
    expect(await verifyOperatorRequestSignature(req, agentKey.publicKey, verify)).toBe(true);
    expect(await verifyOperatorRequestSignature({ ...req, title: 'Tampered' }, agentKey.publicKey, verify)).toBe(false);
    expect(await verifyOperatorRequestSignature(req, operatorKey.publicKey, verify)).toBe(false);
    // Canonical payload ignores key insertion order
    const { expiresAt, ...restReq } = req;
    const reordered = JSON.parse(JSON.stringify({ expiresAt, ...restReq })) as OperatorRequestPacket;
    expect(operatorRequestSignPayload(reordered)).toEqual(operatorRequestSignPayload(req));

    const resp = await signOperatorResponse({
      kind: 'operator-response',
      roomId: ROOM_ID,
      requestId: req.requestId,
      agentDeviceId: agentKey.id,
      operatorId: OPERATOR_ID,
      responderDeviceId: operatorKey.id,
      optionId: 'approve',
      note: 'Proceed carefully',
      at: req.at + 1000,
    }, operatorKey.signFn, operatorKey.publicKey);
    expect(validOperatorResponse(resp, ROOM_ID)).toBe(true);
    expect(validOperatorResponse({ ...resp, note: 'n'.repeat(OPERATOR_REQUEST_MAX_NOTE + 1) }, ROOM_ID)).toBe(false);
    expect(await verifyOperatorResponseSignature(resp, operatorKey.publicKey, verify)).toBe(true);
    expect(await verifyOperatorResponseSignature({ ...resp, optionId: 'deny' }, operatorKey.publicKey, verify)).toBe(false);
    expect(operatorResponseSignPayload(resp).optionId).toBe('approve');

    const cancel = await signOperatorRequestCancel({
      kind: 'operator-request-cancel',
      roomId: ROOM_ID,
      requestId: req.requestId,
      agentDeviceId: agentKey.id,
      reason: 'aborted',
      at: req.at + 2000,
    }, agentKey.signFn, agentKey.publicKey);
    expect(validOperatorRequestCancel(cancel, ROOM_ID)).toBe(true);
    expect(await verifyOperatorRequestCancelSignature(cancel, agentKey.publicKey, verify)).toBe(true);
    expect(await verifyOperatorRequestCancelSignature({ ...cancel, reason: 'timeout' }, agentKey.publicKey, verify)).toBe(false);
    expect(operatorRequestCancelSignPayload(cancel).reason).toBe('aborted');
  });

  test('enforces OPERATOR_REQUEST_MAX_PENDING = 3 per agent per room and drops expired requests', async () => {
    const agentKey = await makeTestKey();
    const otherAgentKey = await makeTestKey();
    const otherAgentMemberId = '00000000-0000-4000-8000-000000000011';
    const t0 = 1_700_000_000_000;
    const store = new OperatorRequestStore({ now: () => t0 + 1000 });

    const r1 = await makeSignedRequest(agentKey, { at: t0, title: 'Req 1', risk: 'normal' });
    const r2 = await makeSignedRequest(agentKey, { at: t0 + 1, title: 'Req 2', risk: 'high' });
    const r3 = await makeSignedRequest(agentKey, { at: t0 + 2, title: 'Req 3', risk: 'normal', ttlMs: OPERATOR_REQUEST_MIN_TTL_MS });
    const r4 = await makeSignedRequest(agentKey, { at: t0 + 3, title: 'Req 4 (over cap)' });
    const otherAgentReq = await makeSignedRequest(otherAgentKey, { at: t0 + 4, agentMemberId: otherAgentMemberId, title: 'Other agent' });

    expect(store.receiveRequest(r1, t0 + 10).surfaced).toBe(true);
    expect(store.receiveRequest(r2, t0 + 10).surfaced).toBe(true);
    expect(store.receiveRequest(r3, t0 + 10).surfaced).toBe(true);
    // 4th open request for the same agent in same room is dropped
    expect(store.receiveRequest(r4, t0 + 10)).toEqual({ changed: false, surfaced: false });
    // Separate agent in the same room has its own 3-pending budget
    expect(store.receiveRequest(otherAgentReq, t0 + 10).surfaced).toBe(true);

    // Pending sorting: high risk first, then newest
    const snap = store.snapshot(t0 + 10);
    expect(snap.pending.map(r => r.request.title)).toEqual(['Req 2', 'Other agent', 'Req 3', 'Req 1']);

    // Once r3 expires (at t0 + 2 + 60_000), a new request for agentKey is admitted again
    const tAfterExpiry = r3.expiresAt + 1;
    const r5 = await makeSignedRequest(agentKey, { at: tAfterExpiry - 10, title: 'Req 5 after expiry' });
    expect(store.receiveRequest(r5, tAfterExpiry).surfaced).toBe(true);

    // Late-delivered expired request is dropped silently without entering pending or history
    const lateExpired = await makeSignedRequest(agentKey, { at: t0, ttlMs: OPERATOR_REQUEST_MIN_TTL_MS, title: 'Late expired' });
    expect(store.receiveRequest(lateExpired, lateExpired.expiresAt)).toEqual({ changed: false, surfaced: false });
    expect(store.get(lateExpired.requestId, lateExpired.expiresAt)).toBeUndefined();
  });

  test('suppresses pending/notification on catch-up batch with response or cancel, and rejects replay', async () => {
    const agentKey = await makeTestKey();
    const desktopKey = await makeTestKey();
    const phoneKey = await makeTestKey();
    const t0 = 1_700_000_000_000;

    const reqAnswered = await makeSignedRequest(agentKey, { at: t0, title: 'Answered on desktop' });
    const reqCancelled = await makeSignedRequest(agentKey, { at: t0 + 10, title: 'Cancelled by agent' });
    const reqOpen = await makeSignedRequest(agentKey, { at: t0 + 20, title: 'Still open' });
    const reqExpired = await makeSignedRequest(agentKey, { at: t0 - 120_000, ttlMs: OPERATOR_REQUEST_MIN_TTL_MS, title: 'Expired before wakeup' });

    const respDesktop = await signOperatorResponse({
      kind: 'operator-response',
      roomId: ROOM_ID,
      requestId: reqAnswered.requestId,
      agentDeviceId: agentKey.id,
      operatorId: OPERATOR_ID,
      responderDeviceId: desktopKey.id,
      optionId: 'approve',
      note: 'Already approved on desktop',
      at: t0 + 100,
    }, desktopKey.signFn);

    const cancelAgent = await signOperatorRequestCancel({
      kind: 'operator-request-cancel',
      roomId: ROOM_ID,
      requestId: reqCancelled.requestId,
      agentDeviceId: agentKey.id,
      reason: 'superseded',
      at: t0 + 110,
    }, agentKey.signFn);

    const store = new OperatorRequestStore({ now: () => t0 + 500 });
    const batchResult = store.applyBatch([reqAnswered, respDesktop, cancelAgent, reqCancelled, reqOpen, reqExpired], t0 + 500);

    // Only reqOpen surfaces as pending!
    expect(batchResult.surfaced.map(r => r.request.requestId)).toEqual([reqOpen.requestId]);
    const snap = store.snapshot(t0 + 500);
    expect(snap.pending.map(r => r.request.requestId)).toEqual([reqOpen.requestId]);
    expect(snap.history.map(r => ({ id: r.request.requestId, status: r.status, suppressed: r.suppressed }))).toEqual([
      { id: reqCancelled.requestId, status: 'cancelled', suppressed: true },
      { id: reqAnswered.requestId, status: 'answered', suppressed: true },
    ]);

    // Replay/late response from phone on already-settled reqAnswered is ignored
    const latePhoneResp = await signOperatorResponse({
      kind: 'operator-response',
      roomId: ROOM_ID,
      requestId: reqAnswered.requestId,
      agentDeviceId: agentKey.id,
      operatorId: OPERATOR_ID,
      responderDeviceId: phoneKey.id,
      optionId: 'deny',
      at: t0 + 600,
    }, phoneKey.signFn);
    expect(store.receiveResponse(latePhoneResp, t0 + 600)).toEqual({ changed: false, newlyAnswered: false });
    expect(store.get(reqAnswered.requestId, t0 + 600)?.resolution?.optionId).toBe('approve');

    // Duplicate requestId is ignored
    expect(store.receiveRequest(reqOpen, t0 + 600)).toEqual({ changed: false, surfaced: false });

    // Pure fold helper agrees
    const folded = foldOperatorRequests([reqAnswered, respDesktop, reqOpen], t0 + 500);
    expect(folded.pending.map(r => r.request.requestId)).toEqual([reqOpen.requestId]);
    expect(folded.history.map(r => r.request.requestId)).toEqual([reqAnswered.requestId]);
  });

  test('bounds history to 50 entries and 24h TTL, exports private audit log, and clears history safely', async () => {
    const agentKey = await makeTestKey();
    const desktopKey = await makeTestKey();
    const t0 = 1_700_000_000_000;
    const store = new OperatorRequestStore({ now: () => t0 });

    for (let i = 0; i < 60; i++) {
      const req = await makeSignedRequest(agentKey, { at: t0 + i * 10, title: `Item ${i}` });
      const resp = await signOperatorResponse({
        kind: 'operator-response',
        roomId: ROOM_ID,
        requestId: req.requestId,
        agentDeviceId: agentKey.id,
        operatorId: OPERATOR_ID,
        responderDeviceId: desktopKey.id,
        optionId: 'approve',
        at: t0 + i * 10 + 1,
      }, desktopKey.signFn);
      store.applyBatch([req, resp], t0 + i * 10 + 2);
    }

    const openReq = await makeSignedRequest(agentKey, { at: t0 + 1000, title: 'Keep me pending' });
    store.receiveRequest(openReq, t0 + 1001);

    const snap = store.snapshot(t0 + 1001);
    expect(snap.history.length).toBe(OPERATOR_REQUEST_MAX_HISTORY);
    expect(snap.history[0]?.request.title).toBe('Item 59');
    expect(snap.pending.length).toBe(1);

    // Private operator audit export includes room/agent attribution
    const audit = store.auditEntries({ roomTitle: 'Ops Room', agentNames: { [AGENT_MEMBER_ID]: 'DeployBot' } }, t0 + 1001);
    expect(audit.length).toBe(1 + OPERATOR_REQUEST_MAX_HISTORY);
    expect(audit[0]?.roomTitle).toBe('Ops Room');
    expect(audit[0]?.agentName).toBe('DeployBot');
    const jsonl = formatOperatorAuditJsonl(audit);
    expect(jsonl.trim().split('\n').length).toBe(audit.length);

    // State export/import roundtrip preserves pending & bounded history
    const exported = store.exportState(t0 + 1001);
    const reloaded = new OperatorRequestStore({ now: () => t0 + 1001, initial: exported });
    expect(reloaded.snapshot(t0 + 1001).history.length).toBe(OPERATOR_REQUEST_MAX_HISTORY);
    expect(reloaded.snapshot(t0 + 1001).pending.length).toBe(1);

    // 24h pruning removes aged history (openReq itself expires at t0 + 1000 + 15m, so advance 24h past that)
    const after24h = openReq.expiresAt + OPERATOR_REQUEST_HISTORY_TTL_MS;
    expect(reloaded.snapshot(after24h).history.length).toBe(0);

    // clearHistory leaves pending untouched
    expect(store.clearHistory(t0 + 1002)).toBe(true);
    expect(store.snapshot(t0 + 1002).history.length).toBe(0);
    expect(store.snapshot(t0 + 1002).pending.length).toBe(1);
  });
});
