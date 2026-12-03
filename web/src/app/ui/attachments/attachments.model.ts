import type { AttachmentRef } from '@domain/browser/files';

export type AttachmentStatus =
  | 'ready'
  | 'fetching'
  | 'waiting'
  | 'on-demand'
  | 'damaged'
  | 'unavailable';

export interface AttachmentView {
  readonly ref: AttachmentRef;
  readonly status: AttachmentStatus;
  readonly displayKind?: 'image' | 'file';
  readonly blob?: Blob | null;
  readonly url?: string | null;
  readonly note?: string | null;
  /** Normalized 0..1 progress while actively receiving determinate bytes (`received > 0 && total > 0`). */
  readonly progress?: number;
  /** Bytes received so far during an active transfer. */
  readonly receivedBytes?: number;
  /** Total expected bytes for the attachment (defaults to `ref.size` when omitted). */
  readonly totalBytes?: number;
  /** True when actively fetching or connected-waiting; false when offline-waiting. */
  readonly active?: boolean;
}
