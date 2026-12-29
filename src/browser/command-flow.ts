/**
 * What a link, a request, an admission or an agent link from the page does on this device around the room service's
 * answer (BrowserSource.command): the device codes and the room link proof it makes before (beforeCommand), and after,
 * the code it keeps, the checks on what a link linked (link-check.ts: a phone's or the desktop app's proof, a typed
 * code's, the statement a waiting companion gets), and what it vouches for (afterCommand): a join request the host
 * admitted, a device a link brought in, or an agent link made. Only a device that does one of these
 * runs it, so the source loads it on first use, out of the first page load. BrowserPeers.vouch records the admission
 * (roster-publish.ts withAdmission says what counts).
 */
import { JOIN_KEY, joinProof } from './join-proof';
import { answerFields } from './answer-fields';
import { prepareCodes, settleCodes, type PreparedCodes } from './device-code-view';
import { checkLinkAnswer } from './link-check';
import { domainError } from './errors';
import type { OpenRoomOperatorOps } from './multi-tab';
import { identity } from './storage';

type Admitted = NonNullable<ReturnType<NonNullable<OpenRoomOperatorOps['requestDevice']>>>;

/** One command as the source hands it here: what it sends (`sent`) and what stays on this device. */
export type CommandFlow = {
  action: string;
  roomId: string;
  payload: Record<string, unknown>;
  /** The payload without what stays on this device; beforeCommand adds what it derives. */
  sent: Record<string, unknown>;
  peers?: Pick<OpenRoomOperatorOps, 'vouch' | 'ownMember'>;
  /** The device of the request the host admitted, as the page showed it (BrowserPeers.requestDevice). */
  admitted?: Admitted;
  /** The key the person compared words for, or was shown with the request; never sent. */
  expectKey?: unknown;
  /** The key the desktop app's proof binds its key with (pairing.ts pairBindKey); never sent. */
  bindKey?: unknown;
  /** A room link's secret, which proves this device's key to the host who made the link; never sent. */
  joinKey?: unknown;
  /** The secret of the agent link made here, which the agent proves its key with. */
  agentLinkKey?: string;
  workspace?: boolean;
  /** The host shares the room's earlier history with whom it admits (roster-newcomers.ts); never sent. */
  history?: boolean;
  sign: (value: unknown) => Promise<string>;
  command: (action: string, payload: Record<string, unknown>) => Promise<unknown>;
  refresh: () => void;
  self?: { id: string; publicKey: string };
  prepared?: PreparedCodes;
  /** A link to a phone (phone-pairing.ts): its proof is checked under the bind key, which stays here. */
  phoneLink?: boolean;
  /** A link by a pairing secret, a phone's or the desktop app's: the device it links proves its key under the bind key. */
  pairingLink?: boolean;
};

/**
 * Before the command goes: the device codes a link or request makes (device-code-view.ts prepareCodes), and a request's
 * proof of this device's key under a room link's secret (join-proof.ts), a companion's too, beside its code proof.
 */
export async function beforeCommand(flow: CommandFlow) {
  const { action, roomId, sent } = flow;
  if (action !== 'link' && action !== 'request') return;
  // Linking a phone: the page sends the link secret and keeps the bind key here. A link that could bind nothing is not
  // made: no fallback to a link this device cannot check.
  // So is linking the desktop app: every current app proves its key under the bind key, so a link without one could
  // only be taken on the room service's word.
  flow.pairingLink = action === 'link' && sent.pairing !== undefined && sent.preview === undefined && sent.revoke === undefined;
  flow.phoneLink = flow.pairingLink && sent.phone === true;
  if (flow.pairingLink && (typeof flow.bindKey !== 'string' || !JOIN_KEY.test(flow.bindKey))) throw domainError('pairing-proof-failed', 'This device could not prepare the proof for this pairing: the key that checks it is missing. Start the pairing again.');
  const self = flow.self = await identity();
  // Only the waiting codes of the answer (answer-fields.ts); each still counts only if its proof checks.
  flow.prepared = await prepareCodes(action, sent, roomId, self.publicKey, async () => answerFields('link', { codeRequests: true }, await flow.command('link', { codeRequests: true })));
  if (action === 'request' && typeof flow.joinKey === 'string' && JOIN_KEY.test(flow.joinKey)) sent.proof = await joinProof(flow.joinKey, roomId, self.publicKey);
}

