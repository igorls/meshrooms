/**
 * How a tester checks the installer they downloaded against the SHA-256 the room service published (#404): the file's
 * name as the browser first saves it, and one command that compares the file with the checksum. The path sits at the
 * start of the command so it is easy to change (a second download is saved as `renamed`), and the command tells a wrong
 * path ("File not found") apart from a file that doesn't match. PowerShell's `-eq` ignores case, so it compares with
 * `Get-FileHash`'s upper-case output as is; `shasum -c` prints `<path>: OK` or `FAILED`.
 * A name this page didn't expect (quotes, `$`, slashes, anything a shell reads) gets no command, only the checksum.
 */
export type InstallerCheck = {
  readonly file: string;
  /** How a browser names a second download of the same file. */
  readonly renamed: string;
  readonly shell: 'powershell' | 'terminal';
  readonly command: string;
};

const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/;
const SHA256 = /^[a-f0-9]{64}$/;

export function installerCheck(offer: { readonly key: string; readonly url: string; readonly sha256?: string }): InstallerCheck | undefined {
  if (!offer.sha256 || !SHA256.test(offer.sha256)) return undefined;
  let file: string;
  try {
    file = decodeURIComponent(new URL(offer.url).pathname.split('/').pop() ?? '');
  } catch {
    return undefined;
  }
  if (!SAFE_FILE.test(file)) return undefined;
  const renamed = /\.[A-Za-z0-9]+$/.test(file) ? file.replace(/(\.[A-Za-z0-9]+)$/, ' (1)$1') : `${file} (1)`;
  return offer.key === 'mac'
    ? {
        file,
        renamed,
        shell: 'terminal',
        command: `f="$HOME/Downloads/${file}"; if [ -f "$f" ]; then echo "${offer.sha256}  $f" | shasum -a 256 -c; else echo "File not found: $f"; fi`,
      }
    : {
        file,
        renamed,
        shell: 'powershell',
        command: `$f = "$HOME\\Downloads\\${file}"; if (Test-Path -LiteralPath $f) { (Get-FileHash -LiteralPath $f).Hash -eq '${offer.sha256}' } else { "File not found: $f" }`,
      };
}
