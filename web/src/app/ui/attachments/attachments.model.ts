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
}
