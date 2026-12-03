/** Format category that selects how a document renders in View mode and which editor tools appear. */
export type DocFormat = 'markdown' | 'html' | 'json' | 'csv' | 'tsv' | 'svg' | 'code' | 'text';

/** Subtle visual tone for file-type tiles in the document list and editor header. */
export type DocBadgeTone = 'markdown' | 'web' | 'data' | 'vector' | 'code' | 'text';

/** A document's path as the panel shows it: name, folder, badge kind, extension, format, and tone. */
export interface DocPathParts {
  readonly name: string;
  /** The folders before the name, with a trailing slash (`notes/`), or empty at the top. */
  readonly folder: string;
  /** Short badge label (`MD`, `JSON`, `HTML`, `TS`), at most four characters, or empty when none. */
  readonly kind: string;
  /** Lower-case extension without the leading dot (`md`, `json`, `tsx`), or empty when none. */
  readonly extension: string;
  readonly format: DocFormat;
  readonly tone: DocBadgeTone;
}

const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdx']);
const HTML_EXTS = new Set(['html', 'htm']);
const CODE_EXTS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'rs',
  'go',
  'sh',
  'bash',
  'zsh',
  'yaml',
  'yml',
  'toml',
  'sql',
  'css',
  'scss',
  'xml',
  'c',
  'h',
  'cpp',
  'hpp',
  'java',
  'kt',
  'rb',
  'php',
  'swift',
  'lua',
  'ini',
  'conf',
]);

const FORMAT_TONE: Readonly<Record<DocFormat, DocBadgeTone>> = {
  markdown: 'markdown',
  html: 'web',
  json: 'data',
  csv: 'data',
  tsv: 'data',
  svg: 'vector',
  code: 'code',
  text: 'text',
};

/** Extracts the lower-case file extension (without the dot), or empty string when none. */
export function docExtension(path: string): string {
  const slash = path.lastIndexOf('/');
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Detects the document format from its path extension. */
export function docFormat(path: string): DocFormat {
  const ext = docExtension(path);
  if (!ext) return 'text';
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (HTML_EXTS.has(ext)) return 'html';
  if (ext === 'json') return 'json';
  if (ext === 'csv') return 'csv';
  if (ext === 'tsv') return 'tsv';
  if (ext === 'svg') return 'svg';
  if (CODE_EXTS.has(ext)) return 'code';
  return 'text';
}

export function docPathParts(path: string): DocPathParts {
  const slash = path.lastIndexOf('/');
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const folder = slash >= 0 ? path.slice(0, slash + 1) : '';
  const extension = docExtension(path);
  const format = docFormat(path);
  const tone = FORMAT_TONE[format];
  let kind = '';
  if (extension === 'markdown') {
    kind = 'MD';
  } else if (/^[\p{L}\p{N}]{1,4}$/u.test(extension)) {
    kind = extension.toUpperCase();
  }
  return { name: name || path, folder, kind, extension, format, tone };
}

/**
 * Resolves a newly typed document name: keeps any explicit extension (`dashboard.html`, `metrics.json`, `data.csv`),
 * and defaults extensionless names (`notes/plan`) to `.md`. Leaves empty or malformed trailing-dot/slash paths intact
 * so VFS validation reports them cleanly.
 */
export function defaultDocumentPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.endsWith('/') || trimmed.endsWith('.') || trimmed === '..') return trimmed;
  const slash = trimmed.lastIndexOf('/');
  const leaf = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  if (!leaf || leaf.startsWith('.')) return trimmed;
  const dot = leaf.lastIndexOf('.');
  if (dot > 0 && dot < leaf.length - 1) return trimmed;
  return `${trimmed}.md`;
}
