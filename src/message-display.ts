/** PowerShell can interpret a Markdown backtick followed by a letter in a
 * double-quoted argument. Infer only token starts in an already damaged
 * message. Never change the signed source, ordinary tabs, newlines or CRLF. */
const initials: Record<string, string> = {
  '\x07': 'a', '\b': 'b', '\v': 'v', '\f': 'f', '\x1b': 'e', '\r': 'r',
};

export function readableMessage(source: string): string {
  if (!/(?:^|[\s(*_[{>])[\x07\x08\x0b\x0c\x1b](?=[a-zA-Z0-9_])/.test(source)) return source;
  return source.replace(/(^|[\s(*_[{>])([\x07\x08\x0b\x0c\x1b\r])(?=[a-zA-Z0-9_])/g,
    (_, prefix: string, control: string) => prefix + initials[control]);
}

export function escapedMessage(source: string): string {
  return source.replace(/[\x00-\x08\x0b-\x0d\x0e-\x1f]/g,
    control => '\\u' + control.charCodeAt(0).toString(16).padStart(4, '0'));
}
