/**
 * The hello that binds a WebRTC connection to the two devices on it.
 *
 * Offers and answers travel through the room service, and their `a=fingerprint` lines name the DTLS certificate each end
 * will present. Nothing else ties that certificate to a device, so whoever can rewrite a description could put its own
 * certificate in, end DTLS on both sides and read what the channel carries. Before anything else goes over a new
 * connection, each device therefore sends one hello on the primary channel, signed with its device key, naming the room,
 * both devices and their sessions, both ICE ufrags and the DTLS fingerprints as it sees them (its own description's and
 * the other's). The receiver checks the signature with the key it holds for that device and that the fingerprints and
 * ufrags are exactly its own descriptions' the other way round, then answers `peer-ready`. A connection counts as bound
 * once a device has checked the other's hello and has the other's `peer-ready`: until then nothing but these two packets
 * goes out or is taken in, on the primary channel or any other channel of the connection (they share its one DTLS
 * association). A wrong or missing hello, or anything else first, drops the connection.
 *
 * The hello also carries the roster the sender holds (`roster`: its version, body hash and head, roster-trust.ts RosterClaim),
 * under the same signature: a receiver whose own roster is older learns it is behind, and one holding another roster
 * under the same version learns of the fork, from a device its roster lists, whatever the room service sends.
 *
 * What it rests on: each WebRTC stack only completes DTLS with a certificate matching its remote description's
 * fingerprints, and reports those fingerprints in `remoteDescription`; and the key for a device is one the receiver
 * already accepts whose hash is that device's id: once the receiver holds a verified host-signed roster for the room,
 * only the roster's entry or a certificate a roster device signed against it (roster-trust.ts); before that, the room
 * service's device list. A party holding no such key cannot complete the hello, so it cannot sit in the middle of the
 * channel. Without a roster, one that can get its own key accepted for a device (by listing a device of its own) is not
 * stopped by this.
 *
 * The hello also carries the protocol level the sender's code runs (`cap`, relay-crypto.ts DEVICE_CAPABILITY_LEVEL),
 * signed with the rest, and a hello without one at the required level is refused: a device whose roster entry shows a
 * capability but that went back to an older release gets no channel with updated peers.
 */
import { deviceId as deriveDeviceId, verify } from './protocol';
import { sdpIceUfrag } from './pacer';
import { DEVICE_CAPABILITY_LEVEL, REQUIRED_DEVICE_CAPABILITY, type SignedRoster } from './relay-crypto';
import { isRosterClaim, NO_ROSTER_CLAIM, type RosterClaim } from './roster-trust';

/** Domain separation for the signed hello body. */
export const PEER_HELLO_DOMAIN = 'meshrooms-peer-hello-v1';
/** How long after the primary channel opens both hellos must have checked out. */
export const PEER_HELLO_TIMEOUT_MS = 10_000;
/** Packets of the connection's other channels held while the hellos are checked; more drops the connection. */
export const PEER_HELLO_HELD_MAX = 64;
/** A hello is a few hundred characters (plus up to MAX_CLAIM_TRANSFERS compact transfer statements when recent); anything far longer is not one. */
const MAX_HELLO_CHARS = 6_000;
/** How often a hello waiting for the connection's descriptions looks at them again, when nothing tells it sooner. */
const PEER_HELLO_DESCRIBED_POLL_MS = 20;

/** What one device sees of a connection: its own ids, the other device's, and the two descriptions in its stack. */
export type PeerHelloView = {
  room: string; self: string; selfSession: string; peer: string; peerSession: string;
  localSdp: string | undefined; remoteSdp: string | undefined;
  /** The roster this device holds, sent in its own hello. */
  roster?: RosterClaim;
};
/** Signed, field order fixed: `local` is the sender's own description, `remote` the receiver's. */
export type PeerHelloBody = {
  d: typeof PEER_HELLO_DOMAIN; room: string;
  from: string; fromSession: string; to: string; toSession: string;
  fp: { local: string[]; remote: string[] };
  ufrag: { local: string; remote: string };
  /** The protocol level the sender's code runs (relay-crypto.ts, DeviceCapability). */
  cap: number;
  /** The roster the sender holds (version 0 and no hash when it holds none). */
  roster: RosterClaim;
};
export type PeerHelloPacket = { kind: 'peer-hello'; body: PeerHelloBody; signature: string };
export const PEER_READY = { kind: 'peer-ready' } as const;
export type PeerHelloFailure =
  | 'no-fingerprint' | 'malformed' | 'wrong-device' | 'no-key' | 'key-not-device' | 'fingerprint-mismatch' | 'ufrag-mismatch'
  | 'bad-signature' | 'out-of-order' | 'too-many-held' | 'timeout' | 'send-failed' | 'no-capability';

