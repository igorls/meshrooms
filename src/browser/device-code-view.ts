/**
 * A browser's device codes (device-code.ts): the code it made for its own companion request, kept on this device alone
 * (IndexedDB `device-code:<device>:<room>`) and read anew each time, so every tab sees the same one, and what a link
 * or request does with codes before and after it goes (prepareCodes, settleCodes). Loaded by BrowserSource only when a
 * request, a link or its own waiting request needs it, out of the first page load.
 */
import { read, update, write } from './storage';
import {
  codeLinkFor, deviceCodeLive, deviceCodeRequest, isDeviceCodeAsk, newDeviceCodeAsk, refuseDerivedCodeFields,
  type CodeLink, type DeviceCodeAsk,
} from './device-code';
import type { RoomStatus } from './protocol';

const keyOf = (deviceId: string, roomId: string) => `device-code:${deviceId}:${roomId}`;

export async function keepDeviceCode(deviceId: string, roomId: string, ask: DeviceCodeAsk) {
  await write(keyOf(deviceId, roomId), ask).catch(() => {});
}
export async function keptDeviceCode(deviceId: string, roomId: string): Promise<DeviceCodeAsk | undefined> {
  return read<DeviceCodeAsk>(keyOf(deviceId, roomId), isDeviceCodeAsk).catch(() => undefined);
}
/** Forgets the kept code: a request under a pairing secret, the device's admission, or the room forgotten here. */
export async function forgetDeviceCode(deviceId: string, roomId: string) {
  await update([], [keyOf(deviceId, roomId)]).catch(() => {});
}
/**
 * This device's own request as it is shown: the device code with its own pending companion request is the one it made,
 * and one the service puts there is dropped. A code is kept only for a request that asked for one (a request under a
 * pairing secret forgets it) and shown for ten minutes by this device's clock: after that the request is expired here,
 * whatever the service says, and the person asks again for a new code. Admitted, the code is forgotten.
 */
export async function ownRequestView(deviceId: string, roomId: string, next: RoomStatus, now = Date.now()): Promise<RoomStatus> {
  if (next.memberId) { await forgetDeviceCode(deviceId, roomId); return next; }
  if (!next.request) return next;
  const { code: _fromService, ...request } = next.request;
  const kept = request.kind === 'companion' && request.state === 'pending' && !request.linkedMemberId
    ? await keptDeviceCode(deviceId, roomId) : undefined;
  return { ...next, request: kept && !deviceCodeLive(kept, now) ? { ...request, state: 'expired' } : kept ? { ...request, code: kept.code } : request };
}

/** What a link or request carries for device codes (prepareCodes), for settleCodes once the service answered. */
export type PreparedCodes = { deviceCode?: DeviceCodeAsk; codeLink?: CodeLink };

/**
 * Before a link or request goes (BrowserSource.command), on `sent`, the payload without what stays on this device: what a
 * device code derives is made here and nowhere else (refuseDerivedCodeFields). A companion asking for a code its person
 * types on another device makes the code here and sends only what it derives; a typed code never leaves this device,
 * and the link goes by the lookups it derives for the room's waiting code requests (`listed`).
 */
export async function prepareCodes(action: string, sent: Record<string, unknown>, roomId: string, publicKey: string,
  listed: () => Promise<unknown>): Promise<PreparedCodes> {
  refuseDerivedCodeFields(sent);
  const prepared: PreparedCodes = {};
  if (action === 'request' && sent.kind === 'companion' && sent.pairing === undefined) {
    prepared.deviceCode = newDeviceCodeAsk();
    Object.assign(sent, await deviceCodeRequest(prepared.deviceCode, roomId, publicKey));
  }
  if (action === 'link' && sent.code !== undefined) {
    const typed = sent.code;
    delete sent.code;
    prepared.codeLink = await codeLinkFor(typed, roomId, listed);
    sent.lookups = prepared.codeLink.lookups;
  }
  return prepared;
}

/**
 * Once the service answered a link or request: the code a companion request made is kept, and one under a pairing
 * secret forgets the code kept before. What a typed code linked is checked with the link's other proofs (link-check.ts).
 */
export async function settleCodes(action: string, payload: Record<string, unknown>, roomId: string, deviceId: string, prepared: PreparedCodes) {
  if (prepared.deviceCode) await keepDeviceCode(deviceId, roomId, prepared.deviceCode);
  if (action === 'request' && payload.kind === 'companion' && payload.pairing !== undefined) await forgetDeviceCode(deviceId, roomId);
}
