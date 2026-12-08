/**
 * Operator-Only Private Agent Requests — Pure Domain & Wire Protocol (`src/browser/operator-requests.ts`).
 *
 * Pure TypeScript with zero DOM / Node / Bun-only dependencies so browser, daemon, and agent
 * bridge share identical validation, canonical signing payloads, bounds enforcement, expiry
 * pruning, catch-up suppression, and bounded private operator audit-log folding.
 */

import { domainError } from './errors';
import type { RoomStatus } from './protocol';
import { canonicalize, type RosterEntry, type SignedRoster } from './relay-crypto';

export const OPERATOR_REQUEST_MAX_PENDING = 3;
export const OPERATOR_REQUEST_DEFAULT_TTL_MS = 15 * 60_000;
export const OPERATOR_REQUEST_MIN_TTL_MS = 60_000;
export const OPERATOR_REQUEST_MAX_TTL_MS = 60 * 60_000;
export const OPERATOR_REQUEST_MAX_TITLE = 120;
export const OPERATOR_REQUEST_MAX_SUMMARY = 2000;
export const OPERATOR_REQUEST_MAX_COMMAND = 1000;
export const OPERATOR_REQUEST_MAX_NOTE = 2000;
export const OPERATOR_REQUEST_MAX_OPTION_LABEL = 48;
export const OPERATOR_REQUEST_MIN_OPTIONS = 2;
export const OPERATOR_REQUEST_MAX_OPTIONS = 4;
export const OPERATOR_REQUEST_MAX_HISTORY = 50;
export const OPERATOR_REQUEST_HISTORY_TTL_MS = 24 * 60 * 60_000;

const MAX_TIME = 8_640_000_000_000_000;
const MAX_EARLY_TOMBSTONES = 200;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX_64_RE = /^[a-f0-9]{64}$/;
const OPTION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,35}$/;

export const OPERATOR_REQUEST_PACKET_KINDS = [
  'operator-request',
  'operator-response',
  'operator-request-cancel',
] as const;

export type OperatorRequestPacketKind = (typeof OPERATOR_REQUEST_PACKET_KINDS)[number];

export type OperatorRequestKind = 'approval' | 'question' | 'confirm';
export type OperatorRequestRisk = 'normal' | 'high';
export type OperatorRequestOptionTone = 'primary' | 'danger' | 'neutral';
export type OperatorRequestCancelReason = 'timeout' | 'superseded' | 'aborted';
export type OperatorRequestStatus = 'pending' | 'answered' | 'cancelled' | 'expired';

export interface OperatorRequestOption {
  readonly id: string;
  readonly label: string;
  readonly tone?: OperatorRequestOptionTone;
}

export interface OperatorRequestBody {
  readonly kind: 'operator-request';
  readonly roomId: string;
  readonly requestId: string;
  readonly agentMemberId: string;
  readonly agentDeviceId: string;
  readonly operatorId: string;
  readonly requestKind: OperatorRequestKind;
  readonly risk: OperatorRequestRisk;
  readonly title: string;
  readonly summary: string;
  readonly command?: string;
  readonly options: readonly OperatorRequestOption[];
  readonly allowReply?: boolean;
  readonly at: number;
  readonly expiresAt: number;
}

export interface OperatorRequestPacket extends OperatorRequestBody {
  readonly signature: string;
  readonly publicKey?: string;
}

export interface OperatorResponseBody {
  readonly kind: 'operator-response';
  readonly roomId: string;
  readonly requestId: string;
  readonly agentDeviceId: string;
  readonly operatorId: string;
  readonly responderDeviceId: string;
  readonly optionId: string | null;
  readonly note?: string;
  readonly at: number;
}

export interface OperatorResponsePacket extends OperatorResponseBody {
  readonly signature: string;
  readonly publicKey?: string;
}

export interface OperatorRequestCancelBody {
  readonly kind: 'operator-request-cancel';
  readonly roomId: string;
  readonly requestId: string;
  readonly agentDeviceId: string;
  readonly reason?: OperatorRequestCancelReason;
  readonly at: number;
}

export interface OperatorRequestCancelPacket extends OperatorRequestCancelBody {
  readonly signature: string;
  readonly publicKey?: string;
}

export type OperatorRequestAnyPacket =
  | OperatorRequestPacket
  | OperatorResponsePacket
  | OperatorRequestCancelPacket;

export interface OperatorRequestDraft {
  readonly requestId?: string;
  readonly requestKind?: OperatorRequestKind;
  readonly risk?: OperatorRequestRisk;
  readonly title: string;
  readonly summary: string;
  readonly command?: string;
  readonly options?: readonly OperatorRequestOption[];
  readonly allowReply?: boolean;
  readonly ttlMs?: number;
}

export interface OperatorRequestResolution {
  readonly status: 'answered' | 'cancelled' | 'expired';
  readonly at: number;
  readonly optionId: string | null;
  readonly optionLabel?: string;
  readonly note?: string;
  readonly responderDeviceId?: string;
  readonly cancelReason?: OperatorRequestCancelReason;
}

export interface OperatorRequestRecord {
  readonly request: OperatorRequestPacket;
  readonly status: OperatorRequestStatus;
  readonly receivedAt: number;
  readonly resolution?: OperatorRequestResolution;
  /** True when settled before ever surfacing as pending (e.g., catch-up batch suppression). */
  readonly suppressed?: boolean;
}

export interface OperatorRequestSnapshot {
  readonly pending: readonly OperatorRequestRecord[];
  readonly history: readonly OperatorRequestRecord[];
}

export interface OperatorAuditEntry {
  readonly requestId: string;
  readonly roomId: string;
  readonly roomTitle?: string;
  readonly agentMemberId: string;
  readonly agentName?: string;
  readonly agentDeviceId: string;
  readonly operatorId: string;
  readonly requestKind: OperatorRequestKind;
  readonly risk: OperatorRequestRisk;
  readonly title: string;
  readonly summary: string;
  readonly command?: string;
  readonly options: readonly OperatorRequestOption[];
  readonly allowReply?: boolean;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly receivedAt: number;
  readonly status: OperatorRequestStatus;
  readonly optionId: string | null;
  readonly optionLabel?: string;
  readonly note?: string;
  readonly responderDeviceId?: string;
  readonly cancelReason?: OperatorRequestCancelReason;
  readonly resolvedAt?: number;
}

export interface OperatorRequestEarlyResponse {
  readonly packet: OperatorResponsePacket;
  readonly receivedAt: number;
}

export interface OperatorRequestEarlyCancel {
  readonly packet: OperatorRequestCancelPacket;
  readonly receivedAt: number;
}

export interface OperatorRequestStoreState {
  readonly records: readonly OperatorRequestRecord[];
  readonly earlyResponses?: readonly OperatorRequestEarlyResponse[];
  readonly earlyCancels?: readonly OperatorRequestEarlyCancel[];
}

export type OperatorRequestSignFn = (value: unknown) => Promise<string>;
export type OperatorRequestVerifyFn = (publicKey: string, value: unknown, signature: string) => Promise<boolean>;

