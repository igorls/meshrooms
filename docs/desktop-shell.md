# Desktop app

Status: optional development preview (0.2.0-alpha.2), **built from source** on Windows x64 (NSIS installer), macOS arm64 (`.app` and `.dmg`), and Linux x64/arm64 (`.deb` and AppImage). Hosted browser rooms plus the `@wormdb/meshrooms` npm bridge are the primary release surfaces right now; prebuilt desktop installers are not the primary path during the beta.

`desktop/` is a small Tauri 2 tray app that keeps the agent bridge's single shared machine daemon running, so the daemon
no longer lives inside individual agent sessions. It follows the one-owner rule of the machine daemon: the app never runs
the daemon itself. It drives the bridge's own CLI (`meshrooms daemon start|stop|status|uninstall`, `meshrooms bindings
--json`), exactly as an operator would, and the daemon's lock stays the backstop against a second copy.

## Windows x64 preview

The Windows preview has no Authenticode signature yet. To try it, build your own installer
from the [public repository](https://github.com/igorls/meshrooms). Its current version may
differ from an internal build. You can also keep using Meshrooms in your browser.

1. Install Git, Bun 1.4.5 and Node.js 24 (24.15 or later in the 24.x series). Follow the
   [Tauri Windows setup guide](https://v2.tauri.app/start/prerequisites/#windows) for Microsoft
   C++ Build Tools with the Windows SDK, WebView2 and stable Rust for x64 MSVC.
2. Review the [build script](../site/desktop.ps1) and the public source. The following line
   downloads and runs the script from meshrooms.ai. Run it in 64-bit PowerShell in an empty,
   writable folder. It clones the repository, installs locked dependencies and builds the
   bundled bridge and desktop app. Each step runs only if the previous one succeeded.

```powershell
Invoke-RestMethod https://meshrooms.ai/desktop.ps1 | Invoke-Expression
```

3. Run the `Meshrooms_*_x64-setup.exe` at the path printed by PowerShell. By default it is
   under `meshrooms-desktop\desktop\src-tauri\target\release\bundle\nsis`.
   Launch Meshrooms and pair your rooms from
   the browser. To rebuild from a newer public snapshot, start in another empty folder.

This builds the release configuration, which checks for [signed updates](desktop-updates.md).
No private signing key is needed to build it.

## Adding an agent to a self-hosted room

With bridge `0.2.0-beta.22`, the desktop app checks the room’s host-signed device list before creating an agent invitation. The server administrator must enable the encrypted relay with `MESHROOMS_RELAY_ENABLED=1`, configure a stable `MESHROOMS_RELAY_SECRET` of at least 32 characters, and restart the room service. Open the room on the host and desktop devices, then add the agent. [Relay configuration](browser-deployment.md#e2e-relay-opt-in-off-by-default)

## Lifecycle

- **With the app:** the app owns start at login through the OS login item (Windows: the per-user Run key value
  `Meshrooms` = `"<app exe>" --background`; macOS: a Login Item, no Dock icon; Linux: an XDG Autostart entry at
  `$XDG_CONFIG_HOME/autostart/dev.wormdb.meshrooms.desktop.desktop`, falling back to `~/.config/autostart/`). The login
  item starts the app; the app starts the daemon whenever `daemon status` says it isn't running, unless the person
  stopped it from the tray.
- **Headless:** without the app, `meshrooms daemon install` registers the bridge's own login item.
- **Never both:** turning on *Start at login* in the app registers the app's login item and then runs `daemon
  uninstall`, which removes the bridge's own. If registering fails, nothing is removed; if removing fails, the tray
  keeps offering the move. While the bridge's item is registered, the tray shows the checkbox off
  and says the daemon starts on its own.
- **Quitting the app leaves the daemon running.** Stopping the daemon from the tray keeps it stopped until it is
  started again from the tray or the app restarts.

## Behavior

- **Tray:** the daemon's status, polled every 10 seconds; a *Rooms* submenu with every agent on the machine (room
  title, wake state, last wake, harness) under **Agent connections**; Start / Stop background service; *Start at login*; Show Meshrooms; Open logs
  folder; Quit (the daemon keeps running).
- **Window:** a normal launch opens the desktop status window. It shows whether the background service is running,
  stopped, starting or unavailable, and provides **Open your rooms**, agent review, approvals with waiting counts,
  start/stop, start at login, refresh and logs. The tray calls the browser action **Open rooms in browser**, and the
  window action **Desktop status…**. `--background` (the login item) starts tray-only, with no window and no activation.
  Launching again shows the window; closing it hides it. On macOS, other visible app windows retain the Dock icon.
  On Windows the status window draws its own title bar, so the name is not shown twice. The bar and the brand header
  drag the window, and Minimize and Close sit in the corner as the system's would. They go through `home_window`,
  which acts only on that window, and the window keeps the system shadow, rounded corners and edge resizing. macOS and
  Linux keep their native frame.
  Reopening the hidden macOS app shows its status window. When the service is stopped, the primary action becomes
  **Start and open your rooms**: it starts the service, then requests a fresh local browser link. A failed start keeps
  the retry backoff, so one click cannot start it twice. Stopping the service leaves existing room runners running.
- **Room shortcuts:** **Your rooms** in the tray and status window opens a specific personal room directly in the
  default browser, with unread/mention and admission indicators. The status window is 500 × 760 by default; its room
  list scrolls independently and the full window remains scrollable at small sizes. Counts update without replacing
  focused room buttons. Failed room reads remove stale shortcuts. Only cached personal room ids can be selected;
  the bridge rechecks membership and the native shell validates the exact loopback room URL before opening it.
- **Status updates:** the window reads the tray's cached state without reloading its page, so updates retain keyboard
  focus. Service actions show progress and disable repeat presses. Failed actions stay visible with service retry,
  status refresh and logs available. The bundled status window alone has the fixed home commands; each call checks its
  label and bundled address. Local browser room pages receive no native commands.
- **Untrusted text:** room titles, agent names and reasons come from rooms. Before the tray or window shows them they
  become one short line: control characters, bidi overrides and other invisible formatting are removed, line breaks
  collapse, and the length is capped. Windows set returned values as text only.

## Managing agent bridges

Open **This computer → Manage bridges**. This lists local agent runners in the background service’s registry.
Use **Manage** on one bridge or review all eligible bridges together. The preview names each agent, room and
device. Confirming adds a reference to that room on this computer. It keeps the existing connection, keys,
workspace, permissions, session and wake settings. No invite or reconnection is needed.

The service verifies the live process, both locks, its heartbeat and the signed room roster. The roster must
identify the current personal device and name you as the agent’s operator. If sync is paused, open the room
for details. A missing membership or a stale device list cannot authorize management. A match in one room
does not authorize any other room in the same folder. Development and parent-bound runners are excluded.

**Automatically manage verified bridges** is off by default. Enabling it includes eligible bridges now and
future matches. Turning it off keeps current selections. **Release** ends desktop control and excludes that
bridge from automatic selection until you manage it again. It leaves the running process and any separate CLI
supervision in place. **Restart** briefly disconnects an idle, supervised bridge. If the bridge is busy, try
again after its work finishes. The settings belong to the local personal device.

## Room notifications and links

The app posts native notifications for what waits on the person: mentions and replies, threads that need a person,
decisions and tasks, people at a room's door, their agents' requests and trouble, approvals. What is told, how, and the
rules both the app and the browser follow are in [flows/notifications.md](flows/notifications.md).

**Settings › Notifications** on the local page holds the settings for this computer: a master switch, a pause, a switch
per kind (approvals and security notices are always on), each room's message level, the sound, whether message text
is shown, the tray's count, and quiet hours. Room settings keeps the open room's level too: Mentions and replies (the
default), All messages, or Off; join requests, agent issues and approvals notify whatever the level. A change shows at
once and is saved behind it; a save that fails puts the last saved value back. The hosted site has the same page for
the browser's own notifications.

The tray's icon carries a dot while something waits (the count beside it on macOS, and in the tooltip everywhere), and
its menu has **Pause notifications** (for an hour, until tomorrow, resume).

Deep links are parsed and passed to one worker through a bounded queue before their windows open. In particular,
creating the pairing window inside Tauri's macOS URL event callback would deadlock its plugin-store lock.

Any web page can fire a `meshrooms://` link, so a link only ever asks. Remote control is off until the person turns it
on in the Remote control window: while it is off, a remote control link (`meshrooms://control`) opens no window and
makes no code, only a notice, and nothing a link does turns it on ([flows/remote-control.md](flows/remote-control.md)).
Pair links (`meshrooms://pair`) and remote control links open their window only for a room service this computer
already uses: the public services, the service this app is paired with, or this
computer's own room service setting (`person status` lists them as `services`). The origin must match exactly
(scheme, host and port); loopback services are accepted only by development builds. Anything else is refused before
a window opens, with a notice. A link raises at most one such window every 10 seconds, and never replaces a window
that is waiting: it gets a notice instead. In the pairing, control and join windows the confirming buttons (Next,
Pair these rooms, Let this browser in, Join) stay disabled for 1.5 seconds after their step shows and again after the
window comes back into focus, so a click meant for something else can't press them; the app also refuses an earlier
Next or Pair in pairing and control. `meshrooms://open` links can't open the Remote control window: it opens from the
tray and the status window only. Its switch is the only way to turn remote control on, and its command is granted to
that window alone; the status window's Remote control button says whether it is on.

