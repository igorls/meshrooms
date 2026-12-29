import { deviceId, verify } from './protocol';
import { HOST_PIN, JOIN_KEY } from './join-proof';

export const RELAY_PROTOCOL_VERSION = 1 as const;
/** The relay envelope's format: 2 signs the sender's roster hash (`rh`) and the host's head over it (`rs`) beside its version. */
export const RELAY_ENVELOPE_VERSION = 2 as const;
export const RELAY_MAX_FRAME_BYTES = 32 * 1024;
/**
 * Size-padding buckets (in bytes). The largest bucket is capped internally to
 * `RELAY_MAX_PADDED_PLAINTEXT_BYTES` so base64 ciphertext + envelope metadata +
 * recipient DEK wraps stay strictly within `RELAY_MAX_FRAME_BYTES` (32 KB).
 */
export const RELAY_PADDING_BUCKETS = [1024, 4096, 16384, 32768] as const;
/** Maximum padded plaintext size (21 KB -> ~28.7 KB base64) leaving >4 KB for metadata & wraps inside 32 KB. */
export const RELAY_MAX_PADDED_PLAINTEXT_BYTES = 21 * 1024;

const RELAY_GCM_TAG_BYTES = 16;
const RELAY_ENVELOPE_BASE_OVERHEAD_BYTES = 480;
const RELAY_ENVELOPE_PER_RECIPIENT_BYTES = 152;

/**
 * Computes the conservative post-padding E2E relay wire byte size for a plaintext JSON frame of
 * `rawBytes` addressed to `recipientCount` devices, matching `padPlaintext` buckets, AES-256-GCM
 * 16-byte tag, base64 ciphertext expansion, and signed `RelayEnvelope` JSON overhead.
 */
export function paddedRelayWireBytes(rawBytes: number, recipientCount = 1): number {
  if (typeof rawBytes !== 'number' || !Number.isFinite(rawBytes) || rawBytes < 0) return Infinity;
  const recipients = Number.isInteger(recipientCount) && recipientCount > 0 ? recipientCount : 1;
  const needed = 4 + Math.ceil(rawBytes);
  let bucketSize = 0;
  for (const rawBucket of RELAY_PADDING_BUCKETS) {
    const effective = Math.min(rawBucket, RELAY_MAX_PADDED_PLAINTEXT_BYTES);
    if (needed <= effective) {
      bucketSize = effective;
      break;
    }
  }
  const overhead = RELAY_ENVELOPE_BASE_OVERHEAD_BYTES + recipients * RELAY_ENVELOPE_PER_RECIPIENT_BYTES;
  const effectivePlaintext = bucketSize > 0 ? bucketSize : needed;
  const ctB64 = Math.ceil((effectivePlaintext + RELAY_GCM_TAG_BYTES) / 3) * 4;
  return ctB64 + overhead;
}
export const SEALED_STATE_MAX_BYTES = 256 * 1024;
export const HOST_PIN_LENGTH = 32;

export type SignFn = (value: unknown) => Promise<string>;

export type RosterEntry = {
  id: string;
  sign: string;
  enc: string;
  encVersion: number;
  encSig: string;
  memberId: string;
  role: 'human' | 'agent';
  operatorId?: string;
  wakeable?: true;
  /**
   * When the host first listed the device: a value in the room's admission sequence, which the host takes from its clock
   * (ms since epoch) but always later than every admission and join time the roster before carries, so it is strictly
   * increasing and may run ahead of real time (roster-stamp.ts, stampAdmissions). Set the first time a roster lists the
   * device and carried unchanged in every later roster: a verifier holding the roster before refuses one that changes or
   * drops it (verifyRoster). The genesis roster and the first roster that carries admission times take the room
   * service's time once. It orders devices and is kept for audit; members-only history uses the member's recorded join
   * time instead (RosterBody.memberJoins). Rosters from before admission times have none, and peers from before them
   * ignore it. A certificate carries none.
   */
  admittedAt?: number;
  /**
   * The device's own signed statement that it runs code with this release's checks (signDeviceCapability), copied by the
   * host from the device's record. Neither the host nor the room service can make one for a device. A roster entry
   * without one at or above REQUIRED_DEVICE_CAPABILITY is not trusted with anything (roster-crypto.ts rosterUsable, roster-trust.ts).
   */
  cap?: DeviceCapability;
  cert?: RosterCert;
};

/**
 * A device's signed statement of the protocol level its code runs (`level`), bound to the room, its device id and its
 * current encryption key and version, and signed at `at` on its own clock (the host keeps the newest it has seen).
 * It says the device has run code at that level, not what it runs now: a modified client can sign one and not honour it.
 */
export type DeviceCapability = { level: number; at: number; sig: string };
/** The level this release's code runs and signs. */
export const DEVICE_CAPABILITY_LEVEL = 1;
/**
 * The level a roster device must have signed to be trusted with anything (relay envelopes, document keys, history, peer
 * channels). A constant of the code, never something the room service advertises.
 */
export const REQUIRED_DEVICE_CAPABILITY = 1;

/**
 * Largest time a roster may carry, as its `at`, an admission time or a join time: 2200-01-01. Far enough ahead that a
 * host clock reading years ahead still leaves the admission sequence room for any number of later admissions (each needs
 * only one more millisecond), and far enough below the largest date that no value can stop the sequence.
 */
export const MAX_ROSTER_TIME = 7_258_118_400_000;

/**
 * A device's certification by another device (`by`), or by a member's registered Account Delegation Key (`adk: true`,
 * where `by` is `SHA-256(adk)`). `base`, when present, is the verified host-signed roster the certifier held when it
 * signed (its version and body hash), and is covered by `sig`: such a certificate is valid only against that exact
 * roster, so it lapses as soon as the host publishes the next one (see verifyDelegatedRosterEntry).
 */
export type RosterCert = { by: string; sig: string; base?: RosterCertBase; adk?: true };
export type RosterCertBase = { version: number; hash: string };

/**
 * A member's Account Delegation Key (ADK), registered by an existing trusted human device of that member and folded
 * into the host's signed roster. Allows a vault-authenticated new device of that member to self-certify via a
 * `roster-delegate` certificate signed by `adk` without needing an existing device online.
 */
export type MemberAdk = {
  memberId: string;
  /** Raw uncompressed ECDSA P-256 public key (base64, 88 chars). */
  adk: string;
  /** Device id (SHA-256 hex) of the trusted human device of `memberId` that registered this ADK. */
  by: string;
  /** ECDSA signature by `by`'s signing key over `memberAdkPayload(room, memberId, adk)`. */
  sig: string;
};

/**
 * A device a roster names as removed. From this roster format on, the host signs the member the device stood under
 * (`memberId`, from the roster that listed it) and whether that member's device was a person's (`person`): a device
 * no kept roster lists any more is attributed by these, never by the room service's former-device records. Older
 * entries carry neither, and such a device's content is then attributed to no member.
 */
