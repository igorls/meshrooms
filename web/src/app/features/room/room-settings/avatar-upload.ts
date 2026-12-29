import { base64 } from '@domain/browser/protocol';
import type { PaneTranslations } from '../side-pane/shared/shared';

type AvatarErrors = Pick<
  PaneTranslations['roomSettings']['you'],
  'avatarNotImage' | 'avatarUnreadable' | 'avatarTooDetailed'
>;

export async function compressAvatarFile(file: File, copy: AvatarErrors): Promise<string> {
  if (!file.type.startsWith('image/')) {
    throw new Error(copy.avatarNotImage);
  }
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(copy.avatarUnreadable);
  });
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error(copy.avatarUnreadable);
    }
    ctx.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      128,
      128
    );
    const candidates: ReadonlyArray<readonly ['image/webp' | 'image/jpeg', number]> = [
      ['image/webp', 0.85],
      ['image/webp', 0.6],
      ['image/jpeg', 0.8],
      ['image/jpeg', 0.6],
    ];
    for (const [type, quality] of candidates) {
      const blob = await new Promise<Blob | null>(resolve => {
        canvas.toBlob(resolve, type, quality);
      });
      if (blob?.type === type && blob.size <= 16 * 1024) {
        return base64(await blob.arrayBuffer());
      }
    }
    throw new Error(copy.avatarTooDetailed);
  } finally {
    bitmap.close();
  }
}
