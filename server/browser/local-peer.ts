/**
 * Connections between two runners in one process, in memory.
 *
 * The machine daemon hosts every room's runner in its own process (runner-host.ts), so the agents of one machine that
 * share a room are runners in the same process. Between them a WebRTC connection (werift: ICE, DTLS and SCTP, all in
 * JavaScript) only carries packets from one object to another, at the cost of encrypting every packet, the consent
 * checks and timers of each connection, and listing the network interfaces for every one. A LocalPeerConnection stands
 * in for werift's RTCPeerConnection there: the same calls, states and events the bridge uses, with channels that hand
 * each message to the other end's channel.
 *
 * What stays the same: offers and answers still travel through the room service, and the connection's hello
 * (src/browser/peer-hello.ts) still has to check out before anything else goes over it. A local description carries an
 * ICE ufrag and an `a=fingerprint` line like any other; the fingerprint is the connection's random endpoint key here,
 * not a certificate's hash, and the hello binds both ends' keys and ufrags under each device's signature, as it binds
 * DTLS fingerprints. Two ends link only when each one's remote description names the other's key, so a description
 * rewritten on the way never links two connections it was not made for: the end it names would not name this one back,
 * and this end is marked failed. Endpoints exist only in this process: nothing outside it can reach one.
 *
 * When it is used (localPeerConnectionFor): the offering runner offers one only to a device whose runner registered
 * itself here (registerLocalRunner) under the session the room service lists for it; the answering runner takes one
 * only for an offer that is a local description of an endpoint in this process. Every other connection is werift's.
 */
import { randomBytes } from 'node:crypto';

/** Marks a description as a local endpoint's (session level, before the media section). */
export const LOCAL_SDP_MARK = 'a=x-meshrooms-local';

type Listener<T extends unknown[]> = (...args: T) => void;
/** The subset of werift's Event the bridge uses: subscribe, and unSubscribe on what it returns. */
export class LocalEvent<T extends unknown[]> {
  private listeners: Listener<T>[] = [];
  subscribe(listener: Listener<T>) {
    this.listeners.push(listener);
    return { unSubscribe: () => { this.listeners = this.listeners.filter(l => l !== listener); } };
  }
  /** Calls each listener; one that throws is reported and does not keep the others from hearing it. */
  execute(...args: T) {
    for (const listener of [...this.listeners]) {
      try { listener(...args); } catch (error) { console.error(`local connection: a listener failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`); }
    }
  }
}

type ChannelState = 'connecting' | 'open' | 'closing' | 'closed';
type Payload = string | Buffer;

/**
 * One end of a channel. `send` hands a copy to the other end, which delivers it on a later turn of the event loop, in
 * order; `bufferedAmount` counts what was sent and not yet delivered, and `bufferedAmountLow` fires when delivery takes
 * it to the threshold or under, so the bridge's pacing (SendQueue) works as it does over SCTP.
 */
export class LocalDataChannel {
  readyState: ChannelState = 'connecting';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readonly onMessage = new LocalEvent<[Payload]>();
  readonly stateChanged = new LocalEvent<[ChannelState]>();
  readonly bufferedAmountLow = new LocalEvent<[]>();
  /** The other end, once the connection linked. */
  other?: LocalDataChannel;
  private inbox: { data: Payload; size: number }[] = [];
  private draining = false;
  constructor(readonly label: string, readonly id: number) {}

  send(data: string | Uint8Array | ArrayBuffer | ArrayBufferView) {
    const other = this.other;
    if (this.readyState !== 'open' || !other) throw new Error(`channel ${this.label} is ${this.readyState}`);
    const payload: Payload = typeof data === 'string' ? data
      : data instanceof ArrayBuffer ? Buffer.from(new Uint8Array(data))
        : Buffer.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    const size = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.length;
    this.bufferedAmount += size;
    other.receive(payload, size);
  }

  close() {
    if (this.readyState === 'closed') return;
    const other = this.other;
    this.closed();
    other?.closed();
  }

  /** Both ends are open: the connection linked. */
  opened() {
    if (this.readyState !== 'connecting') return;
    this.setState('open');
  }

  closed() {
    if (this.readyState === 'closed') return;
    this.inbox = [];
    this.bufferedAmount = 0;
    this.setState('closed');
  }

  private setState(state: ChannelState) {
    this.readyState = state;
    this.stateChanged.execute(state);
  }

  private receive(data: Payload, size: number) {
    this.inbox.push({ data, size });
    if (this.draining) return;
    this.draining = true;
    setImmediate(() => this.drain());
  }

  private drain() {
    this.draining = false;
    const batch = this.inbox;
    this.inbox = [];
    for (const { data, size } of batch) {
      if (this.readyState !== 'open') return;
      this.onMessage.execute(data);
      this.other?.delivered(size);
    }
  }