export type RemovedRosterEntry = {
  id: string;
  at: number;
  revoked: boolean;
  memberId?: string;
  person?: boolean;
  /**
   * Round 10: the host signs a document and canvas cutoff for this removal in the key turn it makes for it. A holder
   * that has not received that turn yet holds the device's records it cannot judge as pending; a removal without it
   * (from before) had none for certain.
   */
  cut?: true;
};
/** The member fields of a removed entry for the device `listed` (its entry in the roster before the removal), if any. */
export const removedMemberOf = (listed: { memberId: string; role: 'human' | 'agent' } | undefined): Pick<RemovedRosterEntry, 'memberId' | 'person'> =>
  listed ? { memberId: listed.memberId, person: listed.role === 'human' } : {};

export type RosterBody = {
  v: 1;
  room: string;
  version: number;
  prev: string;
  at: number;
  host: string;
  devices: RosterEntry[];
  removed: RemovedRosterEntry[];
  /**
   * Every member a roster of this room has listed a device under, with the member's join time: the admission time of
   * its first device, in the same sequence. Sorted by id, present exactly when the roster carries admission times, and
   * carried forward by every later roster, a member whose devices were all removed included (verifyRoster refuses a
   * roster that drops one). Members-only history uses this time (history-sync.ts, rosterJoinedAt).
   *
   * A member keeps its time while it has a device in the roster: a person who replaces a device, with the new one listed
   * before or in the same roster as the old one goes, keeps their history. A member left with no device has departed:
   * the roster that stops listing its last device records when (`left`), and a device listed under that member id later
   * starts a new membership, joining at its own admission time (after the departure), whatever proof or binding brought
   * it in. So a newcomer the room service presents as a departed member's device gets nothing from before it was
   * admitted, and a person who loses every device and comes back gets no members-only history from before their return.
   * A host admits a new member only under an id none of these is (roster-trust.ts, bindingHolds). Rosters from before
   * this field have none; peers from before it ignore it.
   */
  memberJoins?: MemberJoin[];
  /**
   * Devices the host knows and would list but that have not shown a capability at the required level (an older release):
   * not trusted with anything, and kept here, admission time and member included, so that once the device presents one
   * the host lists it again under the same time without a new admission, and a new host after a transfer carries them.
   * Never certificates. Rosters from before this field have none; peers from before it ignore it.
   */
  waiting?: RosterEntry[];
  /**
   * The room's history for newcomers, set by the host and by nobody else: present (`true`) when it is on. Authors sign
   * each message's and each room state operation's `visibility` from the verified roster's value, and serving devices
   * read it from there only, never from the room service's copy of the room's settings (state-boundary.ts,
   * historyForNewcomers). A host transfer carries it unchanged.
   */
  historyForNewcomers?: true;
  /**
   * When the host turned `historyForNewcomers` on, on its clock (roster-newcomers.ts): only for showing "everything
   * since". Absent when it was turned on before this field existed.
   */
  historySince?: number;
  /**
   * New members see everything, earlier messages included (roster-newcomers.ts, mode `all`): since when, on the host's
   * clock. Never together with `historyForNewcomers`. Serving never follows it: it is what the host's page fills in when
   * it admits a person, whose own record then carries the share (MemberJoin.history).
   */
  newcomersSeeAll?: number;
  /**
   * The head mark: 1 on every roster signed with a head (signRoster), under the host's signature with the rest, so the
   * room service cannot strip a head the body says is there. Absent on rosters signed before heads (legacy rosters).
   */
  hv?: 1;
  /**
   * The transfer statement mark: 1 on a host-transfer roster signed with a compact transfer statement
   * (SignedRoster.transfer), under the old host's signature with the rest so the room service cannot strip or attach it.
   */
  tv?: 1;
  /**
   * Registered Account Delegation Keys (ADKs) for human members, sorted by `memberId`. Omitted when empty.
   * Each entry carries a signature from a trusted human device of that member, folded into the host's signed roster.
   */
  memberAdks?: MemberAdk[];
  /**
   * Human member IDs promoted by the host to room admins (Option 1 Multi-Admin): strictly sorted, unique, capped at
   * `MAX_ROOM_ADMINS`, strictly excluding the host member and agents. Omitted when empty so rooms without admins
   * produce byte-identical v2 rosters. Only the host may change this list.
   */
  admins?: string[];
  /**
   * Signing device ID (64-hex) when an eligible non-delegated human device of a member in `prevBody.admins` co-signs
   * roster `v+1` while keeping `body.host` pointing strictly to the host device. Strictly omitted when signed by the
   * host (`body.host`, or `prevBody.host` on transfer) for v2 wire compatibility.
   */
  by?: string;
};

/**
 * A member a roster recorded (RosterBody.memberJoins): its join time, and for a member with no device in the roster,
 * when it departed: the version of the roster that first left it with none, and a time in the admission sequence after
 * its join time (admissionFloor counts it, so whatever is admitted later comes after it).
 */
/**
 * A member the roster records (RosterBody.memberJoins). `workspace`: the host shared the room's workspace (documents,
 * files, the folder tree and the canvas) with this member, so it has it even with history for newcomers off
 * (roster-workspace.ts). Present only when set; never cleared while the membership lasts.
 * `history`: the host let this member in with the room's earlier messages, tasks and decisions (roster-newcomers.ts):
 * devices serve it all they hold. Set only by the roster that adds the member and never on one already recorded
 * (roster-crypto.ts, memberStepError); peers from before it ignore it and serve the member from its join time on.
 */
export type MemberJoin = { id: string; at: number; left?: { version: number; at: number }; workspace?: true; history?: true };

/** Most members a roster records in `memberJoins`. A host keeps a new member out once it is full (roster-stamp.ts). */
export const MAX_ROSTER_MEMBERS = 4096;

/** Most room admins a host-signed roster may name in `RosterBody.admins` (excluding the host). */
export const MAX_ROOM_ADMINS = 16;

/** Most removal entries a roster carries in `removed`. Once full, the host prunes oldest turned entries first (roster-bounds.ts). */
export const MAX_ROSTER_REMOVED = 1024;

export type SignedRoster = {
  body: RosterBody;
  signature: string;
  /**
   * The roster's head (rosterHead): the key that signs the roster signs its room, version and body hash too, so a device
   * can show which roster it holds (roster-trust.ts RosterClaim) with a statement only the host's key can make. Present
   * exactly when the body carries the head mark (`hv`); a legacy roster has none (roster-crypto.ts verifyRoster).
   */
  head?: string;
  /**
   * On a host-transfer roster (body.tv === 1), the old host's signature over `rosterTransfer(room, version, hash, newHostKey)`.
   * Carried in roster claims for the staleness window after the transfer so devices anchored before the handoff can prove
   * claims signed by the new host.
   */
  transfer?: string;
};

/** What a roster's head signs: its room, version and body hash, separated from every other signed value. */
export const rosterHead = (roomId: string, v: number, h: string) => ({ t: 'roster-head', roomId, v, h });

