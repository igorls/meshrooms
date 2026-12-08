import { base64, browserProtocol, encode, PROTOCOL_HEADER, PROTOCOL_VERSION, type Command, type RoomStatus, type SignedCommand } from '../../src/browser/protocol';
import { DEVICE_CODE, deviceCodeRequest, linkCandidates, newDeviceCodeAsk, type DeviceCodeAsk } from '../../src/browser/device-code';
import type { BrowserLobby } from './lobby';

/** Test support: a device with its own signing key, talking to a lobby directly. */
export const testOrigin = 'http://127.0.0.1:4320';
export const currentProtocolHeader = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };

/** The current client's transport declares its wire version when it submits a signed command. */
export function executeTestCommand(lobby: BrowserLobby, signed: SignedCommand, address?: string) {
  return lobby.execute(signed, address, undefined, PROTOCOL_VERSION);
}

export async function client(lobby: BrowserLobby, clock = () => Date.now(), origin = testOrigin) {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const session = crypto.randomUUID();
  const sign = async (value: unknown) => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  const signed = async (action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) => {
    const command: Command = { protocol: browserProtocol, origin, action, roomId, payload, id: crypto.randomUUID(), at: clock() };
    return { command, publicKey, signature: await sign(command) };
  };
  // As a current client does (src/browser/device-code.ts): a companion asking for a device code makes the code with its
  // salt and time, sends what it derives, and shows the code with its own request; a typed code is linked by the lookups
  // it makes for the room's waiting code requests (an unknown code sends one that matches nothing, so it counts as a
  // miss). A code that isn't one goes as it is, as a lookup the service refuses. `signed` sends exactly what it is given.
  const codes = new Map<string, string>(), asks = new Map<string, DeviceCodeAsk>();
  const send = async (action: Command['action'], roomId: string, payload: Record<string, unknown> = {}) => {
    let sent = payload;
    if (action === 'request' && payload.kind === 'companion' && payload.pairing === undefined && payload.lookup === undefined) {
      const ask = newDeviceCodeAsk(clock());
      codes.set(roomId, ask.code); asks.set(roomId, ask);
      sent = { ...payload, ...await deviceCodeRequest(ask, roomId, publicKey) };
    } else if (action === 'request') {
      codes.delete(roomId); asks.delete(roomId);
    } else if (action === 'link' && payload.code !== undefined) {
      const { code, ...rest } = payload;
      let lookups: unknown[] = [code];
      if (typeof code === 'string' && DEVICE_CODE.test(code)) {
        const listed = await executeTestCommand(lobby, await signed('link', roomId, { codeRequests: true })) as { codeRequests?: unknown };
        const link = await linkCandidates(code, roomId, listed?.codeRequests, clock());
        lookups = link?.lookups ?? ['0'.repeat(64)];
      }
      sent = { ...rest, lookups };
    }
    const answer = await executeTestCommand(lobby, await signed(action, roomId, sent)) as Record<string, unknown>;
    if (action === 'status' && answer?.request) {
      const request = answer.request as RoomStatus['request'] & {};
      const code = request.kind === 'companion' && !request.linkedMemberId ? codes.get(roomId) : undefined;
      return { ...answer, request: { ...request, ...(code ? { code } : {}) } };
    }
    return answer;
  };
  return { sign, signed, send, status: async (roomId: string) => await send('status', roomId, { session }) as RoomStatus, session, publicKey, codeFor: (roomId: string) => codes.get(roomId), askFor: (roomId: string) => asks.get(roomId) };
}
export type TestClient = Awaited<ReturnType<typeof client>>;

export async function admitPerson(lobby: BrowserLobby, host: TestClient, room: string, name: string, clock = () => Date.now()) {
  const person = await client(lobby, clock);
  await person.send('request', room, { name, label: 'Laptop', kind: 'person' });
  await host.send('decide', room, { requestId: (await host.status(room)).requests!.find(r => r.name === name)!.id, admit: true });
  return person;
}
