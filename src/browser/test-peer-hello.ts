/**
 * Test helper: plays the far device of a fake WebRTC connection through its hello (peer-hello.ts), so tests about what
 * a connection carries can run over fake stacks the way real ones do. Not used by the app.
 */
import { PEER_READY, signPeerHello, type PeerHelloPacket } from './peer-hello';

/** A 32-byte SHA-256 fingerprint made of one repeated byte, as `a=fingerprint` writes it. */
export const fakeFingerprint = (byte: string) => Array.from({ length: 32 }, () => byte).join(':');
/** A data-channel-only description with an ICE ufrag and a DTLS fingerprint. */
export const fakeSdp = (ufrag: string, byte: string) =>
  `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=ice-ufrag:${ufrag}\r\na=fingerprint:sha-256 ${fakeFingerprint(byte)}\r\na=mid:0\r\n`;

/**
 * Answers the hello this end sent (`helloText`, read off its primary channel) as the far device: its own signed hello,
 * then `peer-ready`, both handed to `send` (this end's primary channel receiving them).
 */
export async function answerPeerHello(options: {
  helloText: string; room: string; self: { id: string; sign: (value: unknown) => Promise<string> }; selfSession: string;
  /** The far device's own description, and its view of this end's. */
  localSdp: string; remoteSdp: string;
  send: (text: string) => void;
}) {
  const theirs = JSON.parse(options.helloText) as PeerHelloPacket;
  const hello = await signPeerHello({
    room: options.room, self: options.self.id, selfSession: options.selfSession, peer: theirs.body.from, peerSession: theirs.body.fromSession,
    localSdp: options.localSdp, remoteSdp: options.remoteSdp,
  }, options.self.sign);
  if (!hello) throw new Error('A description has no fingerprint or ICE ufrag.');
  options.send(JSON.stringify(hello));
  options.send(JSON.stringify(PEER_READY));
}
