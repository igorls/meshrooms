import { formatBytes } from '@domain/browser/attachments-view';
import { IMAGE_TYPES, displayKind, type AttachmentRef } from '@domain/browser/files';
import type { FilesDelta } from '../../../data-plane/protocol.model';
import type { AttachmentView } from '../../../ui/attachments/attachments.model';

export interface AttachmentRowCopy {
  readonly attachmentReceiving: string;
  readonly attachmentReceivingBytes: string;
  readonly attachmentFetching: string;
  readonly attachmentDamaged: string;
  readonly attachmentWaitingOffline: string;
  readonly attachmentEvictedLocal: string;
  readonly attachmentEvictedBrowser: string;
}

export interface BuildAttachmentViewsInput {
  readonly attachments: readonly AttachmentRef[];
  readonly files: FilesDelta['files'];
  readonly evicted: ReadonlySet<string>;
  readonly connectedCount: number;
  readonly isLocal: boolean;
  readonly copy: AttachmentRowCopy;
  readonly format: (template: string, params: Record<string, string | number>) => string;
}

/**
 * Maps raw message attachments and live `FileTransfers` state into structured `AttachmentView` items
 * carrying determinate `progress`, `receivedBytes`, `totalBytes`, and `active` flags.
 */
export function buildAttachmentViews(input: BuildAttachmentViewsInput): readonly AttachmentView[] {
  const { attachments, files, evicted, connectedCount, isLocal, copy, format } = input;
  if (attachments.length === 0) return [];

  return attachments.map(ref => {
    const view = Object.hasOwn(files, ref.sha256) ? files[ref.sha256] : undefined;
    const isImg = IMAGE_TYPES.includes(ref.type);
    if (view?.url) {
      return {
        ref,
        status: 'ready',
        displayKind: displayKind(ref, view.type),
        url: view.url,
      };
    }

    const transfer = view?.transfer;
    if (transfer?.state === 'fetching') {
      const totalBytes = transfer.size > 0 ? transfer.size : ref.size;
      const receivedBytes = Math.max(0, transfer.received);
      const progress = receivedBytes > 0 && totalBytes > 0 ? Math.min(1, receivedBytes / totalBytes) : undefined;
      const pct = totalBytes > 0 ? Math.min(100, Math.floor((receivedBytes * 100) / totalBytes)) : 0;
      const note =
        receivedBytes > 0
          ? totalBytes > 0
            ? format(copy.attachmentReceivingBytes, {
                pct,
                received: formatBytes(receivedBytes),
                total: formatBytes(totalBytes),
              })
            : format(copy.attachmentReceiving, { pct })
          : copy.attachmentFetching;
      return {
        ref,
        status: 'fetching',
        displayKind: isImg ? 'image' : 'file',
        note,
        progress,
        receivedBytes,
        totalBytes,
        active: true,
      };
    }

    if (transfer?.state === 'damaged') {
      return {
        ref,
        status: 'damaged',
        displayKind: isImg ? 'image' : 'file',
        note: copy.attachmentDamaged,
        active: false,
      };
    }

    if (transfer?.state === 'waiting') {
      const active = connectedCount > 0;
      return {
        ref,
        status: 'waiting',
        displayKind: isImg ? 'image' : 'file',
        note: active ? copy.attachmentFetching : copy.attachmentWaitingOffline,
        active,
      };
    }

    if (evicted.has(ref.sha256)) {
      return {
        ref,
        status: 'unavailable',
        displayKind: isImg ? 'image' : 'file',
        note: isLocal ? copy.attachmentEvictedLocal : copy.attachmentEvictedBrowser,
        active: false,
      };
    }

    return {
      ref,
      status: 'on-demand',
      displayKind: isImg ? 'image' : 'file',
    };
  });
}
