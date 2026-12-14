/**
 * A short, literal title from the source. Keep identifiers, measurements and file extensions intact.
 * Only the preview is flattened. The reader still renders the original Markdown.
 */
export function previewText(source: string) {
  return source
    .slice(0, 1400)
    .replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g, ' ')
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:#{1,6}|>|[-+*]|\d+[.)])\s+/gm, '')
    .replace(/`+|\*\*|~~|__/g, '')
    .replace(/(^|[\s(])[*_]([^\n*_]+)[*_](?=[\s.,!?) ]|$)/g, '$1$2')
    .trim();
}

export function messagePreview(source: string) {
  const plain = previewText(source);
  const clean = plain.replace(/^(?:@[^\s,]+\s*,?\s*)+[-–—,: ]*/u, '') || plain;
  const end = clean.search(/[.?!。！？](?=\s|$)|\n/);
  const first = (end < 0 ? clean : clean.slice(0, end + 1)).trim();
  const cut = first.length > 100;
  const title = cut
    ? first
        .slice(0, 96)
        .replace(/\s+\S*$/, '')
        .trimEnd() + '…'
    : first;
  const rest = clean
    .slice(cut ? title.length - 1 : first.length)
    .replace(/\s+/g, ' ')
    .trim();
  return { title, excerpt: rest.length > 185 ? rest.slice(0, 182).trimEnd() + '…' : rest };
}