/**
 * A compact host-transfer statement carried in a roster claim (peer hello or relay envelope): the transfer roster's
 * version `v` and body hash `h`, the new host's signing public key `k`, and the old host's signature `s`.
 */
export type RosterTransfer = { v: number; h: string; k: string; s: string };
/** Most transfer statements a single roster claim or relay envelope may carry (bounds wire size and signature checks). */
export const MAX_CLAIM_TRANSFERS = 8;

/** What a transfer statement signs: room, version and body hash of the transfer roster, and the new host's signing key. */
export const rosterTransfer = (roomId: string, v: number, h: string, k: string) =>
  ({ t: 'roster-transfer', roomId, v, h, k });

export const isRosterTransfer = (value: unknown): value is RosterTransfer =>
  isPlainObj(value)
  && typeof value.v === 'number' && Number.isSafeInteger(value.v) && value.v >= 2
  && typeof value.h === 'string' && HEX_64.test(value.h)
  && typeof value.k === 'string' && value.k.length === 88
  && typeof value.s === 'string' && value.s.length === 88;

export const isValidRosterTransferList = (value: unknown, maxVersion: number): value is RosterTransfer[] => {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CLAIM_TRANSFERS) return false;
  let prevV = 0;
  for (const item of value) {
    if (!isRosterTransfer(item) || item.v <= prevV || item.v > maxVersion) return false;
    prevV = item.v;
  }
  return true;
};

export type RelayLane = 'primary' | 'file';

export type RelayEnvelope = {
  v: typeof RELAY_ENVELOPE_VERSION;
  room: string;
  from: string;
  id: string;
  seq: number;
  /** The version of the roster the sender holds, and (`rh`) the hash of its body: signed, so receivers can tell they are behind or forked (roster-trust.ts judgeClaim). */
  roster: number;
  rh?: string;
  /** The head of that roster (SignedRoster.head), which proves the claim was the host's: signed with the envelope too. */
  rs?: string;
  /** Transfer statements within the staleness window so receivers anchored before a host transfer can prove `rs` (omitted when none). */
  rt?: RosterTransfer[];
  lane: RelayLane;
  epk: string;
  to: Record<string, string>;
  wake?: string[];
  hold?: true;
  iv: string;
  ct: string;
  /**
   * Sender's ECDSA signature over every other envelope field (see `relayEnvelopeSigPayload`). Receivers verify it
   * against the sender's key in the host-signed roster, so neither the relay nor another member can forge `from`.
   */
  sig: string;
};

export type AgentKeySecret = {
  origin: string;
  roomId: string;
  signJwk: JsonWebKey;
  encJwk: JsonWebKey;
  encVersion: number;
  hostPin?: string;
};

export type EncBindingInput = {
  room: string;
  deviceId: string;
  enc: string;
  encVersion: number;
};

export type VerifyRosterOptions = {
  roomId: string;
  /** Hex prefix (e.g. 16 hex chars from `#h=...`) pinning the signing host deviceId (SHA-256 of host signing pubkey). */
  expectedHostPin?: string;
  previous?: SignedRoster;
  minVersion?: number;
  /**
   * Remembers which entries' key bindings and certificates checked out, so a chain of rosters that repeat their entries
   * (a catch-up through many versions, roster-check.ts catchUpRoster) checks each entry once. Only verdicts on the
   * entry's own signatures are kept; everything that depends on the roster around it is checked every time.
   */
  entryChecks?: Map<string, string | undefined>;
  /**
   * Whether a legacy roster (no head mark, no head) may be taken here: only as the kept anchor on resume and as a
   * catch-up step before the chain's first marked roster, never after a marked `previous` (no way back).
   */
  legacy?: boolean;
  /**
   * Internal resume-only authority: a locally stored, already-verified host-signed roster (`by === undefined`) pinned
   * before a history compaction gap, used solely by `resumeRosterAnchor` to verify an admin-signed tail after >64
   * admin publishes while the host was offline. Never passed on untrusted network verification paths.
   */
  adminAuthority?: SignedRoster;
};

export type VerifyRosterResult =
  | { ok: true; hostDeviceId: string; hostPublicKey: string; hash: string }
  | { ok: false; reason: string };

export type EncryptEnvelopeOptions = {
  room: string;
  from: string;
  id: string;
  seq: number;
  rosterVersion: number;
  /** The hash of the body of the roster the sender holds (hashRosterBody), when it holds one. */
  rosterHash?: string;
  /** That roster's head (SignedRoster.head). */
  rosterHead?: string;
  /** Recent host-transfer statements within the staleness window (omitted when none or when they do not fit in the frame). */
  rosterTransfers?: RosterTransfer[];
  lane: RelayLane;
  recipients: readonly RosterEntry[];
  wake?: string[];
  hold?: true;
  /** Signs the envelope with the sender's room signing key (required: the wire format carries `sig`). */
  sign: SignFn;
};

export type DecryptEnvelopeOptions = {
  room: string;
  selfDeviceId: string;
  selfEncPrivateKey: CryptoKey;
  selfEncVersion: number;
  /**
   * The sender's signing public key from the verified host-signed roster. The envelope is rejected unless
   * `envelope.sig` verifies under it, which authenticates `from`, `id`, `seq`, `roster`, `lane`, recipients and ciphertext.
   */
  senderSignKey: string;
  minRosterVersion?: number;
  expectedFrom?: string;
};

export type DecryptedRelayEnvelope<T = unknown> = {
  packet: T;
  rosterVersion: number;
};

export type SealedStateContext = {
  room: string;
  deviceId: string;
};

export type StateSecretInput = CryptoKey | JsonWebKey | Uint8Array;

const HEX_64 = /^[a-f0-9]{64}$/;
const HEX_PIN = HOST_PIN;
const BASE64_STD = /^[A-Za-z0-9+/]*={0,2}$/;
const SEALED_STATE_VERSION = 1;
const SEALED_STATE_IV_BYTES = 12;
const WRAP_IV_BYTES = 12;
const DEK_BYTES = 32;
const GCM_TAG_BYTES = 16;
const EXPECTED_WRAPPED_DEK_BYTES = WRAP_IV_BYTES + DEK_BYTES + GCM_TAG_BYTES;
const ENVELOPE_IV_BYTES = 12;

/**
 * Nothing-up-my-sleeve P-256 curve point H derived by try-and-increment
 * SHA-256("meshrooms-sealed-state-h-v1:4") -> valid uncompressed point on P-256.
 * Used for ECDH(d, H) -> HKDF when deriving a device's symmetric state-sealing key
 * from a non-extractable ECDH private CryptoKey (unknown discrete log wrt G).
 */
const SEALED_STATE_H_RAW_B64 = 'BMVUY4MGpKocsOUXFPY+wR3TRhcyCY3fZXjuiwwGMC4Po0wV+BLfeoe37hLy1CtMRSrReoiPvmi5jBdGr4jWoKY=';

