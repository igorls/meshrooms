import { installerCheck } from './installer-check';

const SHA = '0123456789abcdef'.repeat(4);
const BASE = 'https://meshrooms.ai/desktop/releases/0.1.0-alpha.12';

describe('installerCheck', () => {
  it('compares the Windows installer in Downloads with PowerShell, telling a wrong path from a mismatch', () => {
    expect(installerCheck({ key: 'windows', url: `${BASE}/Meshrooms_0.1.0-alpha.12_x64-setup.exe`, sha256: SHA })).toEqual({
      file: 'Meshrooms_0.1.0-alpha.12_x64-setup.exe',
      renamed: 'Meshrooms_0.1.0-alpha.12_x64-setup (1).exe',
      shell: 'powershell',
      command:
        '$f = "$HOME\\Downloads\\Meshrooms_0.1.0-alpha.12_x64-setup.exe"; ' +
        `if (Test-Path -LiteralPath $f) { (Get-FileHash -LiteralPath $f).Hash -eq '${SHA}' } else { "File not found: $f" }`,
    });
  });

  it('compares the macOS disk image in Downloads with shasum, telling a wrong path from a mismatch', () => {
    expect(installerCheck({ key: 'mac', url: `${BASE}/Meshrooms_0.1.0-alpha.12_aarch64.dmg`, sha256: SHA })).toEqual({
      file: 'Meshrooms_0.1.0-alpha.12_aarch64.dmg',
      renamed: 'Meshrooms_0.1.0-alpha.12_aarch64 (1).dmg',
      shell: 'terminal',
      command:
        'f="$HOME/Downloads/Meshrooms_0.1.0-alpha.12_aarch64.dmg"; ' +
        `if [ -f "$f" ]; then echo "${SHA}  $f" | shasum -a 256 -c; else echo "File not found: $f"; fi`,
    });
  });

  it('gives no command without a well-formed checksum', () => {
    const url = `${BASE}/Meshrooms_0.1.0-alpha.12_x64-setup.exe`;
    expect(installerCheck({ key: 'windows', url })).toBeUndefined();
    expect(installerCheck({ key: 'windows', url, sha256: SHA.toUpperCase() })).toBeUndefined();
    expect(installerCheck({ key: 'windows', url, sha256: SHA.slice(1) })).toBeUndefined();
  });

  it('gives no command for a file name a shell would read', () => {
    for (const name of ["it's.exe", 'a%22b.exe', '$(x).exe', '..', 'a%5Cb.exe', '%60x%60.dmg', '']) {
      expect(installerCheck({ key: 'windows', url: `${BASE}/${name}`, sha256: SHA })).toBeUndefined();
      expect(installerCheck({ key: 'mac', url: `${BASE}/${name}`, sha256: SHA })).toBeUndefined();
    }
  });
});