const OPERATOR_REQUEST_KIND_SET = new Set<string>(OPERATOR_REQUEST_PACKET_KINDS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed);
  return Object.keys(value).every(k => allowedSet.has(k));
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && HEX_64_RE.test(value);
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIME;
}

function isNonEmptyBoundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function isBoundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function isValidTone(value: unknown): value is OperatorRequestOptionTone {
  return value === 'primary' || value === 'danger' || value === 'neutral';
}

function isValidOption(value: unknown): value is OperatorRequestOption {
  if (!isPlainRecord(value)) return false;
  if (!hasOnlyKeys(value, ['id', 'label', 'tone'])) return false;
  if (typeof value.id !== 'string' || !OPTION_ID_RE.test(value.id)) return false;
  if (!isNonEmptyBoundedString(value.label, OPERATOR_REQUEST_MAX_OPTION_LABEL)) return false;
  if (value.tone !== undefined && !isValidTone(value.tone)) return false;
  return true;
}

/** True when `kind` is one of the three operator-request wire packet kinds. */
export function isOperatorRequestPacketKind(kind: unknown): kind is OperatorRequestPacketKind {
  return typeof kind === 'string' && OPERATOR_REQUEST_KIND_SET.has(kind);
}

/** Returns the default option buttons for a given `OperatorRequestKind`. */
export function defaultOptionsForKind(kind: OperatorRequestKind): readonly OperatorRequestOption[] {
  switch (kind) {
    case 'approval':
      return [
        { id: 'approve', label: 'Approve', tone: 'primary' },
        { id: 'deny', label: 'Deny', tone: 'danger' },
      ];
    case 'confirm':
      return [
        { id: 'confirm', label: 'Confirm', tone: 'primary' },
        { id: 'cancel', label: 'Cancel', tone: 'neutral' },
      ];
    case 'question':
      return [
        { id: 'yes', label: 'Yes', tone: 'primary' },
        { id: 'no', label: 'No', tone: 'neutral' },
      ];
  }
}

/** Validates an `OperatorRequestPacket` (and optional matching `roomId`). */
export function validOperatorRequest(packet: unknown, roomId?: string): packet is OperatorRequestPacket {
  if (!isPlainRecord(packet)) return false;
  if (!hasOnlyKeys(packet, [
    'kind', 'roomId', 'requestId', 'agentMemberId', 'agentDeviceId', 'operatorId',
    'requestKind', 'risk', 'title', 'summary', 'command', 'options', 'allowReply',
    'at', 'expiresAt', 'signature', 'publicKey',
  ])) {
    return false;
  }
  if (packet.kind !== 'operator-request') return false;
  if (!isUuid(packet.roomId) || (roomId !== undefined && packet.roomId !== roomId)) return false;
  if (!isUuid(packet.requestId)) return false;
  if (!isUuid(packet.agentMemberId)) return false;
  if (!isHex64(packet.agentDeviceId)) return false;
  if (!isUuid(packet.operatorId)) return false;
  if (packet.requestKind !== 'approval' && packet.requestKind !== 'question' && packet.requestKind !== 'confirm') return false;
  if (packet.risk !== 'normal' && packet.risk !== 'high') return false;
  if (!isNonEmptyBoundedString(packet.title, OPERATOR_REQUEST_MAX_TITLE)) return false;
  if (!isBoundedString(packet.summary, OPERATOR_REQUEST_MAX_SUMMARY)) return false;
  if (packet.command !== undefined && !isBoundedString(packet.command, OPERATOR_REQUEST_MAX_COMMAND)) return false;
  if (!Array.isArray(packet.options)) return false;
  if (packet.options.length < OPERATOR_REQUEST_MIN_OPTIONS || packet.options.length > OPERATOR_REQUEST_MAX_OPTIONS) return false;
  const seenOptionIds = new Set<string>();
  for (const opt of packet.options) {
    if (!isValidOption(opt)) return false;
    if (seenOptionIds.has(opt.id)) return false;
    seenOptionIds.add(opt.id);
  }
  if (packet.allowReply !== undefined && typeof packet.allowReply !== 'boolean') return false;
  if (!isValidTimestamp(packet.at) || !isValidTimestamp(packet.expiresAt)) return false;
  const ttl = packet.expiresAt - packet.at;
  if (ttl < OPERATOR_REQUEST_MIN_TTL_MS || ttl > OPERATOR_REQUEST_MAX_TTL_MS) return false;
  if (typeof packet.signature !== 'string' || !packet.signature) return false;
  if (packet.publicKey !== undefined && (typeof packet.publicKey !== 'string' || !packet.publicKey)) return false;
  return true;
}

/** Validates an `OperatorResponsePacket` (and optional matching `roomId`). */
export function validOperatorResponse(packet: unknown, roomId?: string): packet is OperatorResponsePacket {
  if (!isPlainRecord(packet)) return false;
  if (!hasOnlyKeys(packet, [
    'kind', 'roomId', 'requestId', 'agentDeviceId', 'operatorId',
    'responderDeviceId', 'optionId', 'note', 'at', 'signature', 'publicKey',
  ])) {
    return false;
  }
  if (packet.kind !== 'operator-response') return false;
  if (!isUuid(packet.roomId) || (roomId !== undefined && packet.roomId !== roomId)) return false;
  if (!isUuid(packet.requestId)) return false;
  if (!isHex64(packet.agentDeviceId)) return false;
  if (!isUuid(packet.operatorId)) return false;
  if (!isHex64(packet.responderDeviceId)) return false;
  if (packet.optionId !== null && (typeof packet.optionId !== 'string' || !OPTION_ID_RE.test(packet.optionId))) return false;
  if (packet.note !== undefined && !isBoundedString(packet.note, OPERATOR_REQUEST_MAX_NOTE)) return false;
  if (!isValidTimestamp(packet.at)) return false;
  if (typeof packet.signature !== 'string' || !packet.signature) return false;
  if (packet.publicKey !== undefined && (typeof packet.publicKey !== 'string' || !packet.publicKey)) return false;
  return true;
}

/** Validates an `OperatorRequestCancelPacket` (and optional matching `roomId`). */
export function validOperatorRequestCancel(packet: unknown, roomId?: string): packet is OperatorRequestCancelPacket {
  if (!isPlainRecord(packet)) return false;
  if (!hasOnlyKeys(packet, [
    'kind', 'roomId', 'requestId', 'agentDeviceId', 'reason', 'at', 'signature', 'publicKey',
  ])) {
    return false;
  }
  if (packet.kind !== 'operator-request-cancel') return false;
  if (!isUuid(packet.roomId) || (roomId !== undefined && packet.roomId !== roomId)) return false;
  if (!isUuid(packet.requestId)) return false;
  if (!isHex64(packet.agentDeviceId)) return false;
  if (packet.reason !== undefined && packet.reason !== 'timeout' && packet.reason !== 'superseded' && packet.reason !== 'aborted') {
    return false;
  }
  if (!isValidTimestamp(packet.at)) return false;
  if (typeof packet.signature !== 'string' || !packet.signature) return false;
  if (packet.publicKey !== undefined && (typeof packet.publicKey !== 'string' || !packet.publicKey)) return false;
  return true;
}