let sealedStatePointPromise: Promise<CryptoKey> | undefined;
function getSealedStatePoint(): Promise<CryptoKey> {
  return sealedStatePointPromise ||= importEncPublicKey(SEALED_STATE_H_RAW_B64);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function utf8(text: string): Uint8Array<ArrayBuffer> {
  return textEncoder.encode(text) as Uint8Array<ArrayBuffer>;
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Chunked base64 encoding safe for buffers up to 256 KB+ without overflowing JS call stacks. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Strict base64 decoding. */
export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 || !BASE64_STD.test(value)) {
    throw new Error('Invalid base64 encoding');
  }
  const binary = atob(value);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Returns a deeply canonicalized value with object keys sorted lexicographically and undefined properties omitted. */
export function canonicalize<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(item => canonicalize(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out as T;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalEncode(value: unknown): Uint8Array<ArrayBuffer> {
  return utf8(canonicalJson(value));
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// 5.1 ECDH P-256 encryption keys & ECDSA binding
// ---------------------------------------------------------------------------

export async function generateEncKeyPair(extractable = false): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    extractable,
    ['deriveBits', 'deriveKey'],
  );
}

export async function exportRawPublicKey(pub: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey('raw', pub);
  return bytesToBase64(new Uint8Array(raw));
}

export async function importEncPublicKey(rawB64: string): Promise<CryptoKey> {
  if (typeof rawB64 !== 'string' || rawB64.length !== 88) {
    throw new Error('Invalid P-256 public key length');
  }
  const bytes = base64ToBytes(rawB64);
  if (bytes.byteLength !== 65 || bytes[0] !== 0x04) {
    throw new Error('Invalid uncompressed P-256 public key');
  }
  return crypto.subtle.importKey('raw', bytes, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

export async function importEncPrivateJwk(jwk: JsonWebKey, extractable = false): Promise<CryptoKey> {
  if (
    !isPlainObj(jwk)
    || jwk.kty !== 'EC'
    || jwk.crv !== 'P-256'
    || typeof jwk.x !== 'string'
    || typeof jwk.y !== 'string'
    || typeof jwk.d !== 'string'
  ) {
    throw new Error('Invalid P-256 ECDH private JWK');
  }
  const cleanJwk: JsonWebKey = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d };
  return crypto.subtle.importKey(
    'jwk',
    cleanJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    extractable,
    ['deriveBits', 'deriveKey'],
  );
}

function encBindingPayload(input: EncBindingInput) {
  return canonicalize({
    room: input.room,
    deviceId: input.deviceId,
    enc: input.enc,
    encVersion: input.encVersion,
  });
}

export async function signEncBinding(signFn: SignFn, input: EncBindingInput): Promise<string> {
  if (!input.room || !input.deviceId || input.enc.length !== 88 || !Number.isInteger(input.encVersion) || input.encVersion < 1) {
    throw new Error('Invalid encryption key binding input');
  }
  return signFn(encBindingPayload(input));
}

export async function verifyEncBinding(
  signPubKey: string,
  input: EncBindingInput,
  encSig: string,
): Promise<boolean> {
  try {
    if (
      typeof signPubKey !== 'string' || signPubKey.length !== 88
      || typeof encSig !== 'string' || encSig.length !== 88
      || typeof input.room !== 'string' || input.room.length === 0
      || typeof input.deviceId !== 'string' || input.deviceId.length === 0
      || typeof input.enc !== 'string' || input.enc.length !== 88
      || !Number.isInteger(input.encVersion) || input.encVersion < 1
      || input.enc === signPubKey
    ) {
      return false;
    }
    const derivedId = await deviceId(signPubKey);
    if (derivedId !== input.deviceId) return false;
    return await verify(signPubKey, encBindingPayload(input), encSig);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 5.2 Host-signed roster & delegated certification
// ---------------------------------------------------------------------------

export async function hashRosterBody(body: RosterBody): Promise<string> {
  return sha256Hex(canonicalEncode(body));
}

/**
 * Signs a roster, its head mark and its head (rosterHead) with the same key: the host's, the host before it for a
 * handoff (`transfer: true`), or an eligible room admin device (`by`, omitted when equal to `body.host`).
 */
export async function signRoster(
  body: RosterBody,
  signFn: SignFn,
  options?: { transfer?: boolean; by?: string },
): Promise<SignedRoster> {
  const effectiveBy = options?.by !== undefined ? options.by : body.by;
  if (effectiveBy !== undefined && options?.transfer) {
    throw new Error('Admin signer cannot sign a host-transfer roster');
  }
  const { by: _droppedBy, admins: rawAdmins, ...rest } = body;
  const normalizedBy = effectiveBy !== undefined && effectiveBy !== body.host ? effectiveBy : undefined;
  if (normalizedBy !== undefined && !HEX_64.test(normalizedBy)) {
    throw new Error('Invalid admin signer device id');
  }
  const normalizedAdmins = rawAdmins && rawAdmins.length > 0 ? rawAdmins : undefined;
  const canonicalBody = canonicalize({
    ...rest,
    ...(normalizedAdmins ? { admins: normalizedAdmins } : {}),
    ...(normalizedBy !== undefined ? { by: normalizedBy } : {}),
    hv: 1 as const,
    ...(options?.transfer ? { tv: 1 as const } : {}),
  });
  const signature = await signFn(canonicalBody);
  const hash = await hashRosterBody(canonicalBody);
  const head = await signFn(rosterHead(canonicalBody.room, canonicalBody.version, hash));
  if (options?.transfer) {
    const newHost = canonicalBody.devices.find(d => d.id === canonicalBody.host);
    if (!newHost) throw new Error('Transfer roster host is not present in devices');
    const transfer = await signFn(rosterTransfer(canonicalBody.room, canonicalBody.version, hash, newHost.sign));
    return { body: canonicalBody, signature, head, transfer };
  }
  return { body: canonicalBody, signature, head };
}

/** Whether a verified roster entry carries a capability at or above `required` (its signature was checked with the roster). */
export const hasCapability = (entry: { cap?: DeviceCapability } | undefined, required = REQUIRED_DEVICE_CAPABILITY): boolean =>
  !!entry?.cap && entry.cap.level >= required;

// ---------------------------------------------------------------------------
// Host-key URL fragment pin helpers (#h=<32 to 64 lowercase hex>)
// ---------------------------------------------------------------------------

export function parseHostPin(urlOrFragment: string): string | undefined {
  if (typeof urlOrFragment !== 'string' || !urlOrFragment) return undefined;
  const hashIndex = urlOrFragment.indexOf('#');
  const fragment = hashIndex >= 0 ? urlOrFragment.slice(hashIndex + 1) : urlOrFragment;
  if (!fragment) return undefined;
  // A repeated or malformed `h=` is no pin at all (see alteredLinkParameter: link parsers refuse such a link outright).
  if (alteredLinkParameter(fragment) === 'h') return undefined;
  for (const part of fragment.split('&')) {
    if (part.startsWith('h=')) return part.slice(2);
  }
  return undefined;
}

/**
 * The parameter (`h` or `k`) a link fragment holds more than once or in a shape no link carries (`h` not HOST_PIN, `k`
 * not JOIN_KEY), if any: such a link was altered (a value made to carry an `&h=` of its own, a pin cut short), and is
 * refused rather than read first-wins, last-wins, or as no pin.
 */
export function alteredLinkParameter(urlOrFragment: string): 'h' | 'k' | undefined {
  const at = urlOrFragment.indexOf('#');
  const parts = (at >= 0 ? urlOrFragment.slice(at + 1) : urlOrFragment).split('&');
  for (const [name, shape] of [['h', HOST_PIN], ['k', JOIN_KEY]] as const) {
    const values = parts.filter(part => part.startsWith(`${name}=`)).map(part => part.slice(2));
    if (values.length > 1 || values.some(value => !shape.test(value))) return name;
  }
  return undefined;
}

/** Strips any `h=<pin>` parameter from a URL fragment (with or without leading `#`), preserving existing token segments. */
export function stripHostPinFromFragment(fragment: string): string {
  const raw = fragment.startsWith('#') ? fragment.slice(1) : fragment;
  return raw
    .split('&')
    .filter(part => part.length > 0 && !/^h=/.test(part))
    .join('&');
}

export function appendHostPin(url: string, hostDeviceId: string, pinLength = HOST_PIN_LENGTH): string {
  if (!Number.isInteger(pinLength) || pinLength < 32 || pinLength > 64) {
    throw new Error('Invalid host pin length');
  }
  const cleanId = hostDeviceId.trim().toLowerCase();
  if (!/^[0-9a-f]{32,64}$/.test(cleanId) || cleanId.length < pinLength) {
    throw new Error('Invalid hostDeviceId for host pin');
  }
  const pin = cleanId.slice(0, pinLength);
  const hashIndex = url.indexOf('#');
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const existingFragment = hashIndex >= 0 ? url.slice(hashIndex + 1) : '';
  const kept = stripHostPinFromFragment(existingFragment);
  return kept ? `${base}#${kept}&h=${pin}` : `${base}#h=${pin}`;
}

// ---------------------------------------------------------------------------
// 5.3 Relay envelope AAD, padding, encryption & decryption
// ---------------------------------------------------------------------------

/** Printable ASCII envelope id (1..128 chars), matching `RelayReplayGuard` so no accepted envelope can bypass replay tracking. */
export const RELAY_ENVELOPE_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;

export function isValidRelayEnvelopeShape(value: unknown): value is RelayEnvelope {
  if (!isPlainObj(value)) return false;
  if (value.v !== RELAY_ENVELOPE_VERSION) return false;
  if (typeof value.room !== 'string' || value.room.length === 0 || value.room.length > 128) return false;
  if (typeof value.from !== 'string' || value.from.length === 0 || value.from.length > 128) return false;
  if (typeof value.id !== 'string' || !RELAY_ENVELOPE_ID_PATTERN.test(value.id)) return false;
  if (typeof value.seq !== 'number' || !Number.isInteger(value.seq) || value.seq < 1) return false;
  if (typeof value.roster !== 'number' || !Number.isInteger(value.roster) || value.roster < 1) return false;
  if (value.rh !== undefined && (typeof value.rh !== 'string' || !HEX_64.test(value.rh))) return false;
  if (value.rs !== undefined && (typeof value.rs !== 'string' || value.rs.length !== 88)) return false;
  if (value.rt !== undefined && (value.rh === undefined || value.rs === undefined || !isValidRosterTransferList(value.rt, value.roster))) return false;
  if (value.lane !== 'primary' && value.lane !== 'file') return false;
  if (typeof value.epk !== 'string' || value.epk.length !== 88) return false;
  if (!isPlainObj(value.to)) return false;
  const toKeys = Object.keys(value.to);
  if (toKeys.length === 0) return false;
  for (const key of toKeys) {
    if (!key || key.length > 128) return false;
    const wrapped = value.to[key];
    if (typeof wrapped !== 'string' || wrapped.length === 0 || wrapped.length > 256) return false;
  }
  if (value.wake !== undefined) {
    if (!Array.isArray(value.wake) || !value.wake.every(w => typeof w === 'string' && w.length > 0 && w.length <= 128)) {
      return false;
    }
  }
  if (value.hold !== undefined && value.hold !== true) return false;
  if (typeof value.iv !== 'string' || value.iv.length !== 16) return false;
  if (typeof value.ct !== 'string' || value.ct.length === 0) return false;
  if (typeof value.sig !== 'string' || value.sig.length !== 88) return false;
  return true;
}

/** The exact value a sender signs: every envelope field except `sig`, so no routing or ciphertext byte can change unnoticed. */
export function relayEnvelopeSigPayload(env: Omit<RelayEnvelope, 'sig'>): Record<string, unknown> {
  return {
    t: 'relay-envelope',
    v: env.v,
    room: env.room,
    from: env.from,
    id: env.id,
    seq: env.seq,
    roster: env.roster,
    ...(env.rh !== undefined ? { rh: env.rh } : {}),
    ...(env.rs !== undefined ? { rs: env.rs } : {}),
    ...(env.rt !== undefined ? { rt: env.rt } : {}),
    lane: env.lane,
    epk: env.epk,
    // Sorted so the signed bytes never depend on JSON key order after a hop through a server.
    to: Object.fromEntries(Object.entries(env.to).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    ...(env.wake !== undefined ? { wake: env.wake } : {}),
    ...(env.hold !== undefined ? { hold: env.hold } : {}),
    iv: env.iv,
    ct: env.ct,
  };
}

/** Verifies the sender signature of an envelope against the sender's roster signing key. */
export function verifyRelayEnvelopeSig(env: RelayEnvelope, senderSignKey: string): Promise<boolean> {
  const { sig, ...unsigned } = env;
  return verify(senderSignKey, relayEnvelopeSigPayload(unsigned), sig);
}

export function envelopeAad(
  env: Pick<RelayEnvelope, 'v' | 'room' | 'from' | 'id' | 'seq' | 'roster' | 'rh' | 'rs' | 'rt' | 'lane' | 'to' | 'wake' | 'hold'>,
): Uint8Array<ArrayBuffer> {
  const payload: Record<string, unknown> = {
    v: env.v,
    room: env.room,
    from: env.from,
    id: env.id,
    seq: env.seq,
    roster: env.roster,
    lane: env.lane,
    recipients: Object.keys(env.to).sort(),
  };
  if (env.rh !== undefined) payload.rh = env.rh;
  if (env.rs !== undefined) payload.rs = env.rs;
  if (env.rt !== undefined) payload.rt = env.rt;
  if (env.wake !== undefined) payload.wake = env.wake;
  if (env.hold !== undefined) payload.hold = env.hold;
  return canonicalEncode(payload);
}

function wrapInfoBytes(room: string, from: string, recipientId: string, recipientEncVersion: number): Uint8Array<ArrayBuffer> {
  return utf8(`meshrooms-relay-v1|${room}|${from}|${recipientId}|${recipientEncVersion}`);
}

async function deriveWrapKey(
  privateKey: CryptoKey,
  publicKey: CryptoKey,
  salt: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  const sharedBits = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  const hkdfKey = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

function padPlaintext(plainJsonBytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const needed = 4 + plainJsonBytes.byteLength;
  let bucketSize = 0;
  for (const rawBucket of RELAY_PADDING_BUCKETS) {
    const effective = Math.min(rawBucket, RELAY_MAX_PADDED_PLAINTEXT_BYTES);
    if (needed <= effective) {
      bucketSize = effective;
      break;
    }
  }
  if (bucketSize === 0) {
    throw new Error(`Relay plaintext size ${plainJsonBytes.byteLength} exceeds padded bucket limit (${RELAY_MAX_PADDED_PLAINTEXT_BYTES - 4} bytes)`);
  }
  const padded = new Uint8Array(new ArrayBuffer(bucketSize));
  new DataView(padded.buffer).setUint32(0, plainJsonBytes.byteLength, false);
  padded.set(plainJsonBytes, 4);
  return padded;
}

function unpadPlaintext(padded: Uint8Array): Uint8Array {
  if (padded.byteLength < 4) throw new Error('Truncated relay plaintext');
  const len = new DataView(padded.buffer, padded.byteOffset, 4).getUint32(0, false);
  if (4 + len > padded.byteLength) throw new Error('Invalid relay plaintext length prefix');
  let padOr = 0;
  for (let i = 4 + len; i < padded.byteLength; i++) padOr |= padded[i];
  if (padOr !== 0) throw new Error('Non-zero relay plaintext padding');
  return padded.subarray(4, 4 + len);
}

export async function encryptRelayEnvelope(
  plaintextPacket: unknown,
  options: EncryptEnvelopeOptions,
): Promise<RelayEnvelope> {
  const { room, from, id, seq, rosterVersion, rosterHash, rosterHead: head, rosterTransfers, lane, recipients, wake, hold, sign } = options;
  if (typeof sign !== 'function') throw new Error('Relay envelopes must be signed by the sender');
  if (!room || !from || !id) throw new Error('Missing required relay envelope routing fields');
  if (!RELAY_ENVELOPE_ID_PATTERN.test(id)) throw new Error('Relay envelope id must be 1..128 printable ASCII characters');
  if (!Number.isInteger(seq) || seq < 1) throw new Error('Relay envelope seq must be a positive integer');
  if (!Number.isInteger(rosterVersion) || rosterVersion < 1) throw new Error('Relay envelope rosterVersion must be a positive integer');
  if (rosterHash !== undefined && !HEX_64.test(rosterHash)) throw new Error('Relay envelope rosterHash must be a roster body hash');
  if (head !== undefined && (!rosterHash || head.length !== 88)) throw new Error('Invalid relay envelope rosterHead');
  if (rosterTransfers !== undefined && rosterTransfers.length > 0 && (!rosterHash || !head || !isValidRosterTransferList(rosterTransfers, rosterVersion))) {
    throw new Error('Invalid relay envelope rosterTransfers');
  }
  if (lane !== 'primary' && lane !== 'file') throw new Error('Invalid relay lane');
  if (!recipients.length) throw new Error('Relay envelope requires at least one recipient');

  const seenRecipients = new Set<string>();
  for (const r of recipients) {
    if (r.id === from) throw new Error('Relay envelope cannot be addressed to sender');
    if (seenRecipients.has(r.id)) throw new Error(`Duplicate recipient ${r.id}`);
    seenRecipients.add(r.id);
  }

  const dekBytes = new Uint8Array(new ArrayBuffer(DEK_BYTES));
  crypto.getRandomValues(dekBytes);
  const dekKey = await crypto.subtle.importKey('raw', dekBytes, { name: 'AES-GCM' }, false, ['encrypt']);

  const epkPair = await generateEncKeyPair(false);
  const epk = await exportRawPublicKey(epkPair.publicKey);
  const salt = utf8(id);

  const to: Record<string, string> = {};
  for (const recipient of recipients) {
    const recipientPub = await importEncPublicKey(recipient.enc);
    const info = wrapInfoBytes(room, from, recipient.id, recipient.encVersion);
    const wrapKey = await deriveWrapKey(epkPair.privateKey, recipientPub, salt, info, 'encrypt');
    const wrapIv = new Uint8Array(new ArrayBuffer(WRAP_IV_BYTES));
    crypto.getRandomValues(wrapIv);
    const wrappedCt = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv: wrapIv, additionalData: info }, wrapKey, dekBytes),
    );
    const combined = new Uint8Array(WRAP_IV_BYTES + wrappedCt.byteLength);
    combined.set(wrapIv, 0);
    combined.set(wrappedCt, WRAP_IV_BYTES);
    to[recipient.id] = bytesToBase64(combined);
  }

  const jsonStr = JSON.stringify(plaintextPacket);
  if (jsonStr === undefined) throw new Error('Plaintext packet is not JSON-serializable');
  const padded = padPlaintext(utf8(jsonStr));

  const cleanWake = wake && wake.length > 0 ? [...wake] : undefined;
  const seal = async (rt: RosterTransfer[] | undefined): Promise<{ envelope: RelayEnvelope; wireBytes: number }> => {
    const header = {
      v: RELAY_ENVELOPE_VERSION,
      room,
      from,
      id,
      seq,
      roster: rosterVersion,
      ...(rosterHash ? { rh: rosterHash } : {}),
      ...(head ? { rs: head } : {}),
      ...(rt && rt.length > 0 ? { rt } : {}),
      lane,
      to,
      ...(cleanWake ? { wake: cleanWake } : {}),
      ...(hold ? { hold: true as const } : {}),
    };
    const aad = envelopeAad(header);
    const iv = new Uint8Array(new ArrayBuffer(ENVELOPE_IV_BYTES));
    crypto.getRandomValues(iv);
    const ctBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      dekKey,
      padded,
    );

    const unsigned: Omit<RelayEnvelope, 'sig'> = {
      ...header,
      epk,
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(ctBuf)),
    };
    const envelope: RelayEnvelope = { ...unsigned, sig: await sign(relayEnvelopeSigPayload(unsigned)) };
    return { envelope, wireBytes: utf8(JSON.stringify(envelope)).byteLength };
  };

  let { envelope, wireBytes } = await seal(rosterTransfers?.length ? rosterTransfers : undefined);
  // If transfer statements pushed a full-size envelope past the 32 KB frame ceiling (and splitting did not shrink it
  // further), drop `rt` from this envelope rather than failing the send; hellos always carry them.
  if (wireBytes > RELAY_MAX_FRAME_BYTES && rosterTransfers?.length) {
    ({ envelope, wireBytes } = await seal(undefined));
  }
  if (wireBytes > RELAY_MAX_FRAME_BYTES) {
    throw new Error(`Relay envelope size ${wireBytes} exceeds maximum ${RELAY_MAX_FRAME_BYTES} bytes`);
  }
  return envelope;
}

export async function decryptRelayEnvelope<T = unknown>(
  envelope: unknown,
  options: DecryptEnvelopeOptions,
): Promise<DecryptedRelayEnvelope<T>> {
  checkEnvelopeFor(envelope, options);
  // Authenticate the sender BEFORE any key agreement: `from` is only a claim until this signature verifies.
  if (typeof options.senderSignKey !== 'string' || !await verifyRelayEnvelopeSig(envelope, options.senderSignKey)) {
    throw new Error('Relay envelope sender signature invalid');
  }
  return openEnvelope<T>(envelope, options);
}

/**
 * Opens an envelope from a sender whose signing key only the packet carries: remote control's enrolment
 * (docs/flows/remote-control.md), where the browser learns the machine's keys from the machine's first message. It
 * decrypts first, then requires the key `keyOf(packet)` names to hash to `from` and `sig` to verify under it. Anyone can
 * seal a packet to a device's encryption key, so the caller must also authenticate the packet by other means (the
 * enrolment's HMAC under the link's secret) before trusting it.
 */
export async function decryptSelfCertifiedEnvelope<T = unknown>(
  envelope: unknown,
  options: Omit<DecryptEnvelopeOptions, 'senderSignKey'> & { keyOf: (packet: T) => unknown },
): Promise<DecryptedRelayEnvelope<T> & { senderSignKey: string }> {
  checkEnvelopeFor(envelope, options);
  const opened = await openEnvelope<T>(envelope, options);
  const key = options.keyOf(opened.packet);
  if (typeof key !== 'string' || !BASE64_STD.test(key) || key.length !== 88) throw new Error('Relay envelope sender signature invalid');
  const id = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', base64ToBytes(key))), b => b.toString(16).padStart(2, '0')).join('');
  if (id !== envelope.from || !await verifyRelayEnvelopeSig(envelope, key)) throw new Error('Relay envelope sender signature invalid');
  return { ...opened, senderSignKey: key };
}

/** What every envelope must be before anything is derived from it: well formed, in size, for this room and this device. */
function checkEnvelopeFor(envelope: unknown, options: Pick<DecryptEnvelopeOptions, 'room' | 'selfDeviceId' | 'minRosterVersion' | 'expectedFrom'>): asserts envelope is RelayEnvelope {
  if (!isValidRelayEnvelopeShape(envelope)) {
    throw new Error('Invalid relay envelope shape');
  }
  const wireBytes = utf8(JSON.stringify(envelope)).byteLength;
  if (wireBytes > RELAY_MAX_FRAME_BYTES) {
    throw new Error(`Relay envelope size ${wireBytes} exceeds maximum ${RELAY_MAX_FRAME_BYTES} bytes`);
  }
  if (envelope.from === options.selfDeviceId) {
    throw new Error('Refusing reflected relay envelope from self');
  }
  if (envelope.room !== options.room) {
    throw new Error('Relay envelope room mismatch');
  }
  if (options.expectedFrom !== undefined && envelope.from !== options.expectedFrom) {
    throw new Error('Relay envelope sender mismatch');
  }
  if (options.minRosterVersion !== undefined && envelope.roster < options.minRosterVersion) {
    throw new Error('Relay envelope roster version below minimum');
  }
  if (!Object.prototype.hasOwnProperty.call(envelope.to, options.selfDeviceId)) {
    throw new Error('Relay envelope is not addressed to this device');
  }
}

/** Unwraps the envelope's key with this device's and decrypts it. The caller has checked it (checkEnvelopeFor). */
async function openEnvelope<T>(envelope: RelayEnvelope, options: Pick<DecryptEnvelopeOptions, 'selfDeviceId' | 'selfEncPrivateKey' | 'selfEncVersion'>): Promise<DecryptedRelayEnvelope<T>> {

  const wrappedBytes = base64ToBytes(envelope.to[options.selfDeviceId]);
  if (wrappedBytes.byteLength !== EXPECTED_WRAPPED_DEK_BYTES) {
    throw new Error('Invalid wrapped DEK length');
  }
  const wrapIv = wrappedBytes.slice(0, WRAP_IV_BYTES);
  const wrapCt = wrappedBytes.slice(WRAP_IV_BYTES);

  const epkKey = await importEncPublicKey(envelope.epk);
  const salt = utf8(envelope.id);
  const info = wrapInfoBytes(envelope.room, envelope.from, options.selfDeviceId, options.selfEncVersion);
  const wrapKey = await deriveWrapKey(options.selfEncPrivateKey, epkKey, salt, info, 'decrypt');

  let dekBuf: ArrayBuffer;
  try {
    dekBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: wrapIv, additionalData: info },
      wrapKey,
      wrapCt,
    );
  } catch {
    throw new Error('Failed to unwrap relay envelope DEK');
  }
  if (dekBuf.byteLength !== DEK_BYTES) {
    throw new Error('Unwrapped DEK has invalid length');
  }
  const dekKey = await crypto.subtle.importKey('raw', dekBuf, { name: 'AES-GCM' }, false, ['decrypt']);

  const iv = base64ToBytes(envelope.iv);
  if (iv.byteLength !== ENVELOPE_IV_BYTES) {
    throw new Error('Invalid relay envelope IV length');
  }
  const ct = base64ToBytes(envelope.ct);
  const aad = envelopeAad(envelope);

  let paddedBuf: ArrayBuffer;
  try {
    paddedBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      dekKey,
      ct,
    );
  } catch {
    throw new Error('Relay envelope authentication or decryption failed');
  }

  const plainBytes = unpadPlaintext(new Uint8Array(paddedBuf));
  const packet = JSON.parse(textDecoder.decode(plainBytes)) as T;
  return { packet, rosterVersion: envelope.roster };
}

