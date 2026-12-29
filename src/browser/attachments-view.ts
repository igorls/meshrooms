/** Framework-free attachment display helpers. */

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
