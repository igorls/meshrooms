import type { PaneCopy, PaneTranslations } from '../side-pane/shared/shared';

type DocumentsText = PaneTranslations['documents'];
type KnownCode = Exclude<keyof DocumentsText['errors'], 'unknown'>;

/** The `code` a RoomVfsApi call rejected with (a VfsErrorCode), or '' when it carries none. */
export function vfsCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : '';
}

/** What to tell the person about a failed call: the known codes in their own words, anything else with its message. */
export function vfsProblem(error: unknown, text: DocumentsText, copy: PaneCopy): string {
  const code = vfsCode(error);
  if (code !== 'unknown' && code in text.errors) return text.errors[code as KnownCode];
  return copy.format(text.errors.unknown, { error: error instanceof Error ? error.message : String(error) });
}
