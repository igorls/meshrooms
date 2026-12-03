/**
 * Pure Binary Live-Lane Frame & Payload Layout (`src/browser/canvas/live-frame.ts`).
 *
 * Implements `internal/docs/design/canvas/02-live-lane-and-transport.md` §2.1–2.2:
 * - Zero crypto imports and zero Node/DOM-only dependencies — safe for the renderer worker
 *   under strict `render/` import bans.
 * - Fixed 60-byte (32-byte payload bucket) or 124-byte (96-byte payload bucket) SFrame-style frames:
 *     [0]      u8    version = 0x01
 *     [1]      u8    flags   = bit 0: bucket (0 => 32B, 1 => 96B); bits 1..7: 0
 *     [2..4)   u16   keyId   (big-endian)
 *     [4..8)   4B    tag     (first 4 bytes of SHA-256(session))
 *     [8..12)  u32   ctr     (big-endian per-session monotonic counter)
 *     [12..12+N)     ct      (N = 32 or 96)
 *     [12+N..28+N)   gcm tag (16 bytes)
 * - Payload layout (zero-padded to 32 or 96 bytes):
 *     [0]      u8    sections (bit 0 cursor, 1 viewport, 2 selection, 3 drag, 4 editing, 5 heartbeat, 6 bye)
 *     [1]      u8    state    (bits 0-1 activity, bits 2-3 pointer, bit 4 followingAllowed, bit 5 pointerDown)
 *     [2..4)   u16   t        (sender clock ms mod 65536)
 *     cursor:     8 B (x f32, y f32 relative to session origin)
 *     viewport:  12 B (cx f32, cy f32, zoom u16 * 1000, w u16, h u16) — ONLY when followingAllowed & to followers!
 *     selection: 1+ B (count u8; <=8 => count*6B shortIds; 255 => 4*f32 bounds)
 *     drag:       9 B (kind u8, a f32, b f32)
 *     editing:    6 B (object shortId)
 */

export const LIVE_FRAME_VERSION = 0x01 as const;
export const LIVE_FRAME_HEADER_BYTES = 12;
export const LIVE_FRAME_GCM_TAG_BYTES = 16;
export const LIVE_PAYLOAD_SMALL_BYTES = 32;
export const LIVE_PAYLOAD_LARGE_BYTES = 96;
export const LIVE_FRAME_SMALL_BYTES = LIVE_FRAME_HEADER_BYTES + LIVE_PAYLOAD_SMALL_BYTES + LIVE_FRAME_GCM_TAG_BYTES; // 60
export const LIVE_FRAME_LARGE_BYTES = LIVE_FRAME_HEADER_BYTES + LIVE_PAYLOAD_LARGE_BYTES + LIVE_FRAME_GCM_TAG_BYTES; // 124
export const LIVE_SHORT_ID_BYTES = 6;
export const LIVE_MAX_SELECTION_IDS = 8;
export const LIVE_SELECTION_BOUNDS_SENTINEL = 255;

export const LiveSectionBit = {
  Cursor: 1 << 0,
  Viewport: 1 << 1,
  Selection: 1 << 2,
  Drag: 1 << 3,
  Editing: 1 << 4,
  Heartbeat: 1 << 5,
  Bye: 1 << 6,
} as const;

export const LiveActivity = {
  Active: 0,
  Idle: 1,
  Away: 2,
} as const;
export type LiveActivityValue = (typeof LiveActivity)[keyof typeof LiveActivity];

export const LivePointerKind = {
  None: 0,
  Mouse: 1,
  Pen: 2,
  Touch: 3,
} as const;
export type LivePointerKindValue = (typeof LivePointerKind)[keyof typeof LivePointerKind];

export const LiveDragKind = {
  Translate: 0,
  Resize: 1,
  ConnectorEnd: 2,
} as const;
export type LiveDragKindValue = (typeof LiveDragKind)[keyof typeof LiveDragKind];

export type LiveFrameHeader = {
  version: typeof LIVE_FRAME_VERSION;
  flags: number;
  bucket: 'small' | 'large';
  payloadBytes: 32 | 96;
  keyId: number;
  /** 4-byte session tag as uint32 big-endian. */
  tagU32: number;
  ctr: number;
};

export type LivePayloadCursor = {
  /** Relative to session origin (f32). */
  x: number;
  y: number;
};

export type LivePayloadViewport = {
  cx: number;
  cy: number;
  /** Zoom factor (encoded as uint16 = Math.round(zoom * 1000), clamped 0.001..65.535). */
  zoom: number;
  /** Viewport CSS pixel width (uint16). */
  w: number;
  /** Viewport CSS pixel height (uint16). */
  h: number;
};