/**
 * Every `a=fingerprint` line of an SDP, session and media level alike, as `<hash name in lower case> <HEX:PAIRS>`,
 * sorted with repeats removed. Both ends normalise the same way, so the sender's view of its own description and the
 * receiver's view of the same description compare equal; an extra or swapped fingerprint does not.
 */
export function sdpFingerprints(sdp: unknown): string[] {
  if (typeof sdp !== 'string') return [];
  const out = new Set<string>();
  for (const match of sdp.matchAll(/(?:^|\n)a=fingerprint:[ \t]*([^ \t\r\n]+)[ \t]+([^\r\n]*?)[ \t]*(?=\r?\n|$)/gi)) {
    const algorithm = match[1]!.toLowerCase(), value = match[2]!.replace(/[ \t]+/g, '').toUpperCase();
    if (value) out.add(`${algorithm} ${value}`);
  }
  return [...out].sort();
}

/** The hello `view`'s device sends, or undefined when a description lacks a fingerprint or an ICE ufrag. */
export function peerHelloBody(view: PeerHelloView): PeerHelloBody | undefined {
  const local = sdpFingerprints(view.localSdp), remote = sdpFingerprints(view.remoteSdp);
  const localUfrag = sdpIceUfrag(view.localSdp), remoteUfrag = sdpIceUfrag(view.remoteSdp);
  if (!local.length || !remote.length || !localUfrag || !remoteUfrag) return undefined;
  return {
    d: PEER_HELLO_DOMAIN, room: view.room,
    from: view.self, fromSession: view.selfSession, to: view.peer, toSession: view.peerSession,
    fp: { local, remote }, ufrag: { local: localUfrag, remote: remoteUfrag }, cap: DEVICE_CAPABILITY_LEVEL,
    roster: view.roster ?? NO_ROSTER_CLAIM,
  };
}

export async function signPeerHello(view: PeerHelloView, sign: (value: unknown) => Promise<string>): Promise<PeerHelloPacket | undefined> {
  const body = peerHelloBody(view);
  return body && { kind: 'peer-hello', body, signature: await sign(body) };
}

/**
 * The key a device's hello must verify with. With a verified host-signed roster (or a host pin waiting for one), only a
 * trusted device's (`trusted`: the roster's entries and certified devices, see roster-trust.ts), else the roster's own
 * entry: never the room service's device list, whose devices the roster does not list wait for the host to confirm
 * them. Without one, the service's device list.
 */
export function peerHelloKey(
  id: string,
  roster: SignedRoster | undefined,
  devices: readonly { id: string; publicKey?: string }[] | undefined,
  trusted?: { readonly anchored: boolean; get(id: unknown): { sign: string } | undefined },
): string | undefined {
  if (trusted?.anchored) return trusted.get(id)?.sign;
  if (roster) return roster.body.devices.find(d => d.id === id)?.sign;
  return devices?.find(d => d.id === id)?.publicKey;
}

const sameList = (a: unknown, b: readonly string[]) => Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Checks a hello received on the connection `view` describes. The receiver builds the body the peer must have signed
 * from its own descriptions, swapped, and verifies the signature over that, with `key`, which must hash to the peer's id.
 */
