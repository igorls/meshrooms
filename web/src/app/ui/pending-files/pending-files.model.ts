export type PendingFileStatus = 'uploading' | 'ready' | 'failed';

export interface PendingFileView {
  readonly key: string;
  readonly name: string;
  readonly size: number;
  readonly previewUrl?: string | null;
  readonly status: PendingFileStatus;
  readonly error?: string | null;
}