  /** The other end delivered `size` bytes this end sent. */
  private delivered(size: number) {
    if (this.readyState !== 'open') return;
    const before = this.bufferedAmount;
    this.bufferedAmount = Math.max(0, before - size);
    if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) this.bufferedAmountLow.execute();
  }
}

type Description = { type: 'offer' | 'answer'; sdp: string };
type ConnectionState = 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed';
type IceState = 'new' | 'checking' | 'connected' | 'completed' | 'disconnected' | 'failed' | 'closed';
type SignalingState = 'stable' | 'have-local-offer' | 'have-remote-offer' | 'closed';

/** Every endpoint of this process, by its key (the fingerprint its descriptions carry). */
const endpoints = new Map<string, LocalPeerConnection>();

/** A key as an `a=fingerprint` value: 32 random bytes as upper-case hex pairs. */
function newKey() {
  return [...randomBytes(32)].map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(':');
}
const token = (bytes: number) => randomBytes(bytes).toString('base64url');

/** Whether a description is a local endpoint's. */
export function isLocalDescription(sdp: string | undefined): boolean {
  return typeof sdp === 'string' && new RegExp(`(?:^|\\r?\\n)${LOCAL_SDP_MARK}(?:\\r?\\n|$)`).test(sdp);
}
/** The endpoint key a local description names (its sha-256 fingerprint line), or undefined. */
export function localKeyOf(sdp: string | undefined): string | undefined {
  if (!isLocalDescription(sdp)) return undefined;
  return /(?:^|\r?\n)a=fingerprint:sha-256 ([0-9A-F:]{95})(?:\r?\n|$)/.exec(sdp!)?.[1];
}

/**
 * The connection werift's RTCPeerConnection would be, for two runners in this process: what the bridge calls on it
 * (createOffer, createAnswer, setLocalDescription, setRemoteDescription, createDataChannel, setConfiguration, close)
 * and what it reads and hears (the states and their change events, onDataChannel, onIceCandidate). Nothing is gathered:
 * setLocalDescription completes at once, with no candidates.
 */
export class LocalPeerConnection {
  connectionState: ConnectionState = 'new';
  iceConnectionState: IceState = 'new';
  iceGatheringState: 'new' | 'gathering' | 'complete' = 'new';
  signalingState: SignalingState = 'stable';
  localDescription?: Description;
  remoteDescription?: Description;
  readonly onDataChannel = new LocalEvent<[LocalDataChannel]>();
  readonly connectionStateChange = new LocalEvent<[ConnectionState]>();
  readonly iceConnectionStateChange = new LocalEvent<[IceState]>();
  readonly onIceCandidate = new LocalEvent<[unknown]>();
  /** This end's key: its descriptions' fingerprint, and how the other end finds it. */
  readonly key = newKey();
  private readonly ufrag = token(6);
  private readonly pwd = token(18);
  private other?: LocalPeerConnection;
  private channels: LocalDataChannel[] = [];
  private nextChannelId = 0;

  constructor() { endpoints.set(this.key, this); }

  /** Whether this end linked to the other: both are in this process and named each other. */
  get linked() { return !!this.other; }

  setConfiguration(_config: unknown) { /* No ICE servers to change. */ }

  async createOffer(): Promise<Description> {
    this.usable();
    return { type: 'offer', sdp: this.describe('actpass') };
  }

  async createAnswer(): Promise<Description> {
    this.usable();
    if (this.signalingState !== 'have-remote-offer') throw new Error('no offer to answer');
    return { type: 'answer', sdp: this.describe('active') };
  }

  async setLocalDescription(description: Description) {
    this.usable();
    if (localKeyOf(description.sdp) !== this.key) throw new Error('not this connection\'s description');
    if (description.type === 'offer' ? this.signalingState !== 'stable' : this.signalingState !== 'have-remote-offer') throw new Error(`cannot set a local ${description.type} in ${this.signalingState}`);
    this.localDescription = description;
    this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
    this.iceGatheringState = 'complete';
    this.link();
  }

  async setRemoteDescription(description: Description) {
    this.usable();
    if (!localKeyOf(description.sdp)) throw new Error('not a local description');
    if (description.type === 'offer' ? this.signalingState !== 'stable' : this.signalingState !== 'have-local-offer') throw new Error(`cannot set a remote ${description.type} in ${this.signalingState}`);
    this.remoteDescription = description;
    this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable';
    this.setStates('connecting', 'checking');
    this.link();
  }

  createDataChannel(label: string, _options?: unknown) {
    this.usable();
    const channel = new LocalDataChannel(label, this.nextChannelId++);
    this.channels.push(channel);
    if (this.other) this.pair(channel, this.other);
    return channel;
  }

