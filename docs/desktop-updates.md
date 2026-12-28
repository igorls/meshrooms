# Desktop app updates

Release builds of the desktop app update themselves, on Windows and macOS. This page covers how that works, how a
release is built, signed and published, and how the Windows build goes to the Microsoft Store.

## How the app updates

- **When it checks.** A minute after the app starts, then every six hours, plus whenever the person presses **Check for
  updates** (tray, or the status window). After a failed check, the next comes 30 minutes later.
- **What it reads.** One manifest per platform, `https://meshrooms.ai/desktop/<platform>/latest.json`
  (`windows-x86_64`, `darwin-aarch64`; `meshrooms.wormdb.dev` continues serving during transition for older installed
  clients), in Tauri's updater format: a version, a URL and a signature, plus `sha256`
  (of `url`), `installerSha256` on macOS (of the sibling `.dmg` installer, or `installer: false` on an archive-only
  update), and `checksumsUrl` (`/desktop/releases/<version>/SHA256SUMS.txt`) for the web download dialog. Each platform
  is published on its own, so a Windows release never points a Mac at the wrong file.
- **Download and check.** A newer version is downloaded in the background. The updater refuses it unless its signature
  matches the public key in the app (`plugins.updater.pubkey` in `desktop/src-tauri/tauri.conf.json`), and unless that
  signature names the version the manifest announces (`requireSignedVersion`). The manifest itself isn't signed, so
  without that a tampered manifest could pass an older release off as a newer one. Only newer versions install.
- **Timeouts.** The manifest must answer within 30 seconds and a download finish within 20 minutes, so a stalled
  connection never stops the checks.
- **A failed install** isn't downloaded or installed again on its own: that version waits until the person presses
  **Check for updates**, or a newer version comes out.
- **When it installs.**
  - While no Meshrooms window is open and no action runs, at once and quietly. The app comes back in the tray, as it
    was (a marker in `~/.meshrooms/app/update-restart.json` tells the restarted app to stay in the tray).
  - Otherwise when the person presses **Restart to update**, and the app comes back with its window. Or as soon as
    the windows are closed.
- **What restarts.** Only the app. On Windows the NSIS installer runs quietly (`installMode: quiet`) and starts the
  app again. On macOS the app bundle is replaced in place, then relaunched. The daemon and its agents keep running
  throughout: the bridge runs from its own versioned folder under `~/.meshrooms/app/bridge/`, which an app update never
  replaces.
- **Development builds** never check. Their tray item says so.

The code is `desktop/src-tauri/src/update.rs`.

## Release files

| Platform | Built by | Update file | Also |
| --- | --- | --- | --- |
| Windows x64 | `bun run desktop:release:windows` ([`scripts/windows-release.sh`](../scripts/windows-release.sh)) | `Meshrooms_<version>_x64-setup.exe` | with `--store`: `Meshrooms_<version>_x64-store-setup.exe` |
| macOS arm64 | `bun run desktop:release` ([`scripts/macos-release.sh`](../scripts/macos-release.sh)) | `Meshrooms_<version>_aarch64.app.tar.gz` | `Meshrooms_<version>_aarch64.dmg` |

Both build an immutable commit (`--ref`, default `HEAD`) in a private worktree and write to `.release/`.

On Windows, `MESHROOMS_WINDOWS_SIGN_COMMAND` is a JSON object `{"cmd": "...", "args": [..., "%1"]}` naming the program
that Authenticode-signs the file given in place of `%1`: `signtool` with the certificate's thumbprint, or a cloud
signing service's client. Tauri runs it on the app and on the installer. Without it, the build is unsigned and only
for the team.

## Publishing

```sh
MESHROOMS_DEPLOY_HOST=user@host bun run desktop:publish -- --version 0.1.0-alpha.10 \
  --windows .release/Meshrooms_0.1.0-alpha.10_x64-setup.exe \
  --mac .release/Meshrooms_0.1.0-alpha.10_aarch64.app.tar.gz \
  --file .release/Meshrooms_0.1.0-alpha.10_aarch64.dmg \
  --file .release/Meshrooms_0.1.0-alpha.10_x64-store-setup.exe
```

