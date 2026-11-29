/** Framework-free attachment display and image-viewer sizing helpers. */

/** The whole image on screen, the viewer's width with the rest scrolling, or the image's own pixels. */
export type ImageView = 'fit' | 'width' | 'actual';

/** Views from smallest to largest, for the zoom cursor. */
export const VIEW_SIZES: ImageView[] = ['fit', 'width', 'actual'];

export function formatBytes(size: number): string {
  return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** Clipboard screenshots arrive as "image.png"; give them a name that says what and when. */
export function uploadName(file: { name?: string; type: string }, now = Date.now()): string {
  if (file.name && !/^image\.(png|jpe?g|gif|webp)$/i.test(file.name)) return file.name;
  const stamp = new Date(now).toISOString().slice(0, 19).replace(/[T:]/g, '-');
  return `screenshot-${stamp}.${file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png'}`;
}

export const attachmentUrl = (roomId: string, id: string): string => `/api/node/attachments/${roomId}/${id}`;

/**
 * Fitting a long page or a log on screen shrinks it to a sliver, so an image that would show at less than half the
 * width it could have opens at the viewer's width instead, scrolling down. A click switches to the other useful view:
 * actual size when the width still scales it down (phones), otherwise the whole image; a second click switches back.
 */
export function imageViews(image: { width: number; height: number }, stage: { width: number; height: number }): { start: ImageView; other?: ImageView } {
  const across = Math.min(stage.width / image.width, 1), whole = Math.min(across, stage.height / image.height);
  if (whole < across / 2) return { start: 'width', other: across < 1 ? 'actual' : 'fit' };
  return whole < 1 ? { start: 'fit', other: 'actual' } : { start: 'fit' };
}