  close() {
    if (this.connectionState === 'closed') return;
    const other = this.other;
    this.end('closed');
    if (other) other.end('closed');
  }

  /** Both ends set both descriptions and name each other: they link, and their channels open. */
  private link() {
    if (this.other || !this.localDescription || !this.remoteDescription) return;
    const other = endpoints.get(localKeyOf(this.remoteDescription.sdp)!);
    // The other end is gone, is this connection itself, or has already closed.
    if (!other || other === this || other.connectionState === 'closed') { this.end('failed'); return; }
    if (!other.localDescription || !other.remoteDescription) return;
    // A description rewritten on the way: the end it names was made for another connection.
    if (localKeyOf(other.remoteDescription.sdp) !== this.key || other.other) { this.end('failed'); return; }
    this.other = other; other.other = this;
    for (const channel of this.channels) this.pair(channel, other);
    for (const channel of other.channels) if (!channel.other) other.pair(channel, this);
    this.setStates('connected', 'connected');
    other.setStates('connected', 'connected');
  }

  /** A channel this end made gets its other end at the other connection, announced there, and both open. */
  private pair(channel: LocalDataChannel, other: LocalPeerConnection) {
    if (channel.other) return;
    const twin = new LocalDataChannel(channel.label, channel.id);
    channel.other = twin; twin.other = channel;
    other.channels.push(twin);
    // As werift does: the answering side hears of the channel, then both ends open (after this call returns).
    setImmediate(() => {
      if (this.connectionState === 'closed' || other.connectionState === 'closed') return;
      other.onDataChannel.execute(twin);
      twin.opened();
      channel.opened();
    });
  }

  private end(state: 'closed' | 'failed') {
    endpoints.delete(this.key);
    this.other = undefined;
    for (const channel of this.channels) channel.closed();
    this.channels = [];
    if (state === 'closed') this.signalingState = 'closed';
    this.setStates(state, state);
  }

  private setStates(connection: ConnectionState, ice: IceState) {
    if (this.connectionState === 'closed') return;
    if (ice !== this.iceConnectionState) { this.iceConnectionState = ice; this.iceConnectionStateChange.execute(ice); }
    if (connection !== this.connectionState) { this.connectionState = connection; this.connectionStateChange.execute(connection); }
  }

  private usable() {
    if (this.connectionState === 'closed') throw new Error('the connection is closed');
  }

  private describe(setup: 'actpass' | 'active') {
    return ['v=0', `o=- ${Date.now()} 2 IN IP4 127.0.0.1`, 's=-', 't=0 0', 'a=group:BUNDLE 0', LOCAL_SDP_MARK,
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', `a=ice-ufrag:${this.ufrag}`, `a=ice-pwd:${this.pwd}`,
      `a=fingerprint:sha-256 ${this.key}`, `a=setup:${setup}`, 'a=mid:0', 'a=sctp-port:5000', ''].join('\r\n');
  }
}

/** Runners of this process by room and device: the session each runs under, while it runs. */
const runners = new Map<string, { session: string; running: () => boolean }>();

/**
 * Says this process runs the room's runner for `device` under `session`, while `running` says so. Returns the call that
 * takes it back (a runner that ends without it is also no longer counted, once `running` turns false).
 */
export function registerLocalRunner(room: string, device: string, session: string, running: () => boolean = () => true) {
  const key = `${room}:${device}`, entry = { session, running };
  runners.set(key, entry);
  return () => { if (runners.get(key) === entry) runners.delete(key); };
}

/** Whether this process runs the room's runner for `device` under `session` now. */
export function isLocalRunner(room: string, device: string, session: string | undefined): boolean {
  const entry = runners.get(`${room}:${device}`);
  return !!entry && !!session && entry.session === session && entry.running();
}

/**
 * The connection to use with another device, when it can be local: as the offering side (no `remoteSdp`), when that
 * device's runner runs in this process under the session the room service lists; as the answering side, when the offer
 * is a local description. Undefined means werift's. A local offer whose endpoint is gone still gets a local connection,
 * which fails at once, rather than werift being handed a description it can't use.
 */
export function localPeerConnectionFor(input: { room: string; device: string; session: string | undefined; remoteSdp?: string }): LocalPeerConnection | undefined {
  if (input.remoteSdp !== undefined) return isLocalDescription(input.remoteSdp) ? new LocalPeerConnection() : undefined;
  return isLocalRunner(input.room, input.device, input.session) ? new LocalPeerConnection() : undefined;
}

/** How many local endpoints this process holds (diagnostics and tests). */
export function localEndpointCount() { return endpoints.size; }