/** Returns the canonical unsigned object signed/verified for `OperatorRequestPacket`. */
export function operatorRequestSignPayload(packet: OperatorRequestBody | OperatorRequestPacket): OperatorRequestBody {
  const {
    kind, roomId, requestId, agentMemberId, agentDeviceId, operatorId,
    requestKind, risk, title, summary, command, options, allowReply, at, expiresAt,
  } = packet;
  return canonicalize({
    kind,
    roomId,
    requestId,
    agentMemberId,
    agentDeviceId,
    operatorId,
    requestKind,
    risk,
    title,
    summary,
    ...(command !== undefined ? { command } : {}),
    options: options.map(o => ({
      id: o.id,
      label: o.label,
      ...(o.tone !== undefined ? { tone: o.tone } : {}),
    })),
    ...(allowReply !== undefined ? { allowReply } : {}),
    at,
    expiresAt,
  });
}

/** Returns the canonical unsigned object signed/verified for `OperatorResponsePacket`. */
export function operatorResponseSignPayload(packet: OperatorResponseBody | OperatorResponsePacket): OperatorResponseBody {
  const {
    kind, roomId, requestId, agentDeviceId, operatorId, responderDeviceId, optionId, note, at,
  } = packet;
  return canonicalize({
    kind,
    roomId,
    requestId,
    agentDeviceId,
    operatorId,
    responderDeviceId,
    optionId,
    ...(note !== undefined ? { note } : {}),
    at,
  });
}

/** Returns the canonical unsigned object signed/verified for `OperatorRequestCancelPacket`. */
export function operatorRequestCancelSignPayload(packet: OperatorRequestCancelBody | OperatorRequestCancelPacket): OperatorRequestCancelBody {
  const { kind, roomId, requestId, agentDeviceId, reason, at } = packet;
  return canonicalize({
    kind,
    roomId,
    requestId,
    agentDeviceId,
    ...(reason !== undefined ? { reason } : {}),
    at,
  });
}

/** Signs an `OperatorRequestBody` using the device's ECDSA sign function. */
export async function signOperatorRequest(
  body: OperatorRequestBody,
  signFn: OperatorRequestSignFn,
  publicKey?: string,
): Promise<OperatorRequestPacket> {
  const payload = operatorRequestSignPayload(body);
  const signature = await signFn(payload);
  return { ...payload, signature, ...(publicKey ? { publicKey } : {}) };
}

/** Signs an `OperatorResponseBody` using the operator device's ECDSA sign function. */
export async function signOperatorResponse(
  body: OperatorResponseBody,
  signFn: OperatorRequestSignFn,
  publicKey?: string,
): Promise<OperatorResponsePacket> {
  const payload = operatorResponseSignPayload(body);
  const signature = await signFn(payload);
  return { ...payload, signature, ...(publicKey ? { publicKey } : {}) };
}

/** Signs an `OperatorRequestCancelBody` using the agent device's ECDSA sign function. */
export async function signOperatorRequestCancel(
  body: OperatorRequestCancelBody,
  signFn: OperatorRequestSignFn,
  publicKey?: string,
): Promise<OperatorRequestCancelPacket> {
  const payload = operatorRequestCancelSignPayload(body);
  const signature = await signFn(payload);
  return { ...payload, signature, ...(publicKey ? { publicKey } : {}) };
}

/** Verifies an `OperatorRequestPacket` signature against the trusted roster public key. */
export async function verifyOperatorRequestSignature(
  packet: OperatorRequestPacket,
  publicKey: string,
  verifyFn: OperatorRequestVerifyFn,
): Promise<boolean> {
  if (packet.publicKey !== undefined && packet.publicKey !== publicKey) return false;
  return verifyFn(publicKey, operatorRequestSignPayload(packet), packet.signature);
}

/** Verifies an `OperatorResponsePacket` signature against the trusted responder public key. */
export async function verifyOperatorResponseSignature(
  packet: OperatorResponsePacket,
  publicKey: string,
  verifyFn: OperatorRequestVerifyFn,
): Promise<boolean> {
  if (packet.publicKey !== undefined && packet.publicKey !== publicKey) return false;
  return verifyFn(publicKey, operatorResponseSignPayload(packet), packet.signature);
}

/** Verifies an `OperatorRequestCancelPacket` signature against the trusted agent public key. */
export async function verifyOperatorRequestCancelSignature(
  packet: OperatorRequestCancelPacket,
  publicKey: string,
  verifyFn: OperatorRequestVerifyFn,
): Promise<boolean> {
  if (packet.publicKey !== undefined && packet.publicKey !== publicKey) return false;
  return verifyFn(publicKey, operatorRequestCancelSignPayload(packet), packet.signature);
}

/** Builds and validates an unsigned `OperatorRequestBody` from a caller draft. */
export function buildOperatorRequestBody(params: {
  roomId: string;
  agentMemberId: string;
  agentDeviceId: string;
  operatorId: string;
  draft: OperatorRequestDraft;
  at?: number;
  requestId?: string;
}): OperatorRequestBody {
  const { roomId, agentMemberId, agentDeviceId, operatorId, draft } = params;
  const at = params.at ?? Date.now();
  const requestId = (params.requestId ?? draft.requestId ?? crypto.randomUUID()).toLowerCase();
  const requestKind: OperatorRequestKind = draft.requestKind ?? 'approval';
  const risk: OperatorRequestRisk = draft.risk ?? 'normal';
  if (requestKind !== 'approval' && requestKind !== 'question' && requestKind !== 'confirm') {
    throw new Error('Request kind must be approval, question, or confirm.');
  }
  if (risk !== 'normal' && risk !== 'high') {
    throw new Error('Request risk must be normal or high.');
  }
  if (!isUuid(roomId)) throw new Error('Invalid roomId for operator request.');
  if (!isUuid(requestId)) throw new Error('Request ID must be a UUID.');
  if (!isUuid(agentMemberId)) throw new Error('Invalid agentMemberId for operator request.');
  if (!isHex64(agentDeviceId)) throw new Error('Invalid agentDeviceId for operator request.');
  if (!isUuid(operatorId)) throw new Error('Agent has no valid operatorId.');
  if (!isNonEmptyBoundedString(draft.title, OPERATOR_REQUEST_MAX_TITLE)) {
    throw new Error(`Title must be 1–${OPERATOR_REQUEST_MAX_TITLE} characters.`);
  }
  if (!isBoundedString(draft.summary, OPERATOR_REQUEST_MAX_SUMMARY)) {
    throw new Error(`Summary must be at most ${OPERATOR_REQUEST_MAX_SUMMARY} characters.`);
  }
  if (draft.command !== undefined && !isBoundedString(draft.command, OPERATOR_REQUEST_MAX_COMMAND)) {
    throw new Error(`Command must be at most ${OPERATOR_REQUEST_MAX_COMMAND} characters.`);
  }
  const ttlMs = draft.ttlMs ?? OPERATOR_REQUEST_DEFAULT_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < OPERATOR_REQUEST_MIN_TTL_MS || ttlMs > OPERATOR_REQUEST_MAX_TTL_MS) {
    throw new Error(`TTL must be between ${OPERATOR_REQUEST_MIN_TTL_MS / 1000}s and ${OPERATOR_REQUEST_MAX_TTL_MS / 1000}s.`);
  }
  const rawOptions = draft.options && draft.options.length > 0
    ? draft.options
    : defaultOptionsForKind(requestKind);
  if (rawOptions.length < OPERATOR_REQUEST_MIN_OPTIONS || rawOptions.length > OPERATOR_REQUEST_MAX_OPTIONS) {
    throw new Error(`Provide between ${OPERATOR_REQUEST_MIN_OPTIONS} and ${OPERATOR_REQUEST_MAX_OPTIONS} options.`);
  }
  const seenIds = new Set<string>();
  const options: OperatorRequestOption[] = rawOptions.map(opt => {
    if (!isValidOption(opt)) {
      throw new Error(`Invalid option: id must match [a-z0-9][a-z0-9_-]* and label must be 1–${OPERATOR_REQUEST_MAX_OPTION_LABEL} chars.`);
    }
    if (seenIds.has(opt.id)) throw new Error(`Duplicate option id "${opt.id}".`);
    seenIds.add(opt.id);
    return {
      id: opt.id,
      label: opt.label.trim(),
      ...(opt.tone !== undefined ? { tone: opt.tone } : {}),
    };
  });
  return {
    kind: 'operator-request',
    roomId,
    requestId,
    agentMemberId,
    agentDeviceId,
    operatorId,
    requestKind,
    risk,
    title: draft.title.trim(),
    summary: draft.summary,
    ...(draft.command !== undefined ? { command: draft.command } : {}),
    options,
    ...(draft.allowReply ? { allowReply: true } : {}),
    at,
    expiresAt: at + ttlMs,
  };
}