export async function verifyPeerHello(packet: unknown, view: PeerHelloView, key: string | undefined): Promise<{ ok: true; roster: RosterClaim } | { ok: false; reason: PeerHelloFailure }> {
  const mine = peerHelloBody(view);
  if (!mine) return { ok: false, reason: 'no-fingerprint' };
  const p = packet as Partial<PeerHelloPacket> | null;
  const body = p?.body as Partial<PeerHelloBody> | undefined;
  if (!p || p.kind !== 'peer-hello' || typeof p.signature !== 'string' || !body || typeof body !== 'object'
    || typeof body.fp !== 'object' || !body.fp || typeof body.ufrag !== 'object' || !body.ufrag || !isRosterClaim(body.roster)) return { ok: false, reason: 'malformed' };
  if (body.d !== PEER_HELLO_DOMAIN || body.room !== view.room || body.from !== view.peer || body.fromSession !== view.peerSession
    || body.to !== view.self || body.toSession !== view.selfSession) return { ok: false, reason: 'wrong-device' };
  if (typeof body.cap !== 'number' || !Number.isSafeInteger(body.cap) || body.cap < REQUIRED_DEVICE_CAPABILITY) return { ok: false, reason: 'no-capability' };
  if (!key) return { ok: false, reason: 'no-key' };
  let keyId: string;
  try { keyId = await deriveDeviceId(key); } catch { return { ok: false, reason: 'key-not-device' }; }
  if (keyId !== view.peer) return { ok: false, reason: 'key-not-device' };
  // The peer's own description is this device's remote one, and the other way round.
  const { fp: { local: myFp, remote: theirFp }, ufrag: { local: myUfrag, remote: theirUfrag } } = mine;
  const { local: sentOwnFp, remote: sentMyFp } = body.fp as Partial<PeerHelloBody['fp']>;
  const { local: sentOwnUfrag, remote: sentMyUfrag } = body.ufrag as Partial<PeerHelloBody['ufrag']>;
  if (!sameList(sentOwnFp, theirFp) || !sameList(sentMyFp, myFp)) return { ok: false, reason: 'fingerprint-mismatch' };
  if (sentOwnUfrag !== theirUfrag || sentMyUfrag !== myUfrag) return { ok: false, reason: 'ufrag-mismatch' };
  const expected: PeerHelloBody = {
    d: PEER_HELLO_DOMAIN, room: view.room,
    from: view.peer, fromSession: view.peerSession, to: view.self, toSession: view.selfSession,
    fp: { local: theirFp, remote: myFp }, ufrag: { local: theirUfrag, remote: myUfrag }, cap: body.cap,
    roster: {
      v: body.roster.v, h: body.roster.h, s: body.roster.s,
      ...(body.roster.t ? { t: body.roster.t.map(tr => ({ v: tr.v, h: tr.h, k: tr.k, s: tr.s })) } : {}),
    },
  };
  return await verify(key, expected, p.signature) ? { ok: true, roster: expected.roster } : { ok: false, reason: 'bad-signature' };
}

export type PeerHelloOptions = {
  /**
   * The connection as this device sees it, read when the hello is signed and when the peer's is checked: each waits
   * until both descriptions are there (see `PeerHello`'s `fullView`).
   */
  view: () => PeerHelloView;
  /** The key this device accepts for the peer (see peerHelloKey). */
  key: () => string | undefined;
  /** The roster this device holds, for its own hello: read once both descriptions are there, right before signing. */
  roster?: () => Promise<RosterClaim> | RosterClaim;
  /** The roster the peer's hello says it holds, once its hello checked out (before the connection binds). */
  claimed?: (roster: RosterClaim) => void;
  sign: (value: unknown) => Promise<string>;
  /** Both hellos checked out: the connection's channels may now carry everything else. */
  bound: () => void;
  /** The connection must be dropped. Called at most once, and never after `bound`. */
  failed: (reason: PeerHelloFailure) => void;
  timeoutMs?: number;
};

/** One connection's handshake: created with the connection, started when its primary channel opens. */
export class PeerHello {
  private state: 'waiting' | 'started' | 'bound' | 'over' = 'waiting';
  private send?: (text: string) => void;
  private ours?: Promise<boolean>;
  private theirs = false;
  private checked = false;
  private ready = false;
  private timer?: ReturnType<typeof setTimeout>;
  private held: (() => void)[] = [];
  /** A description is still missing: what the deadline reports if it never comes. */
  private undescribed = false;
  private look?: { again: Promise<void>; now: () => void };

  constructor(private readonly options: PeerHelloOptions) {}

  get bound() { return this.state === 'bound'; }

  /** The primary channel is open: sends this device's hello on it, and gives the peer's until the timeout. */
  start(send: (text: string) => void) {
    if (this.state !== 'waiting') return;
    this.state = 'started';
    this.send = send;
    this.timer = setTimeout(() => this.fail(this.undescribed ? 'no-fingerprint' : 'timeout'), this.options.timeoutMs ?? PEER_HELLO_TIMEOUT_MS);
    // The roster claim is read once both descriptions are there, right before signing: a roster adopted while the hello
    // waited is the one it names, never the one held when the channel opened.
    this.ours = (async () => {
      const view = await this.fullView();
      if (!view) return undefined;
      const claim = this.options.roster?.() ?? NO_ROSTER_CLAIM;
      return signPeerHello({ ...view, roster: claim instanceof Promise ? await claim : claim }, this.options.sign);
    })().then(packet => {
      if (!packet) { this.fail('no-fingerprint'); return false; }
      if (this.state !== 'started') return false;
      send(JSON.stringify(packet));
      return true;
    }).catch(() => { this.fail('send-failed'); return false; });
  }

