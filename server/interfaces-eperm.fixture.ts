/**
 * Run by interfaces.test.ts in its own process (it replaces os.networkInterfaces for the whole process): two werift
 * connections in a process where listing network interfaces fails with EPERM, as in a sandbox that denies getifaddrs.
 * The answering side gets the offer with an extra `.local` host candidate, as a browser sends, which makes werift start
 * an mDNS lookup. Usage: bun interfaces-eperm.fixture.ts guard|raw [TURN_URL USER PASSWORD]
 * Exits 0 once a message crossed the data channel and prints `open <ms>` then; exits 3 with `no channel` otherwise.
 *
 * werift is loaded through `require`, so this runs its CommonJS build. Its ES module build reads `node:os` through a
 * namespace import, which under Bun never sees a replaced `os.networkInterfaces`: the failure staged here would not reach
 * it, and it would list the machine's real interfaces. Both builds come from the same source, and a sandbox's real EPERM
 * reaches either one.
 */
import os from 'node:os';
import { createRequire } from 'node:module';
import { guardNetworkInterfaces, interfacesUnavailable, withoutMdnsCandidates } from './interfaces';

const [mode, turn, username, credential] = process.argv.slice(2);
os.networkInterfaces = (() => {
  throw Object.assign(new Error('A system error occurred: uv_interface_addresses returned EPERM'), { code: 'EPERM' });
}) as typeof os.networkInterfaces;
if (mode === 'guard') guardNetworkInterfaces(line => console.log(line));
const { RTCPeerConnection } = createRequire(import.meta.url)('werift') as typeof import('werift');
const relayOnly = interfacesUnavailable();
// No STUN server unless one is given, as the runner does (newPeerConnection): werift's default, Google's, would hand
// out this machine's public address, and where that address loops back (CI runners) the two sides connect through it.
const config = {
  iceServers: turn ? [{ urls: turn, username, credential }] : [], iceUseDefaultStunServer: false,
  ...(relayOnly && turn ? { iceTransportPolicy: 'relay' as const } : {}),
};
const a = new RTCPeerConnection(config), b = new RTCPeerConnection(config);
const started = Date.now();
const channel = a.createDataChannel('meshrooms');
channel.stateChanged.subscribe(state => { if (state === 'open') channel.send('hello'); });
b.onDataChannel.subscribe(c => c.onMessage.subscribe(() => { console.log(`open ${Date.now() - started}`); process.exit(0); }));
await a.setLocalDescription(await a.createOffer());
const offer = a.localDescription!.sdp.replace(/(a=candidate:[^\r\n]*\r\n)/,
  '$1a=candidate:9 1 udp 2122260223 0b1c2d3e-0000-4000-8000-1234567890ab.local 50000 typ host generation 0\r\n');
for (const line of offer.match(/a=candidate:[^\r\n]*/g) ?? []) console.log(`offered ${line.split(' ').slice(4, 8).join(' ')}`);
await b.setRemoteDescription({ type: 'offer', sdp: relayOnly ? withoutMdnsCandidates(offer).sdp : offer } as any);
await b.setLocalDescription(await b.createAnswer());
await a.setRemoteDescription(b.localDescription as any);
// Two connections in one process open within a second when they can; through TURN they get longer.
setTimeout(() => { console.log(`no channel: ${a.connectionState}`); process.exit(3); }, turn ? 25_000 : 8_000);
