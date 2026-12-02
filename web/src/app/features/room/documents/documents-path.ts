/** A document's path as the panel shows it: its name, the folder it sits in, and its kind (from the extension). */
export interface DocPathParts {
  readonly name: string;
  /** The folders before the name, with a trailing slash (`notes/`), or empty at the top. */
  readonly folder: string;
  /** The extension, upper-cased and at most four letters (`MD`), or empty when there is none. */
  readonly kind: string;
}

export function docPathParts(path: string): DocPathParts {
  const slash = path.lastIndexOf('/');
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const folder = slash >= 0 ? path.slice(0, slash + 1) : '';
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1) : '';
  const kind = /^[\p{L}\p{N}]{1,4}$/u.test(ext) ? ext.toUpperCase() : '';
  return { name: name || path, folder, kind };
}