  /**
   * The stack applied a description (its `setRemoteDescription` settled, say): a hello waiting for one looks again now.
   * Calling it is never needed for the hello to go on, only for it to go on at once.
   */
  described() { this.look?.now(); }

  /** A packet from the primary channel before the connection is bound: the peer's hello, then its `peer-ready`. */
  receive(raw: unknown) {
    if (this.state !== 'started') { if (this.state === 'waiting') this.fail('out-of-order'); return; }
    let packet: { kind?: unknown } | undefined;
    try { packet = typeof raw === 'string' && raw.length <= MAX_HELLO_CHARS ? JSON.parse(raw) : undefined; } catch { /* Not a hello. */ }
    if (packet?.kind === 'peer-hello' && !this.theirs) {
      this.theirs = true;
      void this.check(packet);
    } else if (packet?.kind === 'peer-ready' && this.theirs && !this.ready) {
      this.ready = true;
      this.settle();
    } else {
      this.fail('out-of-order');
    }
  }

  /** A packet from another channel of the connection: run now if bound, kept until then, dropped if the hello failed. */
  hold(run: () => void) {
    if (this.state === 'bound') { run(); return; }
    if (this.state === 'over') return;
    if (this.held.length >= PEER_HELLO_HELD_MAX) { this.fail('too-many-held'); return; }
    this.held.push(run);
  }

  /** The connection is gone: nothing more happens, and nothing is reported. */
  close() {
    if (this.state === 'bound' || this.state === 'over') return;
    this.state = 'over';
    this.stop();
  }

  private async check(packet: unknown) {
    let result: Awaited<ReturnType<typeof verifyPeerHello>>;
    try {
      const view = await this.fullView();
      if (!view) return;
      result = await verifyPeerHello(packet, view, this.options.key());
    } catch { result = { ok: false, reason: 'bad-signature' }; }
    if (this.state !== 'started') return;
    if (!result.ok) { this.fail(result.reason); return; }
    try { this.options.claimed?.(result.roster); } catch { /* A listener must never break the handshake. */ }
    // `peer-ready` follows this device's own hello on the channel, never precedes it.
    if (!await this.ours || this.state !== 'started') return;
    this.checked = true;
    try { this.send!(JSON.stringify(PEER_READY)); } catch { this.fail('send-failed'); return; }
    this.settle();
  }

  /**
   * This device's view of the connection once both descriptions carry a fingerprint and an ICE ufrag, or undefined when
   * the handshake ended first. The primary channel can open before the stack shows the description that completed the
   * connection: a browser that made the offer has applied the answer and brought the channel up while its
   * `remoteDescription` is still unset and its signaling state still `have-local-offer`, until `setRemoteDescription`
   * settles (seen under load). A hello is signed and checked only against both descriptions, so until then it waits:
   * nothing is sent, the peer's hello stays unchecked, and the connection carries nothing. The deadline that began when
   * the channel opened still runs, and drops the connection if the descriptions never come.
   */
  private async fullView(): Promise<PeerHelloView | undefined> {
    for (;;) {
      if (this.state !== 'started') return undefined;
      const view = this.options.view();
      if (peerHelloBody(view)) { this.undescribed = false; return view; }
      this.undescribed = true;
      await (this.look ??= this.nextLook()).again;
    }
  }

  /** The next look at the descriptions: when `described` says so, else after a short wait, and at once when it ends. */
  private nextLook() {
    let now!: () => void;
    const again = new Promise<void>(resolve => {
      const timer = setTimeout(() => now(), PEER_HELLO_DESCRIBED_POLL_MS);
      now = () => { clearTimeout(timer); this.look = undefined; resolve(); };
    });
    return { again, now };
  }

  private settle() {
    if (this.state !== 'started' || !this.checked || !this.ready) return;
    this.state = 'bound';
    const held = this.held;
    this.stop();
    this.options.bound();
    for (const run of held) run();
  }

  private fail(reason: PeerHelloFailure) {
    if (this.state === 'bound' || this.state === 'over') return;
    this.state = 'over';
    this.stop();
    this.options.failed(reason);
  }

  private stop() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.held = [];
    this.look?.now();
  }
}