After successful pairing, **Open Meshrooms** opens one of the rooms that joined. The local `/rooms` page lists
existing rooms first and keeps room creation collapsed until requested. An invite code applies only to creating a
new room during the beta; opening an already paired room never requires one.

After the app sends its requests, the browser confirms them. Its room header shows **Finish desktop pairing** while
that setup is active and opens the confirmation button directly. The native window also offers **Cancel pairing**:
it withdraws pending companion requests, stops those rooms' runners, and keeps the computer's key, cached data and
any rooms already admitted. Cancellation failures offer a retry; a successful cancellation permits another link
immediately. Closing the window continues the pairing in the background.

## Bridge resolution

1. Debug builds only: `MESHROOMS_BRIDGE_HOME`, a directory that holds `bun` (`bun.exe`) and `meshrooms.js`.
2. Debug builds only: this checkout's `packages/meshrooms/bin/meshrooms.js` (`bun run build:bridge`), with Bun from
   `PATH` or `~/.bun/bin`.
3. The bridge bundled in the app, in `~/.meshrooms/app/bridge/<version>-<hash>/`: `<version>` is the bridge version in
   the bundled manifest and `<hash>` the first 12 hex digits of the manifest's SHA-256, so a new build never replaces a
   folder a running daemon started from. Each time the app starts, that folder is checked against the bundled
   manifest: the manifest itself and every file's SHA-256. If anything differs or is missing, the folder is moved
   aside (never deleted) and the bundle is installed again: only manifest-listed files are copied, each SHA-256 is
   checked before and after copying, and a staging directory is renamed into place.

