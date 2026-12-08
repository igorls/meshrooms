import { canonicalize } from './relay-crypto';

/** The footer of an audit export (audit-trail.ts exportAuditJsonl), the only thing a room's audit signing signs. */
export type AuditFooter = { type: 'footer'; v: 1; roomId: string; eventCount: number; chainHash: string; exportedAt: number; exporterDeviceId: string };

const FOOTER_KEYS = new Set(['type', 'v', 'roomId', 'eventCount', 'chainHash', 'exportedAt', 'exporterDeviceId']);

/**
 * `value` rebuilt as this room's audit export footer by this device, or undefined if it is anything else. Signing for
 * an audit export goes through here, so a caller that can ask for one (another tab, the page) gets this device's
 * signature over an export footer and never over a message, a decision, a roster or any other signed record. The
 * local agent's audit-sign endpoint applies the same rule.
 */
export function auditFooterToSign(value: unknown, roomId: string, deviceId: string): AuditFooter | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>, keys = Object.keys(v);
  if (keys.length !== FOOTER_KEYS.size || !keys.every(k => FOOTER_KEYS.has(k))) return undefined;
  if (v.type !== 'footer' || v.v !== 1 || v.roomId !== roomId || v.exporterDeviceId !== deviceId) return undefined;
  if (typeof v.eventCount !== 'number' || !Number.isSafeInteger(v.eventCount) || v.eventCount < 0) return undefined;
  if (typeof v.chainHash !== 'string' || !/^[a-f0-9]{64}$/.test(v.chainHash)) return undefined;
  if (typeof v.exportedAt !== 'number' || !Number.isSafeInteger(v.exportedAt) || v.exportedAt <= 0) return undefined;
  return canonicalize({ type: 'footer', v: 1, roomId, eventCount: v.eventCount, chainHash: v.chainHash, exportedAt: v.exportedAt, exporterDeviceId: deviceId });
}