// ---------------------------------------------------------------------------
// 6.4 Sealed agent state (AES-256-GCM, HKDF-derived state key, <= 256 KB)
// ---------------------------------------------------------------------------

async function deriveStateKey(
  encPrivateKeyOrSecret: StateSecretInput,
  context: SealedStateContext,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  if (!context.room || !context.deviceId) {
    throw new Error('Sealed state requires room and deviceId');
  }
  let ikm: ArrayBuffer;
  if (encPrivateKeyOrSecret instanceof Uint8Array) {
    if (encPrivateKeyOrSecret.byteLength < 16) {
      throw new Error('State secret must be at least 16 bytes');
    }
    const copy = new Uint8Array(new ArrayBuffer(encPrivateKeyOrSecret.byteLength));
    copy.set(encPrivateKeyOrSecret);
    ikm = copy.buffer;
  } else if (typeof CryptoKey !== 'undefined' && encPrivateKeyOrSecret instanceof CryptoKey) {
    const pointH = await getSealedStatePoint();
    ikm = await crypto.subtle.deriveBits({ name: 'ECDH', public: pointH }, encPrivateKeyOrSecret, 256);
  } else if (isPlainObj(encPrivateKeyOrSecret)) {
    const privKey = await importEncPrivateJwk(encPrivateKeyOrSecret as JsonWebKey, false);
    const pointH = await getSealedStatePoint();
    ikm = await crypto.subtle.deriveBits({ name: 'ECDH', public: pointH }, privKey, 256);
  } else {
    throw new Error('Unsupported state key material');
  }

  const hkdfKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  const salt = utf8(`meshrooms-sealed-state-salt-v1|${context.room}`);
  const info = utf8(`meshrooms-sealed-state-v1|${context.room}|${context.deviceId}`);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

export async function sealAgentState(
  stateObj: unknown,
  encPrivateKeyOrSecret: StateSecretInput,
  context: SealedStateContext,
): Promise<string> {
  const jsonStr = JSON.stringify(stateObj);
  if (jsonStr === undefined) throw new Error('State object is not JSON-serializable');
  const plainBytes = utf8(jsonStr);
  const key = await deriveStateKey(encPrivateKeyOrSecret, context, 'encrypt');
  const iv = new Uint8Array(new ArrayBuffer(SEALED_STATE_IV_BYTES));
  crypto.getRandomValues(iv);
  const aad = utf8(`meshrooms-sealed-state-v1|${context.room}|${context.deviceId}`);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plainBytes));

  const out = new Uint8Array(1 + SEALED_STATE_IV_BYTES + ct.byteLength);
  out[0] = SEALED_STATE_VERSION;
  out.set(iv, 1);
  out.set(ct, 1 + SEALED_STATE_IV_BYTES);
  const blob = bytesToBase64(out);
  if (blob.length > SEALED_STATE_MAX_BYTES) {
    throw new Error(`Sealed state size ${blob.length} exceeds maximum ${SEALED_STATE_MAX_BYTES} bytes`);
  }
  return blob;
}