[`scripts/desktop-update-publish.ts`](../scripts/desktop-update-publish.ts), run from the release's commit:

1. **Signs.** It signs each update file with the update key, bound to the version (`--app-version`). It then checks
   the signature against the app's public key and that version, so a release signed with another key, or for another
   version, never goes out.
2. **Stages.** It stages the site's layout under `.release/desktop-publish/<version>/`, including
   `desktop/releases/<version>/SHA256SUMS.txt`. `--dry-run` stops here.
3. **Uploads the files.** They go to `desktop/releases/<version>/` under `MESHROOMS_DESKTOP_ROOT` (default
   `/var/www/meshrooms-desktop`). A file already there with other bytes is refused, because published files never
   change. `SHA256SUMS.txt` keeps any platform already published for `<version>` and is checked on the host with
   `sha256sum -c` before it is moved into place.
4. **Switches the manifests.** Only once every file and `SHA256SUMS.txt` are in place does it replace each platform's
   manifest, with one atomic move each.
5. **Reads back.** It reads the manifests, release files and `SHA256SUMS.txt` back through the public site.

A platform left out keeps the version it had. `--notes` adds release notes to the manifests. A run that stopped part
way can be run again as it was: a signature already published for the same bytes and version is kept (a new one
would differ, since its trusted comment has the time), and a manifest that already offers the version is written again.

The site serves `/desktop/` from `MESHROOMS_DESKTOP_ROOT`, outside the site's own releases (`deploy/nginx/meshrooms.conf`).
Manifests and `SHA256SUMS.txt` are `no-cache`. Release files are cached for good, since they never change.

### The update key

The update key signs what installed apps accept, so it decides who can ship code to every installed copy.

- **Where it lives.** One release machine keeps it, sealed to its user account with Windows DPAPI. The publish
  script unseals it only into the signer's environment: `MESHROOMS_UPDATE_KEY` names the sealed file, by default
  `~/.meshrooms-release/updater.key.dpapi`.
- **Elsewhere.** `TAURI_SIGNING_PRIVATE_KEY` (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`) can provide it instead.
- **Backup.** Keep an offline backup. Losing the key means installed apps can't be updated again. They would have to
  be reinstalled by hand from a build carrying a new public key.
- **Leaks.** A leaked key has to be replaced the same way. Ship a release with the new public key, signed with the old
  key, while the old one is still trusted.

## Microsoft Store

The Windows app goes to the Store as an **EXE/MSI app**: the Store lists it and installs our own signed installer,
and the app updates itself as above. MSIX was considered and set aside. A packaged app's processes run inside its
package container, which would hold the daemon and every agent it starts:
- writes they make under AppData and HKCU are redirected to a private copy, so an agent's tool logins and config
  would be invisible to the person's own terminal;
- package updates end the processes inside, cutting agents off mid-turn.

What the Store needs, and where each comes from:

- **An offline installer.** `scripts/windows-release.sh --store` adds `desktop/src-tauri/tauri.microsoftstore.conf.json`,
  which puts WebView2's offline installer inside the NSIS installer.
- **Silent install.** The installer parameter is `/S`. The installer is per-user, so no administrator prompt.
- **Signed executables.** The installer and the app are signed through `MESHROOMS_WINDOWS_SIGN_COMMAND`, with a
  certificate that chains to the Microsoft Trusted Root Program. `--store` refuses to build without it. It checks
  that the installer, the app and the bundled Bun (signed by its publisher) all carry valid signatures.
- **A versioned HTTPS URL.** Use `https://meshrooms.ai/desktop/releases/<version>/Meshrooms_<version>_x64-store-setup.exe`,
  published with `--file`. It never changes. A new Store version is a new URL, submitted in Partner Center.
- **A privacy policy URL.** `https://meshrooms.ai/privacy/` (served from `website/privacy/index.html`, matching
  [Privacy & Trust](privacy.md)).

Store installs and direct installs are the same app, at the same per-user location, so both update from the same
Windows manifest.
