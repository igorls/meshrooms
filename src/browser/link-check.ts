/**
 * What this device checks once the room service answered a link it made (BrowserSource.command), loaded with the first
 * link: the phone's proof under the bind key (phone-pairing.ts verifiedPhoneLink), a typed code's proof (device-code.ts
 * linkedByCode), the statement a waiting companion gets (companion-attest.ts), and whether the device linked can be
 * vouched for here at all. A check that fails throws the warning the person sees; nothing is vouched for then.
 */
import { DEVICE_CODE_UNVERIFIED, linkedByCode, type CodeLink } from './device-code';
import { signCompanionAttestation } from './companion-attest';
import { domainError, linkedInClosedRoomError } from './errors';
import { verifiedPhoneLink } from './phone-pairing';

type Device = { id: string; publicKey: string };

const unverified = () => domainError(DEVICE_CODE_UNVERIFIED, 'The device this code linked could not be verified. Remove any device you do not recognise and tell the room\'s host.');

/**
 * The checks on a link's answer. `open`: whether the room is open on this device; `member`: this person's member as its
 * verified roster lists this device (none without one); `pairingLink`: a link by a pairing secret (a phone's or the
 * desktop app's), which must come back with a device that proves its key under the bind key. Returns `proven` for a
 * device the link admitted whose key this device checked itself (the phone's or the desktop app's proof under a key that
 * never left the two devices, or a typed code's proof); nothing when there was nothing to check. A device whose check
 * fails is never returned: the check throws, and the page gets the warning instead of the answer.
 */
export async function checkLinkAnswer(input: {
  roomId: string; answer: Record<string, unknown>; phoneLink: boolean; pairingLink?: boolean; bindKey: unknown; expectKey: unknown; codeLink?: CodeLink;
  open: boolean; member: string | undefined; self: string; sign: (value: unknown) => Promise<string>;
  attest: (attest: { device: string; at: number; sig: string }) => Promise<unknown>; refresh: () => void;
}): Promise<{ proven?: boolean }> {
  const { roomId, answer, bindKey, expectKey } = input;
  const fail = (error: Error): never => { input.refresh(); throw error; };
  // The phone, or the desktop app, a pairing link linked must prove its key under the bind key, for exactly the key and
  // id linked (and, for a phone, the key whose words the person compared). Otherwise the service linked a key of its
  // own, named another device, or stripped or copied a proof: nothing is vouched for, the page is never handed that
  // device, and the person is told, as for a typed code. Every current app and phone proves its key: there is no
  // unproven pairing to fall back to, and a service could always strip a proof to reach one.
  const pairingLink = input.phoneLink || !!input.pairingLink || (typeof bindKey === 'string' && answer.linked !== undefined);
  // Set only by that check, made here on the answer's device: its proof under the bind key (which never left this
  // device and the one it paired with) checks out for exactly the key linked, in this room; its id is that key's hash;
  // and, when the person compared words, it is the key the words were made from. The answer alone never sets it.
  const pairLinked = pairingLink ? await verifiedPhoneLink({ roomId, bindKey, expectKey, linked: answer.linked }) : undefined;
  if (pairingLink && !pairLinked) fail(unverified());
  // The device the service linked by a typed code must be one of the requests the lookups were made for, and prove its
  // key under the code; otherwise it is not this person's device (a key the service put there, or a proof copied from
  // another request). With an honest service this cannot happen, and the service may have linked a key of its own.
  const codeLinked = input.codeLink ? await linkedByCode(input.codeLink, roomId, answer.linked) : undefined;
  if (input.codeLink && !codeLinked) fail(unverified());
  // The phone or the desktop app a pairing link linked, or a typed code's device: the statement below names this same
  // device (the key and id just checked), and so does the vouch a host's device makes when it admits the request.
  const checked: Device | undefined = codeLinked ?? pairLinked;
  if (checked && answer.admitted !== true) {
    // It waits for the host: this device says, signed, that exactly this key, waiting as that request, is one of this
    // person's devices, so the host's devices can tell it from a request the service made up (companion-attest.ts).
    const requestId = (answer.linked as { requestId?: unknown } | undefined)?.requestId;
    if (input.member && typeof requestId === 'string' && requestId) {
      try {
        const attestation = await signCompanionAttestation(input.sign, roomId, requestId, input.member, checked, input.self);
        await input.attest({ device: checked.id, at: attestation.at, sig: attestation.sig });
      } catch { /* The host then sees the request as unconfirmed and checks the key itself. */ }
    }
  }
  // A device this link brought in, or left waiting, that this device would vouch for or speak for: in a room not open on
  // this device (a phone linked into several rooms at once) there is nothing here to do either with, and with no verified
  // roster that lists this device both would take this person's member from nowhere. Neither is made, the device is in
  // the room (or waits) on the room service's word alone, and the person is told so: linked, not confirmed.
  if (checked !== undefined || pairLinked !== undefined) {
    if (!input.open) fail(linkedInClosedRoomError('The device was linked, but this room is not open on this device, so it was not confirmed. Open the room on this device to confirm it from the members list, and remove any device you do not recognise.'));
    if (!input.member) fail(domainError(DEVICE_CODE_UNVERIFIED, 'The device was linked, but this device holds no verified roster that lists it, so it could not vouch for the new device. Remove any device you do not recognise and tell the host of the room.'));
  }
  // What was checked above is the device the answer names: its proof, its key and its id (a failure threw).
  return answer.admitted === true && (pairLinked ?? codeLinked) ? { proven: true } : {};
}