export type LivePayloadSelection =
  | { kind: 'ids'; ids: Uint8Array[] }
  | { kind: 'bounds'; minX: number; minY: number; maxX: number; maxY: number };

export type LivePayloadDrag = {
  kind: LiveDragKindValue;
  a: number;
  b: number;
};

export type LivePayload = {
  activity: LiveActivityValue;
  pointer: LivePointerKindValue;
  followingAllowed: boolean;
  pointerDown: boolean;
  /** Sender clock ms mod 65536, for interpolation only. */
  t: number;
  cursor?: LivePayloadCursor;
  viewport?: LivePayloadViewport;
  selection?: LivePayloadSelection;
  drag?: LivePayloadDrag;
  /** 6-byte object short ID. */
  editing?: Uint8Array;
  heartbeat?: boolean;
  bye?: boolean;
};

/** Converts a UUID string (e.g. `550e8400-e29b-41d4-...`) to its 6-byte short ID (`01` §3.3). */
export function uuidToShortId(uuid: string): Uint8Array<ArrayBuffer> {
  const hex = uuid.replace(/-/g, '').toLowerCase();
  if (hex.length < 12 || !/^[a-f0-9]+$/.test(hex)) {
    throw new Error(`Invalid UUID for short ID: "${uuid}"`);
  }
  const out = new Uint8Array(new ArrayBuffer(LIVE_SHORT_ID_BYTES));
  for (let i = 0; i < LIVE_SHORT_ID_BYTES; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Formats a 6-byte short ID to 12 lowercase hex chars. */
export function shortIdToHex(shortId: Uint8Array): string {
  if (shortId.byteLength !== LIVE_SHORT_ID_BYTES) {
    throw new Error(`Expected ${LIVE_SHORT_ID_BYTES}-byte short ID.`);
  }
  let out = '';
  for (let i = 0; i < LIVE_SHORT_ID_BYTES; i++) {
    out += shortId[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/** Converts a 4-byte tag into an unsigned 32-bit integer (big-endian). */
export function tagBytesToU32(tag: Uint8Array): number {
  if (tag.byteLength < 4) throw new Error('Expected at least 4 bytes for session tag.');
  return (((tag[0]! << 24) | (tag[1]! << 16) | (tag[2]! << 8) | tag[3]!) >>> 0);
}

/**
 * Zero-allocation header parser for a raw 60- or 124-byte live frame (`02` §2.1).
 * Returns `null` if frame length, version, or reserved flag bits are invalid.
 */
export function parseLiveFrameHeader(frame: Uint8Array): LiveFrameHeader | null {
  const len = frame.byteLength;
  if (len !== LIVE_FRAME_SMALL_BYTES && len !== LIVE_FRAME_LARGE_BYTES) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const version = view.getUint8(0);
  if (version !== LIVE_FRAME_VERSION) return null;
  const flags = view.getUint8(1);
  if ((flags & 0xfe) !== 0) return null; // bits 1..7 MUST be 0
  const isLarge = (flags & 0x01) === 1;
  const payloadBytes: 32 | 96 = isLarge ? 96 : 32;
  const expectedLen = LIVE_FRAME_HEADER_BYTES + payloadBytes + LIVE_FRAME_GCM_TAG_BYTES;
  if (len !== expectedLen) return null;
  const keyId = view.getUint16(2, false);
  const tagU32 = view.getUint32(4, false);
  const ctr = view.getUint32(8, false);
  return {
    version: LIVE_FRAME_VERSION,
    flags,
    bucket: isLarge ? 'large' : 'small',
    payloadBytes,
    keyId,
    tagU32,
    ctr,
  };
}

/**
 * Encodes a `LivePayload` into a zero-padded 32-byte or 96-byte bucket (`02` §2.2).
 *
 * Enforces `02` §2.2 & §3.3:
 * - If `forFollower` is false OR `payload.followingAllowed` is false, any `viewport` section
 *   is strictly omitted so non-followers never receive viewport coordinates.
 */
export function encodeLivePayload(
  payload: LivePayload,
  options?: { forFollower?: boolean },
): { bytes: Uint8Array<ArrayBuffer>; bucket: 'small' | 'large' } {
  const allowViewport = Boolean(options?.forFollower && payload.followingAllowed && payload.viewport);

  let sections = 0;
  let size = 4; // [0] sections, [1] state, [2..4) t
  if (payload.cursor) {
    sections |= LiveSectionBit.Cursor;
    size += 8;
  }
  if (allowViewport && payload.viewport) {
    sections |= LiveSectionBit.Viewport;
    size += 14; // cx(4) + cy(4) + zoom(2) + w(2) + h(2)
  }
  if (payload.selection) {
    sections |= LiveSectionBit.Selection;
    if (payload.selection.kind === 'ids') {
      const count = Math.min(LIVE_MAX_SELECTION_IDS, payload.selection.ids.length);
      size += 1 + count * LIVE_SHORT_ID_BYTES;
    } else {
      size += 1 + 16;
    }
  }
  if (payload.drag) {
    sections |= LiveSectionBit.Drag;
    size += 9;
  }
  if (payload.editing) {
    if (payload.editing.byteLength !== LIVE_SHORT_ID_BYTES) {
      throw new Error(`editing shortId must be ${LIVE_SHORT_ID_BYTES} bytes.`);
    }
    sections |= LiveSectionBit.Editing;
    size += LIVE_SHORT_ID_BYTES;
  }
  if (payload.heartbeat) sections |= LiveSectionBit.Heartbeat;
  if (payload.bye) sections |= LiveSectionBit.Bye;

  const bucket: 'small' | 'large' = size <= LIVE_PAYLOAD_SMALL_BYTES ? 'small' : 'large';
  const totalBytes = bucket === 'small' ? LIVE_PAYLOAD_SMALL_BYTES : LIVE_PAYLOAD_LARGE_BYTES;
  if (size > totalBytes) {
    throw new Error(`Live payload (${size} B) exceeds ${totalBytes}-byte bucket.`);
  }

  const out = new Uint8Array(new ArrayBuffer(totalBytes));
  const view = new DataView(out.buffer);
  const state =
    (payload.activity & 0x03)
    | ((payload.pointer & 0x03) << 2)
    | (payload.followingAllowed ? 1 << 4 : 0)
    | (payload.pointerDown ? 1 << 5 : 0);

  view.setUint8(0, sections);
  view.setUint8(1, state);
  view.setUint16(2, ((payload.t | 0) & 0xffff) >>> 0, false);

  let offset = 4;
  if (payload.cursor) {
    view.setFloat32(offset, payload.cursor.x, false);
    view.setFloat32(offset + 4, payload.cursor.y, false);
    offset += 8;
  }
  if (allowViewport && payload.viewport) {
    view.setFloat32(offset, payload.viewport.cx, false);
    view.setFloat32(offset + 4, payload.viewport.cy, false);
    const zoomU16 = Math.max(1, Math.min(0xffff, Math.round(payload.viewport.zoom * 1000)));
    view.setUint16(offset + 8, zoomU16, false);
    view.setUint16(offset + 10, Math.max(0, Math.min(0xffff, Math.round(payload.viewport.w))), false);
    view.setUint16(offset + 12, Math.max(0, Math.min(0xffff, Math.round(payload.viewport.h))), false);
    offset += 14;
  }
  if (payload.selection) {
    if (payload.selection.kind === 'ids') {
      const count = Math.min(LIVE_MAX_SELECTION_IDS, payload.selection.ids.length);
      view.setUint8(offset++, count);
      for (let i = 0; i < count; i++) {
        const idBytes = payload.selection.ids[i]!;
        if (idBytes.byteLength !== LIVE_SHORT_ID_BYTES) {
          throw new Error(`Selection shortId[${i}] must be ${LIVE_SHORT_ID_BYTES} bytes.`);
        }
        out.set(idBytes, offset);
        offset += LIVE_SHORT_ID_BYTES;
      }
    } else {
      view.setUint8(offset++, LIVE_SELECTION_BOUNDS_SENTINEL);
      view.setFloat32(offset, payload.selection.minX, false);
      view.setFloat32(offset + 4, payload.selection.minY, false);
      view.setFloat32(offset + 8, payload.selection.maxX, false);
      view.setFloat32(offset + 12, payload.selection.maxY, false);
      offset += 16;
    }
  }
  if (payload.drag) {
    view.setUint8(offset++, payload.drag.kind & 0xff);
    view.setFloat32(offset, payload.drag.a, false);
    view.setFloat32(offset + 4, payload.drag.b, false);
    offset += 8;
  }
  if (payload.editing) {
    out.set(payload.editing, offset);
    offset += LIVE_SHORT_ID_BYTES;
  }

  return { bytes: out, bucket };
}

/**
 * Decodes a 32- or 96-byte decrypted live payload (`02` §2.2).
 * Returns `null` if truncated, malformed, or if a viewport section is present while `followingAllowed` (state bit 4) is clear.
 */
export function decodeLivePayload(bytes: Uint8Array): LivePayload | null {
  const len = bytes.byteLength;
  if (len !== LIVE_PAYLOAD_SMALL_BYTES && len !== LIVE_PAYLOAD_LARGE_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  const sections = view.getUint8(0);
  if ((sections & 0x80) !== 0) return null; // bit 7 reserved
  const state = view.getUint8(1);
  const activityNum = state & 0x03;
  if (activityNum > LiveActivity.Away) return null;
  const pointerNum = (state >> 2) & 0x03;
  const followingAllowed = ((state >> 4) & 1) === 1;
  const pointerDown = ((state >> 5) & 1) === 1;
  const t = view.getUint16(2, false);

  let offset = 4;
  let cursor: LivePayloadCursor | undefined;
  let viewport: LivePayloadViewport | undefined;
  let selection: LivePayloadSelection | undefined;
  let drag: LivePayloadDrag | undefined;
  let editing: Uint8Array | undefined;

  if ((sections & LiveSectionBit.Cursor) !== 0) {
    if (offset + 8 > len) return null;
    const x = view.getFloat32(offset, false);
    const y = view.getFloat32(offset + 4, false);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    cursor = { x, y };
    offset += 8;
  }
  if ((sections & LiveSectionBit.Viewport) !== 0) {
    // Enforce `02` §2.2: viewport MUST NOT be accepted when state bit 4 (followingAllowed) is clear.
    if (!followingAllowed) return null;
    if (offset + 14 > len) return null;
    const cx = view.getFloat32(offset, false);
    const cy = view.getFloat32(offset + 4, false);
    const zoom = view.getUint16(offset + 8, false) / 1000;
    const w = view.getUint16(offset + 10, false);
    const h = view.getUint16(offset + 12, false);
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || zoom <= 0) return null;
    viewport = { cx, cy, zoom, w, h };
    offset += 14;
  }
  if ((sections & LiveSectionBit.Selection) !== 0) {
    if (offset + 1 > len) return null;
    const count = view.getUint8(offset++);
    if (count === LIVE_SELECTION_BOUNDS_SENTINEL) {
      if (offset + 16 > len) return null;
      const minX = view.getFloat32(offset, false);
      const minY = view.getFloat32(offset + 4, false);
      const maxX = view.getFloat32(offset + 8, false);
      const maxY = view.getFloat32(offset + 12, false);
      if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
        return null;
      }
      selection = { kind: 'bounds', minX, minY, maxX, maxY };
      offset += 16;
    } else if (count <= LIVE_MAX_SELECTION_IDS) {
      if (offset + count * LIVE_SHORT_ID_BYTES > len) return null;
      const ids: Uint8Array[] = [];
      for (let i = 0; i < count; i++) {
        ids.push(bytes.slice(offset, offset + LIVE_SHORT_ID_BYTES));
        offset += LIVE_SHORT_ID_BYTES;
      }
      selection = { kind: 'ids', ids };
    } else {
      return null;
    }
  }
  if ((sections & LiveSectionBit.Drag) !== 0) {
    if (offset + 9 > len) return null;
    const kindNum = view.getUint8(offset++);
    if (kindNum > LiveDragKind.ConnectorEnd) return null;
    const a = view.getFloat32(offset, false);
    const b = view.getFloat32(offset + 4, false);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    drag = { kind: kindNum as LiveDragKindValue, a, b };
    offset += 8;
  }
  if ((sections & LiveSectionBit.Editing) !== 0) {
    if (offset + LIVE_SHORT_ID_BYTES > len) return null;
    editing = bytes.slice(offset, offset + LIVE_SHORT_ID_BYTES);
    offset += LIVE_SHORT_ID_BYTES;
  }

  return {
    activity: activityNum as LiveActivityValue,
    pointer: pointerNum as LivePointerKindValue,
    followingAllowed,
    pointerDown,
    t,
    ...(cursor ? { cursor } : {}),
    ...(viewport ? { viewport } : {}),
    ...(selection ? { selection } : {}),
    ...(drag ? { drag } : {}),
    ...(editing ? { editing } : {}),
    ...((sections & LiveSectionBit.Heartbeat) !== 0 ? { heartbeat: true } : {}),
    ...((sections & LiveSectionBit.Bye) !== 0 ? { bye: true } : {}),
  };
}
