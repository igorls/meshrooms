import { describe, expect, test } from 'bun:test';
import { installFakeIndexedDB } from './test-indexeddb';
import { deviceId } from './protocol';
import { joinProof, newJoinKey } from './join-proof';
import { BrowserSource } from './source';

installFakeIndexedDB();

async function makeKeypair() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const publicKey = btoa(String.fromCharCode(...raw));
  const id = await deviceId(publicKey);
  return { id, publicKey };
}

describe('BrowserSource multi-room phone pairing via background rooms', () => {
  test('vouches and refreshes a background room when linking a phone into a non-foreground room', async () => {
    const roomId = '11111111-1111-4111-8111-111111111111';
    const bindKey = newJoinKey();
    const phone = await makeKeypair();
    const phoneProof = await joinProof(bindKey, roomId, phone.publicKey);

    const vouches: unknown[] = [];
    const refreshed: string[] = [];

    const source = new BrowserSource();
    // Stub API + background room handle to isolate BrowserSource.command()'s background-room routing.
    (source as unknown as { api: { command: () => Promise<unknown> } }).api = {
      command: async () => ({
        admitted: true,
        linked: { id: phone.id, publicKey: phone.publicKey, joinProof: phoneProof },
      }),
    };
    (source as unknown as {
      background: {
        peersFor: (id: string) => unknown;
        refreshRoom: (id: string) => void;
      };
    }).background = {
      peersFor: (id: string) =>
        id === roomId
          ? {
              ownMember: () => 'm-eosusa',
              refusesAdmission: () => false,
              vouch: async (admission: unknown) => {
                vouches.push(admission);
              },
            }
          : undefined,
      refreshRoom: (id: string) => {
        refreshed.push(id);
      },
    };

    const answer = await source.command('link', roomId, {
      pairing: 'secret-token',
      phone: true,
      bindKey,
      expectKey: phone.publicKey,
    });

    expect(answer).toMatchObject({ admitted: true });
    expect(vouches).toEqual([
      {
        device: { id: phone.id, publicKey: phone.publicKey },
        decided: true,
        bound: true,
      },
    ]);
    expect(refreshed).toContain(roomId);
  });

  test('publishes signed enc key and capability when profile is called with publishEncKey', async () => {
    const roomId = '22222222-2222-4222-8222-222222222222';
    const calls: Array<{ action: string; roomId: string; payload: Record<string, unknown> }> = [];
    const source = new BrowserSource();
    (source as unknown as {
      api: { command: (action: string, roomId: string, payload: Record<string, unknown>) => Promise<unknown> };
    }).api = {
      command: async (action, id, payload) => {
        calls.push({ action, roomId: id, payload });
        return {};
      },
    };

    await source.command('profile', roomId, { publishEncKey: true });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.action).toBe('profile');
    expect(calls[0]!.roomId).toBe(roomId);
    expect(typeof calls[0]!.payload.enc).toBe('string');
    expect(typeof calls[0]!.payload.encVersion).toBe('number');
    expect(typeof calls[0]!.payload.encSig).toBe('string');
    expect(calls[0]!.payload.cap).toBeDefined();
  });
});