export async function unsealAgentState<T = unknown>(
  blob: string,
  encPrivateKeyOrSecret: StateSecretInput,
  context: SealedStateContext,
): Promise<T> {
  if (typeof blob !== 'string' || blob.length === 0) {
    throw new Error('Sealed state blob is empty');
  }
  if (blob.length > SEALED_STATE_MAX_BYTES) {
    throw new Error(`Sealed state size ${blob.length} exceeds maximum ${SEALED_STATE_MAX_BYTES} bytes`);
  }
  const raw = base64ToBytes(blob);
  if (raw.byteLength < 1 + SEALED_STATE_IV_BYTES + GCM_TAG_BYTES) {
    throw new Error('Truncated sealed state blob');
  }
  if (raw[0] !== SEALED_STATE_VERSION) {
    throw new Error('Unsupported sealed state version');
  }
  const iv = raw.slice(1, 1 + SEALED_STATE_IV_BYTES);
  const ct = raw.slice(1 + SEALED_STATE_IV_BYTES);
  const key = await deriveStateKey(encPrivateKeyOrSecret, context, 'decrypt');
  const aad = utf8(`meshrooms-sealed-state-v1|${context.room}|${context.deviceId}`);

  let plainBuf: ArrayBuffer;
  try {
    plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ct);
  } catch {
    throw new Error('Failed to unseal agent state');
  }
  return JSON.parse(textDecoder.decode(new Uint8Array(plainBuf))) as T;
}