/**
 * Once the service answered (`answer`, without any link secret it put there): the code a request made is kept
 * (device-code-view.ts settleCodes), and what a link linked is checked (link-check.ts checkLinkAnswer, which throws the
 * warning the person sees). Then what this device vouches for.
 */
export async function afterCommand(flow: CommandFlow, answer: Record<string, unknown>) {
  const { action, roomId, payload, peers, admitted, expectKey, bindKey, self } = flow;
  if (flow.prepared && self) await settleCodes(action, payload, roomId, self.id, flow.prepared);
  const linkChecked = action === 'link' && self ? await checkLinkAnswer({
    roomId, answer, phoneLink: !!flow.phoneLink, pairingLink: !!flow.pairingLink, bindKey, expectKey, ...(flow.prepared?.codeLink ? { codeLink: flow.prepared.codeLink } : {}),
    open: !!peers, member: peers?.ownMember?.(), self: self.id, sign: flow.sign, attest: attest => flow.command('link', { attest }), refresh: flow.refresh,
  }) : undefined;
  if (!peers) return;
  const linked = answer.linked as { id?: unknown; publicKey?: unknown; joinProof?: unknown } | undefined;
  // As the member the request asked to be (a new person or agent, or the person or agent it links or replaces), and
  // only the device whose key the host was shown with the request: one the service swapped in since is not vouched for.
  if (admitted) {
    // A companion of a member, with no statement from that member's device that this device checked, is admitted by
    // hand: only for the key the host was shown (expectKey), and never as bound.
    const byHand = admitted.member.memberId !== undefined && admitted.companion === true && !admitted.attested;
    if (typeof expectKey === 'string' ? admitted.publicKey === expectKey : !byHand) {
      void peers.vouch?.({ device: admitted, decided: true, member: admitted.member, ...(flow.workspace ? { workspace: true as const } : {}), ...(flow.history ? { history: true as const } : {}), ...(admitted.attested ? { bound: true as const } : {}) })?.catch(() => {});
    }
  } else if (action === 'link' && answer.admitted === true && typeof linked?.id === 'string' && typeof linked.publicKey === 'string') {
    // Only a device this device checked the key of itself (link-check.ts: the phone's or the desktop app's proof under
    // the bind key, or a typed code's proof, for exactly that key and its id), and then as checked. A link that checked
    // nothing (anything the service says a link admitted) vouches for nothing: an unchecked key never becomes one of
    // this person's devices on the service's word. The words a person compared (expectKey) only rule a different key out.
    const confirmed = typeof expectKey === 'string' ? linked.publicKey === expectKey : undefined;
    // A key checked here is this person's own decision on that exact key (`decided`): on the host's devices it lists a
    // device the roster removed again (roster-publish.ts nextHostRoster), as a decision on its request would, since the
    // room service admits a host's link at once. Anyone else's link of a removed device waits for the host's decision.
    if (linkChecked?.proven === true && confirmed !== false) {
      void peers.vouch?.({ device: { id: linked.id, publicKey: linked.publicKey }, decided: true, bound: true })?.catch(() => {});
    }
  } else if (action === 'agent-invite' && payload.cancel !== true && typeof answer.token === 'string') {
    void peers.vouch?.({ ...(flow.workspace ? { workspace: true as const } : {}), ...(flow.history ? { history: true as const } : {}), agentLink: {
      ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
      ...(typeof payload.replaceMemberId === 'string' ? { replaceMemberId: payload.replaceMemberId } : {}),
      ...(flow.agentLinkKey ? { key: flow.agentLinkKey } : {}),
    } })?.catch(() => {});
  }
}