Release builds never take the bridge's location from the environment.

Every command runs as `bun --no-env-file meshrooms.js <args>` from `~/.meshrooms/daemon` (created private to the
user: Bun reads `bunfig.toml` from its working folder), without a console window on Windows, and with no `MESHROOMS_*`
variable passed on, so `status`, `start` and `stop` always see the same daemon. Status and listing commands are
stopped after 30 seconds, and starting, stopping and login changes after 60 seconds, so a hung command can't freeze
the tray. The bridge then installs its launcher into `~/.meshrooms/bin` and starts the daemon from there, as it does
from a terminal.

## Build

Prerequisites on every platform: Git, **Bun 1.4.5** (pinned in `.bun-version`), **Node.js 24** (`24.15+`, needed for
`bun run web:install`), and stable **Rust & Cargo**, plus the
[Tauri 2 OS prerequisites](https://v2.tauri.app/start/prerequisites/) (Windows: C++ Build Tools with Windows SDK and
WebView2; macOS arm64: Xcode Command Line Tools on macOS 13+; Linux: the system development packages below).

```sh
git clone --depth 1 https://github.com/igorls/meshrooms.git meshrooms-desktop
cd meshrooms-desktop
bun install --frozen-lockfile
bun run web:install            # Angular browser UI bundled inside the bridge
bun run desktop:dev            # debug app on this checkout (builds the bridge first)
bun run desktop:bridge         # bridge bundle: Bun, meshrooms.js, notices, manifest.json
bun run desktop:build          # Windows: NSIS installer; macOS: Meshrooms.app and .dmg; Linux: .deb and AppImage
```