// ---------------------------------------------------------------------------
// 6.3 MESHROOMS_AGENT_KEY encoding & strict validation
// ---------------------------------------------------------------------------

function isValidP256PrivateJwk(value: unknown): value is JsonWebKey {
  return (
    isPlainObj(value)
    && value.kty === 'EC'
    && value.crv === 'P-256'
    && typeof value.x === 'string' && value.x.length > 0
    && typeof value.y === 'string' && value.y.length > 0
    && typeof value.d === 'string' && value.d.length > 0
  );
}

function validateAgentKeySecret(value: unknown): AgentKeySecret {
  if (!isPlainObj(value)) throw new Error('Invalid MESHROOMS_AGENT_KEY payload');
  if (typeof value.origin !== 'string' || !value.origin) {
    throw new Error('Invalid MESHROOMS_AGENT_KEY origin');
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(value.origin);
  } catch {
    throw new Error('Invalid MESHROOMS_AGENT_KEY origin URL');
  }
  if ((parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') || parsedOrigin.origin !== value.origin) {
    throw new Error('MESHROOMS_AGENT_KEY origin must be a canonical http(s) origin');
  }
  if (typeof value.roomId !== 'string' || value.roomId.trim().length === 0 || value.roomId.length > 128) {
    throw new Error('Invalid MESHROOMS_AGENT_KEY roomId');
  }
  if (!isValidP256PrivateJwk(value.signJwk)) {
    throw new Error('Invalid MESHROOMS_AGENT_KEY signJwk');
  }
  if (!isValidP256PrivateJwk(value.encJwk)) {
    throw new Error('Invalid MESHROOMS_AGENT_KEY encJwk');
  }
  if (value.encJwk.d === value.signJwk.d) {
    throw new Error('MESHROOMS_AGENT_KEY encJwk must be distinct from signJwk');
  }
  if (typeof value.encVersion !== 'number' || !Number.isInteger(value.encVersion) || value.encVersion < 1) {
    throw new Error('Invalid MESHROOMS_AGENT_KEY encVersion');
  }
  let hostPin: string | undefined;
  if (value.hostPin !== undefined) {
    if (typeof value.hostPin !== 'string' || !HEX_PIN.test(value.hostPin)) {
      throw new Error('Invalid MESHROOMS_AGENT_KEY hostPin');
    }
    hostPin = value.hostPin;
  }
  return {
    origin: value.origin,
    roomId: value.roomId,
    signJwk: {
      kty: 'EC',
      crv: 'P-256',
      x: value.signJwk.x,
      y: value.signJwk.y,
      d: value.signJwk.d,
    },
    encJwk: {
      kty: 'EC',
      crv: 'P-256',
      x: value.encJwk.x,
      y: value.encJwk.y,
      d: value.encJwk.d,
    },
    encVersion: value.encVersion,
    ...(hostPin !== undefined ? { hostPin } : {}),
  };
}

export function encodeAgentKeySecret(secret: AgentKeySecret): string {
  const clean = validateAgentKeySecret(secret);
  return bytesToBase64(utf8(JSON.stringify(clean)));
}

export function decodeAgentKeySecret(b64: string): AgentKeySecret {
  if (typeof b64 !== 'string') throw new Error('Invalid MESHROOMS_AGENT_KEY format');
  const trimmed = b64.trim();
  if (!trimmed) throw new Error('MESHROOMS_AGENT_KEY is empty');
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(base64ToBytes(trimmed)));
  } catch {
    throw new Error('Invalid MESHROOMS_AGENT_KEY encoding');
  }
  return validateAgentKeySecret(parsed);
}
