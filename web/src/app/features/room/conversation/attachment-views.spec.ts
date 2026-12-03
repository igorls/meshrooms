import { describe, expect, it } from 'vitest';
import { buildAttachmentViews, type AttachmentRowCopy } from './attachment-views';
import type { AttachmentRef } from '@domain/browser/files';

const COPY: AttachmentRowCopy = {
  attachmentReceiving: 'Receiving · {pct}%',
  attachmentReceivingBytes: 'Receiving · {pct}% · {received} / {total}',
  attachmentFetching: 'Receiving…',
  attachmentDamaged: 'Damaged file',
  attachmentWaitingOffline: 'Waiting for sender',
  attachmentEvictedLocal: 'Removed locally',
  attachmentEvictedBrowser: 'Expired in browser',
};

function format(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ''));
}

function makeRef(overrides: Partial<AttachmentRef> = {}): AttachmentRef {
  return {
    id: 'att-1',
    name: 'report.pdf',
    type: 'application/pdf',
    size: 1_048_576,
    sha256: 'hash-1',
    ...overrides,
  };
}

describe('buildAttachmentViews', () => {
  it('returns ready item when url is present in files map', () => {
    const ref = makeRef();
    const views = buildAttachmentViews({
      attachments: [ref],
      files: {
        'hash-1': { url: 'blob:ready', type: 'application/pdf' },
      },
      evicted: new Set(),
      connectedCount: 1,
      isLocal: false,
      copy: COPY,
      format,
    });
    expect(views).toEqual([
      {
        ref,
        status: 'ready',
        displayKind: 'file',
        url: 'blob:ready',
      },
    ]);
  });

  it('computes determinate progress, byte counts, and formatted note while fetching', () => {
    const ref = makeRef({ size: 2000 });
    const views = buildAttachmentViews({
      attachments: [ref],
      files: {
        'hash-1': {
          type: 'application/pdf',
          transfer: { state: 'fetching', received: 1500, size: 2000 },
        },
      },
      evicted: new Set(),
      connectedCount: 1,
      isLocal: false,
      copy: COPY,
      format,
    });
    expect(views[0]).toMatchObject({
      status: 'fetching',
      displayKind: 'file',
      progress: 0.75,
      receivedBytes: 1500,
      totalBytes: 2000,
      active: true,
    });
    expect(views[0]?.note).toContain('75%');
  });

  it('marks zero-byte fetching as active indeterminate transfer', () => {
    const ref = makeRef({ type: 'image/png', name: 'shot.png' });
    const views = buildAttachmentViews({
      attachments: [ref],
      files: {
        'hash-1': {
          type: 'image/png',
          transfer: { state: 'fetching', received: 0, size: 1024 },
        },
      },
      evicted: new Set(),
      connectedCount: 1,
      isLocal: false,
      copy: COPY,
      format,
    });
    expect(views[0]).toMatchObject({
      status: 'fetching',
      displayKind: 'image',
      progress: undefined,
      receivedBytes: 0,
      totalBytes: 1024,
      active: true,
      note: 'Receiving…',
    });
  });

  it('distinguishes connected waiting from offline waiting, damaged, and evicted states', () => {
    const connected = buildAttachmentViews({
      attachments: [makeRef({ id: 'a', sha256: 'h-a' })],
      files: { 'h-a': { type: 'application/pdf', transfer: { state: 'waiting' } } },
      evicted: new Set(),
      connectedCount: 2,
      isLocal: false,
      copy: COPY,
      format,
    });
    expect(connected[0]).toMatchObject({ status: 'waiting', active: true, note: 'Receiving…' });

    const offline = buildAttachmentViews({
      attachments: [makeRef({ id: 'b', sha256: 'h-b' })],
      files: { 'h-b': { type: 'application/pdf', transfer: { state: 'waiting' } } },
      evicted: new Set(),
      connectedCount: 0,
      isLocal: false,
      copy: COPY,
      format,
    });
    expect(offline[0]).toMatchObject({ status: 'waiting', active: false, note: 'Waiting for sender' });

    const damaged = buildAttachmentViews({
      attachments: [makeRef({ id: 'c', sha256: 'h-c' })],
      files: { 'h-c': { type: 'application/pdf', transfer: { state: 'damaged' } } },
      evicted: new Set(),
      connectedCount: 1,
      isLocal: false,
      copy: COPY,
      format,
    });
    expect(damaged[0]).toMatchObject({ status: 'damaged', active: false, note: 'Damaged file' });

    const evicted = buildAttachmentViews({
      attachments: [makeRef({ id: 'd', sha256: 'h-d' })],
      files: {},
      evicted: new Set(['h-d']),
      connectedCount: 1,
      isLocal: true,
      copy: COPY,
      format,
    });
    expect(evicted[0]).toMatchObject({ status: 'unavailable', note: 'Removed locally' });
  });
});