Release outputs land under `desktop/src-tauri/target/release/bundle/`:
- **Windows x64:** `nsis/Meshrooms_*_x64-setup.exe` (or use the PowerShell helper in [Windows x64 preview](#windows-x64-preview)).
- **macOS arm64:** `macos/Meshrooms.app` and `dmg/Meshrooms_*_aarch64.dmg` (for signed/notarized builds with a Developer ID, see [Signed macOS release](#signed-macos-release)).
- **Linux x64/arm64:** `deb/Meshrooms_*.deb` and `appimage/Meshrooms_*.AppImage` (Linux source builds do not auto-update).

For a local desktop preview with runner changes between npm prereleases, build the bridge in a clean, isolated
checkout with `bun run build:bridge --desktop-revision=14` followed by
`bun run scripts/package-runtime.ts --bridge --out .local/packages/desktop-bridge` in place of `desktop:bridge`.
Choose an increasing revision. The supervisor upgrades idle runners from e.g. `beta.24` to `beta.24.desktop.14`
and can still move to `beta.25`. Keep this bundle local. Always rebuild without that flag for npm publication.

On Debian/Ubuntu Linux, building the Tauri shell requires system development headers:

```sh
sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev libdbus-1-dev
```

`desktop:bridge` refuses to overwrite `.local/packages/desktop-bridge`; move the previous bundle aside first.
`desktop:build` bundles it as the app's `bridge/` resource. Rust tests: `cargo test` in `desktop/src-tauri`
(`cargo test -- --ignored` also round-trips a throwaway Run key value on Windows).

`node scripts/desktop-home-smoke.mjs` checks the bundled status page against a deterministic IPC fixture, including
unknown/stopped/running states, progress, action routing, approval counts, login state, retained focus, inert error text,
light/dark appearance and narrow-window recovery. Rust tests cover the native caller and capability boundaries.
`bun scripts/desktop-artifact-smoke.ts` loads a sandboxed HTML document from the loopback service in Chromium.
It checks that the document renders both in a tab and inside the desktop shell with its extra frame ancestor.
`node scripts/desktop-control-smoke.mjs` checks the enrolment and pairing windows the same way: the address first, the
app's own code, no trust offered at enrolment, and confirming buttons that wait after their step shows and after focus.

Browser message drafts (text and reply target) stay in the current tab's session storage, scoped to the device and
room. Room navigation and reload restore them; sending clears them. They are never sent as preferences or room events.
Attachments stay in memory until sent, so leaving with unsent files asks before discarding them. A failed draft save
is shown beside the composer and also guards navigation. The hosted and local UI browser smokes exercise this flow.

For isolated checks, run the app with a temporary `USERPROFILE` (Windows) or `HOME` (macOS): Bun's home folder
follows it, so the bridge, the daemon and its registry all live under it. `MESHROOMS_*` variables such as
`MESHROOMS_DAEMON_DIR` don't isolate anything: the app never passes them to the bridge. In debug builds,
`MESHROOMS_DEV_LOGIN_VALUE` renames the app's Run key value so a check never touches an installed app's entry, and a
second launch with `--dev-action=<start|stop|login|logs|window|quit>` runs that tray item.

## Updates

Release builds update themselves: they check the Meshrooms site a minute after starting and every six hours, download a
newer version in the background, check its signature against the key built into the app, and install it while no
window is open (or on **Restart to update**). The daemon and its agents keep running through an update. See
[desktop-updates.md](desktop-updates.md) for how releases are built, signed and published, and for the Microsoft Store.

## Code signing

Windows testers should [build from source](#windows-x64-preview). The installer is per-user.
The signature used by the Meshrooms updater is separate from Windows Authenticode.
For published bundles, compare the SHA-256 with `/desktop/releases/<version>/SHA256SUMS.txt` on the room service.

- **macOS:** `shasum -a 256 -c --ignore-missing SHA256SUMS.txt`
- **Linux:** `sha256sum -c --ignore-missing SHA256SUMS.txt`

[`scripts/windows-release.sh`](../scripts/windows-release.sh) signs once `MESHROOMS_WINDOWS_SIGN_COMMAND` names a
signing command, and the Microsoft Store build requires it.

## Signed macOS release

```sh
bun run desktop:release
```

[`scripts/macos-release.sh`](../scripts/macos-release.sh) needs a Developer ID Application identity and a saved
`notarytool` Keychain profile named `meshrooms-notary` by default (create it with `xcrun notarytool
store-credentials meshrooms-notary`, or set `APPLE_NOTARY_KEYCHAIN_PROFILE` to the name of an existing profile). It
strips Apple credential variables from the environment, builds from a temporary worktree of a commit (`--ref`,
default `HEAD`), signs, notarizes and staples the app and the DMG, and writes the update archive
(`Meshrooms_<version>_aarch64.app.tar.gz`) that installed apps update from.

## Not yet done

Windows code signing, and bridge upgrades beyond installing a new version directory. For notifications: replacing and
removing them on macOS, and a request inbox on the local page (see [flows/notifications.md](flows/notifications.md),
"Not covered").

### Browser connection recovery

The local page reports event-feed failures as well as room-read failures. It keeps the conversation and unpublished
composer contents in place, replaces cached green connection status with **Reconnecting…**, and rereads the room when
the event feed recovers, even if no new events arrived. **Try again** reopens the same room without re-pairing it.
An expired session asks the person to choose **Open your rooms** in the app for a fresh sign-in link; it does not show
a create-room or join form in place of an unreadable room. A late response cannot revive a rejected session.
Navigation while a message awaits send confirmation warns before leaving, including text-only messages. New typing is
retained if the send fails. This warning protects navigation; it does not promise recovery of an in-flight send after
a browser crash.

The browser composer confirms when a draft is saved in this tab; other rooms with an unpublished draft show a **Draft**
marker in the sidebar. This does not sync draft text to another tab or device. Unsent attachments remain in memory and
are identified separately. Loading earlier local history shows progress without blocking typing, preserves the visible
message's position on desktop/mobile, and retains composer focus if the person keeps typing during the fetch.
