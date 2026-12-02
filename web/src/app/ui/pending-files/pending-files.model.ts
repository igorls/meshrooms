export type PendingFileStatus = 'uploading' | 'ready' | 'failed';

export interface PendingFileView {
  readonly key: string;
  readonly name: string;
  readonly size: number;
  readonly previewUrl?: string | null;
  readonly status: PendingFileStatus;
  readonly error?: string | null;
  /** How far preparing has got (0 to 1), shown as a bar while uploading. */
  readonly progress?: number | null;
  /** Said in place of the uploading label, or of the size once ready. */
  readonly note?: string | null;
  /** Offered directly rather than attached: marked as such. */
  readonly direct?: boolean;
}
