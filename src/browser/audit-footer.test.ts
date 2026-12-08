import { expect, test } from 'bun:test';
import { auditFooterToSign } from './audit-footer';
import { buildAuditTrail, exportAuditJsonl } from './audit-trail';
import { encode } from './protocol';

const roomId = crypto.randomUUID(), device = 'd'.repeat(64);

test('the footer an audit export asks to sign is accepted as it is', async () => {
  const trail = await buildAuditTrail({ roomId, members: [], rosterHistory: [] });
  let asked: unknown;
  const exported = await exportAuditJsonl(trail, {
    exportedAt: 1_700_000_100_000, exporterDeviceId: device,
    sign: async value => { asked = value; const footer = auditFooterToSign(value, roomId, device); if (!footer) throw new Error('refused'); return 'sig'; },
  });
  expect(exported.signed).toBe(true);
  // What gets signed is byte for byte what the export carries, so the export still verifies.
  expect(encode(auditFooterToSign(asked, roomId, device))).toEqual(encode(asked));
});

test('nothing but this room\u2019s footer by this device is signed', () => {
  const footer = { type: 'footer' as const, v: 1 as const, roomId, eventCount: 2, chainHash: 'a'.repeat(64), exportedAt: 1_700_000_000_000, exporterDeviceId: device };
  expect(auditFooterToSign(footer, roomId, device)).toEqual(footer);
  // A record a peer would trust, signed by this device, is never produced here.
  const message = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: device, memberId: crypto.randomUUID(), at: 1, text: 'hi' };
  expect(auditFooterToSign(message, roomId, device)).toBeUndefined();
  expect(auditFooterToSign({ ...footer, text: 'smuggled' }, roomId, device)).toBeUndefined();
  expect(auditFooterToSign({ ...footer, roomId: crypto.randomUUID() }, roomId, device)).toBeUndefined();
  expect(auditFooterToSign({ ...footer, exporterDeviceId: 'e'.repeat(64) }, roomId, device)).toBeUndefined();
  expect(auditFooterToSign({ ...footer, chainHash: 'not a hash' }, roomId, device)).toBeUndefined();
  expect(auditFooterToSign({ ...footer, eventCount: -1 }, roomId, device)).toBeUndefined();
  expect(auditFooterToSign({ ...footer, v: 2 }, roomId, device)).toBeUndefined();
  expect(auditFooterToSign('a string', roomId, device)).toBeUndefined();
  expect(auditFooterToSign([footer], roomId, device)).toBeUndefined();
});
