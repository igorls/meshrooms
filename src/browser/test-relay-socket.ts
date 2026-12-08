// A relay for tests, speaking the relay client's own WSS protocol (relay-client.ts), so what a device's real RelayClient
// dispatches can be read from the sender's side: every frame that leaves, with the devices it is encrypted for.
import type { RelayEnvelope } from './relay-crypto';

export type TestRelay = ReturnType<typeof testRelay>;

/**
 * `held`: the socket reports a full send buffer, so frames wait in the client (the transport blocked). `accepting`: the
 * relay answers each frame `accepted`; when false a frame stays in flight, to go again after `drop()` (a retry).
 */
export function testRelay() {
  const relay = {
    held: false,
    accepting: true,
    sockets: [] as TestSocket[],
    /** Every frame dispatched, in order. */
    frames: [] as RelayEnvelope[],
    /** Closes the current socket as a network drop does: the client connects again and resends what was in flight. */
    drop() { relay.sockets.at(-1)?.lost(); },
    /** Frames dispatched since `from`, with the devices each is addressed to. */
    since(from: number) { return relay.frames.slice(from).map(env => ({ id: env.id, to: Object.keys(env.to).sort() })); },
    WebSocket: undefined as unknown as new (url: string) => WebSocket,
  };
  class TestSocket {
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((event?: { code?: number; reason?: string }) => void) | null = null;
    constructor(public url: string) {
      relay.sockets.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
        this.onmessage?.({ data: JSON.stringify({ t: 'challenge', nonce: 'n' }) });
      });
    }
    get bufferedAmount() { return relay.held ? 1 << 30 : 0; }
    send(data: string) {
      if (this.readyState !== 1) throw new Error('socket closed');
      const msg = JSON.parse(data) as { t?: string; envelope?: RelayEnvelope };
      if (msg.t === 'auth') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: 'ready' }) }));
      if (msg.t === 'frame' && msg.envelope) {
        relay.frames.push(msg.envelope);
        const id = msg.envelope.id;
        if (relay.accepting) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: 'accepted', id }) }));
      }
    }
    close() { this.readyState = 3; }
    lost() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code: 1006 }); }
  }
  relay.WebSocket = TestSocket as unknown as new (url: string) => WebSocket;
  return relay;
}