function sortPendingRecords(records: OperatorRequestRecord[]): OperatorRequestRecord[] {
  return records.sort((a, b) => {
    const riskRankA = a.request.risk === 'high' ? 0 : 1;
    const riskRankB = b.request.risk === 'high' ? 0 : 1;
    if (riskRankA !== riskRankB) return riskRankA - riskRankB;
    if (a.request.at !== b.request.at) return b.request.at - a.request.at;
    return a.request.requestId.localeCompare(b.request.requestId);
  });
}

function sortHistoryRecords(records: OperatorRequestRecord[]): OperatorRequestRecord[] {
  return records.sort((a, b) => {
    const resolvedA = a.resolution?.at ?? a.receivedAt;
    const resolvedB = b.resolution?.at ?? b.receivedAt;
    if (resolvedA !== resolvedB) return resolvedB - resolvedA;
    return a.request.requestId.localeCompare(b.request.requestId);
  });
}

function optionMatchesRequest(request: OperatorRequestPacket, optionId: string | null): boolean {
  if (optionId === null) return true;
  return request.options.some(o => o.id === optionId);
}

function optionLabelFor(request: OperatorRequestPacket, optionId: string | null): string | undefined {
  if (optionId === null) return undefined;
  return request.options.find(o => o.id === optionId)?.label;
}

/**
 * Stateful, bounded store for operator-only requests on one device (or across catch-up batches).
 *
 * Enforces:
 * - `OPERATOR_REQUEST_MAX_PENDING` per `(roomId, agentMemberId)`
 * - Expiry drop on late delivery (`now >= request.expiresAt`)
 * - Catch-up batch suppression when `operator-response` or `operator-request-cancel` arrives
 *   alongside (or before) `operator-request`
 * - Non-replayable settlement (duplicate/late responses or requests for settled IDs are ignored)
 * - Bounded 24h / 50-entry history
 */
export class OperatorRequestStore {
  private readonly nowFn: () => number;
  private records = new Map<string, OperatorRequestRecord>();
  private earlyResponses = new Map<string, OperatorRequestEarlyResponse>();
  private earlyCancels = new Map<string, OperatorRequestEarlyCancel>();

  constructor(options: { now?: () => number; initial?: OperatorRequestStoreState } = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    if (options.initial) this.loadState(options.initial, this.nowFn());
  }

  /** Restores previously persisted state, discarding malformed entries and pruning expired history. */
  loadState(state: unknown, now = this.nowFn()): boolean {
    if (!isPlainRecord(state)) return false;
    this.records.clear();
    this.earlyResponses.clear();
    this.earlyCancels.clear();
    if (Array.isArray(state.records)) {
      for (const raw of state.records) {
        if (!isPlainRecord(raw)) continue;
        if (!validOperatorRequest(raw.request)) continue;
        const status = raw.status;
        if (status !== 'pending' && status !== 'answered' && status !== 'cancelled' && status !== 'expired') continue;
        const receivedAt = isValidTimestamp(raw.receivedAt) ? raw.receivedAt : raw.request.at;
        let resolution: OperatorRequestResolution | undefined;
        if (status !== 'pending') {
          if (!isPlainRecord(raw.resolution)) continue;
          const resStatus = raw.resolution.status;
          if ((resStatus !== 'answered' && resStatus !== 'cancelled' && resStatus !== 'expired') || resStatus !== status || !isValidTimestamp(raw.resolution.at)) continue;
          const optionId = raw.resolution.optionId === null
            ? null
            : (typeof raw.resolution.optionId === 'string' && OPTION_ID_RE.test(raw.resolution.optionId) ? raw.resolution.optionId : undefined);
          if (optionId === undefined) continue;
          resolution = {
            status: resStatus,
            at: raw.resolution.at,
            optionId,
            ...(typeof raw.resolution.optionLabel === 'string' ? { optionLabel: raw.resolution.optionLabel } : {}),
            ...(typeof raw.resolution.note === 'string' && raw.resolution.note.length <= OPERATOR_REQUEST_MAX_NOTE ? { note: raw.resolution.note } : {}),
            ...(isHex64(raw.resolution.responderDeviceId) ? { responderDeviceId: raw.resolution.responderDeviceId } : {}),
            ...(raw.resolution.cancelReason === 'timeout' || raw.resolution.cancelReason === 'superseded' || raw.resolution.cancelReason === 'aborted'
              ? { cancelReason: raw.resolution.cancelReason }
              : {}),
          };
        }
        this.records.set(raw.request.requestId, {
          request: raw.request,
          status,
          receivedAt,
          ...(resolution ? { resolution } : {}),
          ...(raw.suppressed === true ? { suppressed: true } : {}),
        });
      }
    }
    if (Array.isArray(state.earlyResponses)) {
      for (const item of state.earlyResponses) {
        if (!isPlainRecord(item) || !validOperatorResponse(item.packet) || !isValidTimestamp(item.receivedAt)) continue;
        this.earlyResponses.set(item.packet.requestId, { packet: item.packet, receivedAt: item.receivedAt });
      }
    }
    if (Array.isArray(state.earlyCancels)) {
      for (const item of state.earlyCancels) {
        if (!isPlainRecord(item) || !validOperatorRequestCancel(item.packet) || !isValidTimestamp(item.receivedAt)) continue;
        this.earlyCancels.set(item.packet.requestId, { packet: item.packet, receivedAt: item.receivedAt });
      }
    }
    this.prune(now);
    return true;
  }

