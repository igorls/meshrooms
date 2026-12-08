import { RTCPeerConnection, type RTCDataChannel } from 'werift';
import type { BrowserAgent } from '../browser-agent';
import { PeerHello } from '../../src/browser/peer-hello';

/**
 * Test support: a device on a real data channel to one runner, with no runner of its own, so a test decides exactly
 * which packets arrive and when. It signals the way a runner does: the lower device id offers, nothing is trickled.
 * Like a runner, it completes the connection's hello (src/browser/peer-hello.ts) first: it is `open` only after that.
 */
export async function rawPeer(agent: BrowserAgent, target: string) {
  // No STUN server at all: werift would otherwise ask Google's for one (see newPeerConnection).
  const { id } = await agent.ensureIdentity(), session = crypto.randomUUID(), pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false });
  const heard: any[] = [];
  let channel: RTCDataChannel | undefined, memberId: string | undefined, epoch = '', cursor = 0, started = false, stopped = false;
  let targetSession = '', targetKey: string | undefined, bound = false;
  const attach = (opened: RTCDataChannel) => {
    channel = opened;
    const hello = new PeerHello({
      view: () => ({ room: agent.roomId, self: id, selfSession: session, peer: target, peerSession: targetSession,
        localSdp: pc.localDescription?.sdp, remoteSdp: pc.remoteDescription?.sdp }),
      key: () => targetKey, sign: value => agent.sign(value), bound: () => { bound = true; }, failed: () => {},
    });
    opened.onMessage.subscribe(raw => { if (bound) heard.push(JSON.parse(raw.toString())); else hello.receive(raw.toString()); });
    opened.stateChanged.subscribe(state => { if (state === 'open') hello.start(text => opened.send(text)); });
    if (opened.readyState === 'open') hello.start(text => opened.send(text));
  };
  pc.onDataChannel.subscribe(attach);
  const describe = async (offer: boolean, toSession: string) => {
    targetSession = toSession;
    await pc.setLocalDescription(offer ? await pc.createOffer() : await pc.createAnswer());
    await Bun.sleep(1000);
    await agent.command('signal', { to: target, session, targetSession: toSession, description: { type: pc.localDescription!.type, sdp: pc.localDescription!.sdp } });
  };
  const polling = (async () => {
    while (!stopped) {
      const status = await agent.command('status', { session, epoch, cursor }).catch(() => undefined);
      if (status?.memberId) {
        epoch = status.epoch; memberId = status.memberId;
        targetKey = status.devices?.find((d: { id: string; publicKey?: string }) => d.id === target)?.publicKey ?? targetKey;
        for (const signal of status.signals ?? []) {
          cursor = Math.max(cursor, signal.seq);
          if (signal.from !== target) continue;
          await pc.setRemoteDescription(signal.description);
          if (signal.description.type === 'offer' && !started) { started = true; await describe(false, signal.session); }
        }
        const device = status.devices?.find((d: { id: string; session?: string }) => d.id === target && d.session);
        if (device && id < target && !started) { started = true; attach(pc.createDataChannel('meshrooms-browser-v1')); await describe(true, device.session); }
      }
      await Bun.sleep(300);
    }
  })();
  return {
    id, heard,
    get memberId() { return memberId; },
    get open() { return bound && channel?.readyState === 'open'; },
    send(packet: unknown) { channel!.send(JSON.stringify(packet)); },
    async stop() { stopped = true; await polling; await pc.close(); },
  };
}