  /** Exports serializable state after pruning expired entries. */
  exportState(now = this.nowFn()): OperatorRequestStoreState {
    this.prune(now);
    const snap = this.snapshot(now);
    const earlyResponses = [...this.earlyResponses.values()];
    const earlyCancels = [...this.earlyCancels.values()];
    return {
      records: [...snap.pending, ...snap.history],
      ...(earlyResponses.length ? { earlyResponses } : {}),
      ...(earlyCancels.length ? { earlyCancels } : {}),
    };
  }

  /** Prunes expired pending requests into bounded 24h/50-entry history and trims old tombstones. */
  prune(now = this.nowFn()): boolean {
    let changed = false;
    for (const [id, rec] of this.records) {
      if (rec.status === 'pending' && now >= rec.request.expiresAt) {
        this.records.set(id, {
          ...rec,
          status: 'expired',
          resolution: {
            status: 'expired',
            at: rec.request.expiresAt,
            optionId: null,
          },
        });
        changed = true;
      }
    }
    const history: OperatorRequestRecord[] = [];
    for (const [id, rec] of this.records) {
      if (rec.status === 'pending') continue;
      const resolvedAt = rec.resolution?.at ?? rec.receivedAt;
      if (now - resolvedAt >= OPERATOR_REQUEST_HISTORY_TTL_MS) {
        this.records.delete(id);
        changed = true;
      } else {
        history.push(rec);
      }
    }
    if (history.length > OPERATOR_REQUEST_MAX_HISTORY) {
      sortHistoryRecords(history);
      for (const dropped of history.slice(OPERATOR_REQUEST_MAX_HISTORY)) {
        this.records.delete(dropped.request.requestId);
        changed = true;
      }
    }
    for (const [id, item] of this.earlyResponses) {
      if (now - item.receivedAt >= OPERATOR_REQUEST_HISTORY_TTL_MS) {
        this.earlyResponses.delete(id);
        changed = true;
      }
    }
    for (const [id, item] of this.earlyCancels) {
      if (now - item.receivedAt >= OPERATOR_REQUEST_HISTORY_TTL_MS) {
        this.earlyCancels.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  /** Number of currently open (unexpired, unsettled) requests for `(roomId, agentMemberId)`. */
  pendingCountForAgent(roomId: string, agentMemberId: string, now = this.nowFn()): number {
    this.prune(now);
    let count = 0;
    for (const rec of this.records.values()) {
      if (rec.status === 'pending' && rec.request.roomId === roomId && rec.request.agentMemberId === agentMemberId) {
        count++;
      }
    }
    return count;
  }

  /** Looks up a single request by ID after applying expiry checks. */
  get(requestId: string, now = this.nowFn()): OperatorRequestRecord | undefined {
    this.prune(now);
    return this.records.get(requestId);
  }

  /** Returns sorted `pending` (high-risk first, then newest) and `history` (newest resolved first). */
  snapshot(now = this.nowFn()): OperatorRequestSnapshot {
    this.prune(now);
    const pending: OperatorRequestRecord[] = [];
    const history: OperatorRequestRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.status === 'pending') pending.push(rec);
      else history.push(rec);
    }
    return {
      pending: sortPendingRecords(pending),
      history: sortHistoryRecords(history),
    };
  }

  /** Clears resolved/cancelled/expired history (never clears pending requests). */
  clearHistory(now = this.nowFn()): boolean {
    this.prune(now);
    let removed = false;
    for (const [id, rec] of this.records) {
      if (rec.status !== 'pending') {
        this.records.delete(id);
        removed = true;
      }
    }
    return removed;
  }

  /** Exports settled + pending entries as the operator's local private audit log. */
  auditEntries(meta?: { roomTitle?: string; agentNames?: ReadonlyMap<string, string> | Record<string, string> }, now = this.nowFn()): OperatorAuditEntry[] {
    const snap = this.snapshot(now);
    const all = [...snap.pending, ...snap.history];
    const lookupAgentName = (memberId: string): string | undefined => {
      if (!meta?.agentNames) return undefined;
      if (meta.agentNames instanceof Map) return meta.agentNames.get(memberId);
      return (meta.agentNames as Record<string, string>)[memberId];
    };
    return all.map(rec => {
      const req = rec.request;
      const agentName = lookupAgentName(req.agentMemberId);
      return {
        requestId: req.requestId,
        roomId: req.roomId,
        ...(meta?.roomTitle ? { roomTitle: meta.roomTitle } : {}),
        agentMemberId: req.agentMemberId,
        ...(agentName ? { agentName } : {}),
        agentDeviceId: req.agentDeviceId,
        operatorId: req.operatorId,
        requestKind: req.requestKind,
        risk: req.risk,
        title: req.title,
        summary: req.summary,
        ...(req.command !== undefined ? { command: req.command } : {}),
        options: req.options,
        ...(req.allowReply ? { allowReply: true } : {}),
        requestedAt: req.at,
        expiresAt: req.expiresAt,
        receivedAt: rec.receivedAt,
        status: rec.status,
        optionId: rec.resolution?.optionId ?? null,
        ...(rec.resolution?.optionLabel !== undefined ? { optionLabel: rec.resolution.optionLabel } : {}),
        ...(rec.resolution?.note !== undefined ? { note: rec.resolution.note } : {}),
        ...(rec.resolution?.responderDeviceId ? { responderDeviceId: rec.resolution.responderDeviceId } : {}),
        ...(rec.resolution?.cancelReason ? { cancelReason: rec.resolution.cancelReason } : {}),
        ...(rec.resolution?.at !== undefined ? { resolvedAt: rec.resolution.at } : {}),
      };
    });
  }

  /** Applies a single inbound/outbound `OperatorRequestPacket`. Returns whether store state changed. */
  receiveRequest(packet: OperatorRequestPacket, now = this.nowFn()): { changed: boolean; surfaced: boolean } {
    this.prune(now);
    if (!validOperatorRequest(packet)) return { changed: false, surfaced: false };
    // Non-replayable: ignore already-known requestIds.
    if (this.records.has(packet.requestId)) return { changed: false, surfaced: false };

    // Drop/ignore expired queued requests delivered late.
    if (now >= packet.expiresAt) {
      this.earlyResponses.delete(packet.requestId);
      this.earlyCancels.delete(packet.requestId);
      return { changed: false, surfaced: false };
    }

    // Check if a matching response arrived earlier (or out-of-order in catch-up).
    const earlyResp = this.earlyResponses.get(packet.requestId);
    if (earlyResp) {
      this.earlyResponses.delete(packet.requestId);
      const r = earlyResp.packet;
      if (
        r.roomId === packet.roomId
        && r.agentDeviceId === packet.agentDeviceId
        && r.operatorId === packet.operatorId
        && optionMatchesRequest(packet, r.optionId)
      ) {
        this.records.set(packet.requestId, {
          request: packet,
          status: 'answered',
          receivedAt: now,
          suppressed: true,
          resolution: {
            status: 'answered',
            at: r.at,
            optionId: r.optionId,
            ...(optionLabelFor(packet, r.optionId) !== undefined ? { optionLabel: optionLabelFor(packet, r.optionId) } : {}),
            ...(r.note !== undefined ? { note: r.note } : {}),
            responderDeviceId: r.responderDeviceId,
          },
        });
        this.prune(now);
        return { changed: true, surfaced: false };
      }
    }

    // Check if a matching cancel arrived earlier.
    const earlyCancel = this.earlyCancels.get(packet.requestId);
    if (earlyCancel) {
      this.earlyCancels.delete(packet.requestId);
      const c = earlyCancel.packet;
      if (c.roomId === packet.roomId && c.agentDeviceId === packet.agentDeviceId) {
        this.records.set(packet.requestId, {
          request: packet,
          status: 'cancelled',
          receivedAt: now,
          suppressed: true,
          resolution: {
            status: 'cancelled',
            at: c.at,
            optionId: null,
            ...(c.reason ? { cancelReason: c.reason } : {}),
          },
        });
        this.prune(now);
        return { changed: true, surfaced: false };
      }
    }

    // Enforce max pending per agent per room.
    if (this.pendingCountForAgent(packet.roomId, packet.agentMemberId, now) >= OPERATOR_REQUEST_MAX_PENDING) {
      return { changed: false, surfaced: false };
    }

    this.records.set(packet.requestId, {
      request: packet,
      status: 'pending',
      receivedAt: now,
    });
    return { changed: true, surfaced: true };
  }

  /** Applies an `OperatorResponsePacket`. Returns whether it transitioned a request from pending/tombstone. */
  receiveResponse(
    packet: OperatorResponsePacket,
    now = this.nowFn(),
    opts?: { enforceNotExpired?: boolean },
  ): { changed: boolean; newlyAnswered: boolean } {
    this.prune(now);
    if (!validOperatorResponse(packet)) return { changed: false, newlyAnswered: false };
    const existing = this.records.get(packet.requestId);
    if (!existing) {
      if (!this.earlyResponses.has(packet.requestId) && !this.earlyCancels.has(packet.requestId)) {
        if (this.earlyResponses.size >= MAX_EARLY_TOMBSTONES) {
          const oldest = this.earlyResponses.keys().next().value;
          if (oldest !== undefined) this.earlyResponses.delete(oldest);
        }
        this.earlyResponses.set(packet.requestId, { packet, receivedAt: now });
        return { changed: true, newlyAnswered: false };
      }
      return { changed: false, newlyAnswered: false };
    }
    if (existing.status !== 'pending') return { changed: false, newlyAnswered: false };
    const req = existing.request;
    if (
      packet.roomId !== req.roomId
      || packet.agentDeviceId !== req.agentDeviceId
      || packet.operatorId !== req.operatorId
      || !optionMatchesRequest(req, packet.optionId)
    ) {
      return { changed: false, newlyAnswered: false };
    }
    if (opts?.enforceNotExpired && (now >= req.expiresAt || packet.at >= req.expiresAt)) {
      return { changed: false, newlyAnswered: false };
    }
    this.records.set(packet.requestId, {
      ...existing,
      status: 'answered',
      resolution: {
        status: 'answered',
        at: packet.at,
        optionId: packet.optionId,
        ...(optionLabelFor(req, packet.optionId) !== undefined ? { optionLabel: optionLabelFor(req, packet.optionId) } : {}),
        ...(packet.note !== undefined ? { note: packet.note } : {}),
        responderDeviceId: packet.responderDeviceId,
      },
    });
    this.prune(now);
    return { changed: true, newlyAnswered: true };
  }

  /** Applies an `OperatorRequestCancelPacket`. */
  receiveCancel(packet: OperatorRequestCancelPacket, now = this.nowFn()): { changed: boolean; newlyCancelled: boolean } {
    this.prune(now);
    if (!validOperatorRequestCancel(packet)) return { changed: false, newlyCancelled: false };
    const existing = this.records.get(packet.requestId);
    if (!existing) {
      if (!this.earlyCancels.has(packet.requestId) && !this.earlyResponses.has(packet.requestId)) {
        if (this.earlyCancels.size >= MAX_EARLY_TOMBSTONES) {
          const oldest = this.earlyCancels.keys().next().value;
          if (oldest !== undefined) this.earlyCancels.delete(oldest);
        }
        this.earlyCancels.set(packet.requestId, { packet, receivedAt: now });
        return { changed: true, newlyCancelled: false };
      }
      return { changed: false, newlyCancelled: false };
    }
    if (existing.status !== 'pending') return { changed: false, newlyCancelled: false };
    if (packet.roomId !== existing.request.roomId || packet.agentDeviceId !== existing.request.agentDeviceId) {
      return { changed: false, newlyCancelled: false };
    }
    this.records.set(packet.requestId, {
      ...existing,
      status: 'cancelled',
      resolution: {
        status: 'cancelled',
        at: packet.at,
        optionId: null,
        ...(packet.reason ? { cancelReason: packet.reason } : {}),
      },
    });
    this.prune(now);
    return { changed: true, newlyCancelled: true };
  }

  /**
   * Applies a catch-up batch of packets atomically so any `operator-request` whose matching
   * `operator-response` or `operator-request-cancel` is in the same batch is settled immediately
   * and NEVER surfaces as pending or emits a notification.
   */
  applyBatch(packets: readonly OperatorRequestAnyPacket[], now = this.nowFn()): {
    changed: boolean;
    surfaced: OperatorRequestRecord[];
  } {
    this.prune(now);
    const responsesByReq = new Map<string, OperatorResponsePacket>();
    const cancelsByReq = new Map<string, OperatorRequestCancelPacket>();
    const requests: OperatorRequestPacket[] = [];

    for (const pkt of packets) {
      if (validOperatorResponse(pkt)) {
        if (!responsesByReq.has(pkt.requestId)) responsesByReq.set(pkt.requestId, pkt);
      } else if (validOperatorRequestCancel(pkt)) {
        if (!cancelsByReq.has(pkt.requestId)) cancelsByReq.set(pkt.requestId, pkt);
      } else if (validOperatorRequest(pkt)) {
        requests.push(pkt);
      }
    }

    let changed = false;
    const surfacedIds = new Set<string>();

    // First register batch responses/cancels that don't yet have a record, or settle existing pending ones.
    for (const resp of responsesByReq.values()) {
      if (this.records.has(resp.requestId)) {
        const res = this.receiveResponse(resp, now);
        if (res.changed) changed = true;
      } else {
        const res = this.receiveResponse(resp, now);
        if (res.changed) changed = true;
      }
    }
    for (const cancel of cancelsByReq.values()) {
      const res = this.receiveCancel(cancel, now);
      if (res.changed) changed = true;
    }

    // Now process requests: any request matched by a batch response/cancel is settled with `suppressed: true`.
    for (const req of requests) {
      const res = this.receiveRequest(req, now);
      if (res.changed) changed = true;
      if (res.surfaced) surfacedIds.add(req.requestId);
    }

    const surfaced = [...surfacedIds]
      .map(id => this.records.get(id))
      .filter((r): r is OperatorRequestRecord => !!r && r.status === 'pending');

    return { changed, surfaced };
  }
}

/** Pure helper that folds an array of packets into an `OperatorRequestSnapshot` at `now`. */
export function foldOperatorRequests(
  packets: readonly OperatorRequestAnyPacket[],
  now = Date.now(),
): OperatorRequestSnapshot {
  const store = new OperatorRequestStore({ now: () => now });
  store.applyBatch(packets, now);
  return store.snapshot(now);
}

/** Exports the operator's local private audit entries as newline-delimited JSON (JSONL). */
export function formatOperatorAuditJsonl(entries: readonly OperatorAuditEntry[]): string {
  return entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
}

// ---------------------------------------------------------------------------
// Lazy Peer Transport Handlers (keeps `peers.ts` / `main.js` lean)
// ---------------------------------------------------------------------------

export interface OperatorPeerContext {
  readonly roomId: string;
  readonly deviceId: string;
  readonly now: () => number;
  readonly status: () => RoomStatus | undefined;
  readonly verifiedRoster: () => SignedRoster | undefined;
  /**
   * The devices this device trusts (roster-trust.ts TrustedDevices): with an anchor, a peer's member, key, role and
   * operator are its entry's, the roster's or a certified one's, and never the room service's. Without it, the
   * verified roster's entries alone count once there is one.
   */
  readonly trust?: () => { readonly anchored: boolean; readonly entries: readonly RosterEntry[]; get(id: unknown): RosterEntry | undefined };
  readonly signFn: OperatorRequestSignFn;
  readonly resolvePublicKey: () => Promise<string | undefined>;
  readonly verifyFn: OperatorRequestVerifyFn;
  readonly sendPacket: (packet: OperatorRequestAnyPacket, targetIds: readonly string[], opts?: { wake?: readonly string[] }) => boolean;
  readonly persist: () => Promise<void>;
  readonly notify: () => void;
}

/**
 * The room's devices as this device trusts them, when the room service's records no longer count: the trusted set with
 * an anchor (a verified roster, or a host pin waiting for one), else the verified roster's entries; undefined in a room
 * without either, where the service's records are all there is.
 */
function trustedEntries(ctx: OperatorPeerContext): { entries: readonly RosterEntry[]; get(id: string): RosterEntry | undefined } | undefined {
  const trust = ctx.trust?.();
  if (trust?.anchored) return { entries: trust.entries, get: id => trust.get(id) };
  const roster = ctx.verifiedRoster();
  return roster ? { entries: roster.body.devices, get: id => roster.body.devices.find(d => d.id === id) } : undefined;
}

const fromEntry = (entry: RosterEntry) =>
  ({ id: entry.id, publicKey: entry.sign, memberId: entry.memberId, role: entry.role, ...(entry.operatorId ? { operatorId: entry.operatorId } : {}) });

function resolveSelfIdentity(ctx: OperatorPeerContext): { deviceId: string; memberId: string; role: 'human' | 'agent'; operatorId?: string } | undefined {
  const trusted = trustedEntries(ctx);
  if (trusted) {
    // With a roster, this device is the member its own entry names, never the one the service says it joined as.
    const self = trusted.get(ctx.deviceId);
    return self ? { deviceId: ctx.deviceId, memberId: self.memberId, role: self.role, ...(self.operatorId ? { operatorId: self.operatorId } : {}) } : undefined;
  }
  const status = ctx.status();
  const memberId = status?.memberId;
  if (!memberId) return undefined;
  const member = status?.members?.find(m => m.id === memberId);
  const role: 'human' | 'agent' = member?.role === 'agent' ? 'agent' : 'human';
  return { deviceId: ctx.deviceId, memberId, role, ...(member?.operatorId ? { operatorId: member.operatorId } : {}) };
}

/**
 * The member, key, role and operator of the device `deviceId` as this device knows it: with a roster, its trusted entry
 * only, over WebRTC as over the relay (a channel proves which device sent a packet, never which member it belongs to);
 * the room service's records only in a room with no roster, and then never for a packet that came over the relay.
 */
function resolvePeerIdentity(
  ctx: OperatorPeerContext,
  deviceId: string,
  fromRelay: boolean,
): { id: string; publicKey: string; memberId: string; role: 'human' | 'agent'; operatorId?: string } | undefined {
  const trusted = trustedEntries(ctx);
  if (trusted) {
    const entry = trusted.get(deviceId);
    return entry ? fromEntry(entry) : undefined;
  }
  if (fromRelay) return undefined;
  const status = ctx.status();
  const dev = status?.devices?.find(d => d.id === deviceId);
  if (!dev) return undefined;
  const member = status?.members?.find(m => m.id === dev.memberId);
  const role: 'human' | 'agent' = member?.role === 'agent' ? 'agent' : 'human';
  return { id: dev.id, publicKey: dev.publicKey, memberId: dev.memberId, role, ...(member?.operatorId ? { operatorId: member.operatorId } : {}) };
}

/** The operator's human devices (but this one): with a roster, those its entries list under the operator only. */
function operatorDeviceIds(ctx: OperatorPeerContext, operatorId: string): string[] {
  const trusted = trustedEntries(ctx);
  if (trusted) return trusted.entries.filter(e => e.id !== ctx.deviceId && e.memberId === operatorId && e.role === 'human').map(e => e.id);
  const ids = new Set<string>();
  const status = ctx.status();
  for (const dev of status?.devices ?? []) {
    if (dev.id === ctx.deviceId || dev.memberId !== operatorId) continue;
    const member = status?.members?.find(m => m.id === dev.memberId);
    if ((member?.role ?? 'human') === 'human') ids.add(dev.id);
  }
  return [...ids];
}

export async function executeSendOperatorRequest(
  ctx: OperatorPeerContext,
  store: OperatorRequestStore,
  draft: OperatorRequestDraft,
): Promise<OperatorRequestPacket> {
  const self = resolveSelfIdentity(ctx);
  if (!self) throw domainError('operator-request-not-joined', 'Join the room before sending an operator request.');
  if (self.role !== 'agent') throw domainError('operator-request-not-agent', 'Only an admitted agent device can send an operator request.');
  if (!self.operatorId) throw domainError('operator-request-no-operator', 'This agent has no operatorId in the room.');
  const now = ctx.now();
  if (store.pendingCountForAgent(ctx.roomId, self.memberId, now) >= OPERATOR_REQUEST_MAX_PENDING) {
    throw domainError('operator-request-limit', `At most ${OPERATOR_REQUEST_MAX_PENDING} pending operator requests are allowed per agent per room.`);
  }
  let body: OperatorRequestBody;
  try {
    body = buildOperatorRequestBody({
      roomId: ctx.roomId,
      agentMemberId: self.memberId,
      agentDeviceId: ctx.deviceId,
      operatorId: self.operatorId,
      draft,
      at: now,
    });
  } catch (err) {
    throw domainError('operator-request-invalid', err instanceof Error ? err.message : String(err));
  }
  const pub = await ctx.resolvePublicKey();
  const packet = await signOperatorRequest(body, ctx.signFn, pub);
  store.receiveRequest(packet, now);
  await ctx.persist();
  ctx.notify();
  ctx.sendPacket(packet, operatorDeviceIds(ctx, self.operatorId));
  return packet;
}

export async function executeRespondOperatorRequest(
  ctx: OperatorPeerContext,
  store: OperatorRequestStore,
  requestId: string,
  response: { optionId: string | null; note?: string },
): Promise<OperatorResponsePacket> {
  const self = resolveSelfIdentity(ctx);
  if (!self) throw domainError('operator-request-not-joined', 'Join the room before responding to an operator request.');
  if (self.role !== 'human') throw domainError('operator-request-not-human', 'Only the human operator can respond to an operator request.');
  const now = ctx.now();
  const record = store.get(requestId, now);
  if (!record) throw domainError('operator-request-not-found', 'Operator request not found.');
  if (record.request.operatorId !== self.memberId || record.request.roomId !== ctx.roomId) {
    throw domainError('operator-request-not-human', 'Only this agent’s operator can respond to its request.');
  }
  if (record.status === 'expired' || now >= record.request.expiresAt) {
    throw domainError('operator-request-expired', 'This operator request has expired.');
  }
  if (record.status !== 'pending') {
    throw domainError('operator-request-settled', `This operator request is already ${record.status}.`);
  }
  if (response.optionId !== null && !record.request.options.some(o => o.id === response.optionId)) {
    throw domainError('operator-request-invalid-option', 'Choose one of the request’s options.');
  }
  const pub = await ctx.resolvePublicKey();
  const packet = await signOperatorResponse({
    kind: 'operator-response',
    roomId: ctx.roomId,
    requestId: record.request.requestId,
    agentDeviceId: record.request.agentDeviceId,
    operatorId: self.memberId,
    responderDeviceId: ctx.deviceId,
    optionId: response.optionId,
    ...(response.note !== undefined ? { note: response.note } : {}),
    at: now,
  }, ctx.signFn, pub);
  if (!validOperatorResponse(packet, ctx.roomId)) {
    throw domainError('operator-request-invalid', 'Operator response exceeds allowed bounds.');
  }
  store.receiveResponse(packet, now);
  await ctx.persist();
  ctx.notify();
  const targets = Array.from(new Set([record.request.agentDeviceId, ...operatorDeviceIds(ctx, self.memberId)]));
  ctx.sendPacket(packet, targets, { wake: [record.request.agentDeviceId] });
  return packet;
}

export async function executeCancelOperatorRequest(
  ctx: OperatorPeerContext,
  store: OperatorRequestStore,
  requestId: string,
  reason: OperatorRequestCancelReason = 'aborted',
): Promise<OperatorRequestCancelPacket> {
  const self = resolveSelfIdentity(ctx);
  if (!self) throw domainError('operator-request-not-joined', 'Join the room before cancelling an operator request.');
  if (self.role !== 'agent') throw domainError('operator-request-not-agent', 'Only the requesting agent can cancel its operator request.');
  if (!self.operatorId) throw domainError('operator-request-no-operator', 'This agent has no operatorId in the room.');
  const now = ctx.now();
  const record = store.get(requestId, now);
  if (!record) throw domainError('operator-request-not-found', 'Operator request not found.');
  if (record.request.agentDeviceId !== ctx.deviceId || record.request.agentMemberId !== self.memberId) {
    throw domainError('operator-request-not-agent', 'Only the requesting agent device can cancel this request.');
  }
  if (record.status !== 'pending') {
    throw domainError('operator-request-settled', `This operator request is already ${record.status}.`);
  }
  const pub = await ctx.resolvePublicKey();
  const packet = await signOperatorRequestCancel({
    kind: 'operator-request-cancel',
    roomId: ctx.roomId,
    requestId,
    agentDeviceId: ctx.deviceId,
    reason,
    at: now,
  }, ctx.signFn, pub);
  store.receiveCancel(packet, now);
  await ctx.persist();
  ctx.notify();
  ctx.sendPacket(packet, operatorDeviceIds(ctx, self.operatorId));
  return packet;
}

export async function executeAcceptOperatorPacket(
  ctx: OperatorPeerContext,
  store: OperatorRequestStore,
  senderDeviceId: string,
  packet: unknown,
  fromRelay: boolean,
): Promise<boolean> {
  const self = resolveSelfIdentity(ctx);
  if (!self) return true;
  const now = ctx.now();
  const kind = isPlainRecord(packet) ? packet.kind : undefined;

  if (kind === 'operator-request') {
    if (!validOperatorRequest(packet, ctx.roomId) || self.role !== 'human') return true;
    const sender = resolvePeerIdentity(ctx, senderDeviceId, fromRelay);
    if (!sender || sender.role !== 'agent' || sender.operatorId !== self.memberId) return true;
    if (packet.agentMemberId !== sender.memberId || packet.agentDeviceId !== sender.id || packet.operatorId !== self.memberId) return true;
    if (!await verifyOperatorRequestSignature(packet, sender.publicKey, ctx.verifyFn)) return true;
    if (now >= packet.expiresAt) return true;
    if (store.receiveRequest(packet, now).changed) {
      await ctx.persist();
      ctx.notify();
    }
    return true;
  }

  if (kind === 'operator-response') {
    if (!validOperatorResponse(packet, ctx.roomId)) return true;
    const expectedOperatorId = self.role === 'agent' ? self.operatorId : self.memberId;
    if (!expectedOperatorId || packet.operatorId !== expectedOperatorId) return true;
    const transport = resolvePeerIdentity(ctx, senderDeviceId, fromRelay);
    if (!transport) return true;
    const responder = resolvePeerIdentity(ctx, packet.responderDeviceId, fromRelay);
    if (!responder || responder.role !== 'human' || responder.memberId !== expectedOperatorId) return true;
    const directFromResponder = senderDeviceId === packet.responderDeviceId;
    const forwardedByOwnAgent = self.role === 'human'
      && senderDeviceId === packet.agentDeviceId
      && transport.role === 'agent'
      && transport.operatorId === self.memberId;
    if (!directFromResponder && !forwardedByOwnAgent) return true;
    if (!await verifyOperatorResponseSignature(packet, responder.publicKey, ctx.verifyFn)) return true;
    const res = store.receiveResponse(packet, now, { enforceNotExpired: self.role === 'agent' });
    if (res.changed) {
      await ctx.persist();
      ctx.notify();
    }
    if (self.role === 'agent' && res.newlyAnswered) {
      const otherOperatorDevices = operatorDeviceIds(ctx, expectedOperatorId).filter(id => id !== packet.responderDeviceId);
      if (otherOperatorDevices.length > 0) ctx.sendPacket(packet, otherOperatorDevices);
    }
    return true;
  }

  if (kind === 'operator-request-cancel') {
    if (!validOperatorRequestCancel(packet, ctx.roomId) || self.role !== 'human') return true;
    const sender = resolvePeerIdentity(ctx, senderDeviceId, fromRelay);
    if (!sender || sender.role !== 'agent' || sender.operatorId !== self.memberId) return true;
    const existing = store.get(packet.requestId, now);
    if (existing) {
      if (packet.agentDeviceId !== existing.request.agentDeviceId) return true;
      if (sender.id !== existing.request.agentDeviceId && sender.memberId !== existing.request.agentMemberId) return true;
    } else if (sender.id !== packet.agentDeviceId) {
      return true;
    }
    if (!await verifyOperatorRequestCancelSignature(packet, sender.publicKey, ctx.verifyFn)) return true;
    if (store.receiveCancel(packet, now).changed) {
      await ctx.persist();
      ctx.notify();
    }
    return true;
  }

  return true;
}
