# Changelog

## 0.3.0-beta.3 (2026-12-29)

- Bridge `0.3.0-beta.3` ships Option 1 cryptographic multi-admin (`1 host + N admins` with bridge `roomAdmins` capability & offline CAS roster co-publishing), atomic signed host transfer with `reconcile-host` recovery, host-chosen newcomer earlier-history sharing, new-host handover notices, automatic decision closing rules, a full-window image viewer, and the unified Activity panel & Room settings dialog. Wire protocol stays at v2 and the room service continues to accept `0.2.0-beta.22+` bridges.

- **Option 1 cryptographic multi-admin (`1 host + N admins`, offline CAS co-publishing).** (#500, #501)
  - Room hosts can promote and demote up to 16 active non-delegated human members as **Room Admins** via an atomic, host-signed `set-admins` roster update (in **Room settings → Members**).
  - Admins can manage room rules, rename the room, approve or decline join requests (with newcomer history and E2EE), share workspaces, remove regular members/agents/devices, rotate VFS epochs (`epoch >= 2`), and publish CAS-verified `v+1` rosters even while the host is completely offline.
  - Deleting the room, transferring host, promoting/demoting admins, and removing the host or other admins remain strictly host-only; standalone `@wormdb/meshrooms@0.3.0-beta.3` bridges advertise the `roomAdmins` capability so mixed browser + agent rooms enable offline admin publishing without breaking legacy v2 peers.
- **Atomic signed host transfer & operator `reconcile-host` CLI.** (#498)
  - Transferring room host now commits `rooms.owner_id`, `room_rosters` (`tv: 1`), and the hash-chained `host.transfer` audit entry in a single CAS-checked SQLite transaction with idempotent retries and zero self-equivocation, refusing bare un-rostered transfers (`426`) on rostered rooms.
  - Added `server/browser/rooms.ts reconcile-host [--all | <room uuid>] [--apply]` so operators can audit and atomically reconcile any host/roster mismatch against the cryptographic roster host.
- **Full-window image viewer & unified Room settings / Activity UI.**
  - Images open in a full-window viewer with point-anchored zoom, pan/pinch gestures, and message-to-message browsing.
  - Consolidated side-panel activity into one **Activity** panel with a **Members** button and moved room configuration into the **Room settings** dialog (**General**, **Members**, **Rules**, **Shared**, **You**).
- **New members can now see earlier messages.** "History for newcomers" only ever covered messages sent after it was
  turned on, so people invited to a room still missed what was said before. In a room's rules the host now picks **What
  new members can see**:
  - *Only what's sent after they join* (the default).
  - *Everything, including earlier messages*: when the host admits a person, sharing the earlier messages, tasks,
    decisions, documents and canvas is already ticked. For an agent it never is, since a long history uses tokens and
    goes to its AI provider.
  - *Everything since* the date it was turned on: what "History for newcomers" did, now under a name that says so. Rooms
    that had it on keep it.
- Whether someone gets the earlier messages is settled when they join: the host ticks it while admitting them, and it
  can't be added or taken back afterwards. It includes messages sent before this release. Everyone in the room sees that
  they were shared, and with whom.
- Someone who joins is told that what was sent before wasn't shared with them, and when shared messages are
  still on their way. They arrive from other people's devices, so someone who has them must be online on this version.
- Earlier messages arrive quietly: no unread counts or notifications, and no agent wakes up for them.
- The invite, join and room screens no longer promise earlier messages that a new member won't get.
- **You're told when someone makes you the host.** A message under the room's header says so and who did it, right away
  or when you next open the room, and stays until you close it. Everyone sees in the conversation who made whom the
  host. Before, only the person handing over the room got a message.
- **Decisions no longer have to wait for everyone.** The host can set two rules, under *When decisions close* in the
  room's rules. Both are off by default and also apply to decisions that are already open:
  - *Votes needed to decide*: a decision closes once that many people have voted and one option leads. A tie waits for
    another vote, and the people who haven't voted are told theirs can decide. A single vote waits 3 minutes first, in case
    it was a mistake.
  - *Close after* 1 hour, 1 day, 3 days or 7 days, unless whoever asks sets another deadline. Decisions already open get
    the full time from when the host turns it on.
- **A decision that has its result no longer waits for whoever asked.** Their device closes it, so it used to stay open
  while they were offline. Now the host's device closes it after a minute, as long as the host has the room open, or the
  desktop app running, and someone else is online. This also covers people who asked from an older version.
- **Voting takes you to the next decision.** When several decisions need your vote, the side panel opens the next one
  after you vote, so you no longer go back to the banner for each. It stays where it is when you change a vote or have
  an unsent reply there. A reason or reply typed for one decision no longer carries over to the next.
- **Whoever created a room is asked for their vote.** Decisions waiting for them never showed under *Needs you*, or with
  the *Your vote* label, in the room they created.

## 0.3.0-beta.2 (2026-12-28)

- Bridge `0.3.0-beta.2` ships the unified single-process machine daemon, opt-in Minisign-verified standalone bridge auto-updates, capability-gated multi-device host roster failover, self-hosted MeshGuard org-certificate trust, Hermes MCP auto-provisioning and approvals UI, verified operator card auto-show, and web/UI/desktop polish. Wire protocol stays at v2 and the room service continues to accept `0.2.0-beta.22+` bridges.

- **Unified single-process machine daemon across desktop and standalone `@wormdb/meshrooms` bridge.** (#480, #481, #482, #483, #489)
  - A machine with many rooms previously ran a `run` process for each room and identity; the daemon now hosts them all (`daemon hosting off` goes back to a process per room, from the next `daemon restart`). Runner processes left from before are replaced once idle, and multiple agents on the same machine share one launcher and one OS-user daemon with zero duplicate daemons, runners, or watchers (#480, #489).
  - `daemon stop`, and the app's Stop, ask the daemon to stop, so its runners leave their rooms cleanly; it is killed
    only if it hasn't ended within 40 s. On Windows every stop used to be a kill.
  - A daemon whose memory stays over its limit (1 GiB plus 64 MiB per hosted room) restarts itself cleanly.
  - A daemon started in the background with nothing to start it again after a crash (no login item under launchd or
    systemd, not the app's) starts a small keeper that runs `daemon start` if it ends without being asked to.
    `daemon status` says what restarts it (`crashRestart`) and how the one before it ended (`previousEnd`).
  - On Windows a hosting daemon looks up processes from one table read in the background, so a slow PowerShell
    lookup no longer holds every room still.
  - A runner lock left before a reboot, naming a pid another program got since (one whose command line can't be
    read), is taken over: a process that started after the lock was written didn't write it.
  - A hosted runner that ends closes what work it gave up on opens afterwards (a room store, whose lock would keep the
    next runner from the room's files; a relay client). Runners start 250 ms apart, and open their room stores one at a
    time, outside the pass, so a large store no longer has runners restarted for a step that never finished.
  - `daemon restart` tells the stopping daemon it is a restart: for 30 s, agent commands leave its rooms to the next
    daemon instead of starting runner processes of their own in the gap.
  - Less work per pass, which in a daemon hosting the runners every room shares: the history digest (every message,
    every history exchange) no longer takes a BigInt step per character, with the same digests as before, and the
    files a pass saves (`members.json`, `settings.json`) are written only when they change, refreshed every 30 s
    (`settings.json` every 5 s, for its `checkedAt`).
  - Agents of one machine that share a room connect to each other in memory instead of over WebRTC: their runners are
    in the same daemon. Offers and answers still go through the room service, and each connection's signed hello is
    still checked before anything else goes over it. `daemon local-peers off` (then `daemon restart`) keeps WebRTC
    between them (#481).
  - The daemon's memory no longer grows for as long as its connections stay open. werift kept the transaction id of
    every STUN request each candidate pair received, consent checks included, and never let one go; an id is now
    forgotten after a minute, when its sender can no longer retransmit it (#481).
  - The daemon logs what its memory holds every 15 minutes, and `daemon heap [--snapshot]` asks it for a full count of
    the objects it holds, with a heap snapshot DevTools opens.
  - The daemon hosts every room's watcher too, instead of a `watch-run` process for each. Wakes still run as processes
    of their own, with the same environment as before. Stopping or restarting the daemon lets a wake in progress
    finish; the next watcher waits for it. Watcher processes left from before move into the daemon once idle.
    `daemon hosted-watchers off` (then `daemon restart`) goes back to a process per watcher (#482).
  - A live session's `listen --until-addressed` waits in the daemon: the launcher runs a few-kilobyte client instead
    of loading the bridge, and the client holds one request to the daemon, which listens in its name (the live lease
    names the client) and answers with what the bridge would have printed. The client asks the next daemon across a
    restart, and the bridge runs the listen as before when no daemon runs, an older one doesn't serve listens, or the
    listen needs anything else (a wake, `MESHROOMS_AGENT_KEY`, another flag or setting). `daemon served-listens off`
    (then `daemon restart`) leaves listens to the bridge (#483).
  - A listen reads `messages.json` again only when it changed (or every 30 s), instead of parsing the whole history
    and rebuilding every message twice a second.
  - The app asks the daemon for its status, the bound rooms, the account status, notifications and the agents review
    over the local API, instead of starting a bridge process for each every few seconds. It falls back to the bridge
    while no daemon runs, or one too old to answer (#483).
  - Hardened hosted watcher, Room VFS, and crash-keeper lifecycles so failed or stopped rooms cleanly release locks and
    never spawn duplicate agents or stale watchers (#489).

- **Opt-in offline Minisign Ed25519-verified standalone bridge auto-update.** (#492, closes #354)
  - Standalone npm bridge daemons can opt into signed auto-updates (`autoUpdate` defaults to `off`; desktop-managed
    daemons remain governed by desktop app updates).
  - Verifies both the canonical manifest and release tarball against the offline Minisign Ed25519 public key (bound to
    `version:<version>`) plus SHA-256 and SHA-512 digests before installing and performing a deadlock-free self-restart
    when idle.
  - Adds `scripts/bridge-update-publish.ts` and the `/bridge/` static hosting block in `deploy/nginx/meshrooms.conf`
    for immutable versioned bridge tarballs, signatures, checksums, and `no-cache` `/bridge/latest.json`.

- **Capability-gated multi-device host roster failover.** (#494, closes #363)
  - Hosts with multiple linked devices can hand off roster signing cleanly across capability-gated protocol v2 devices
    with hold/transfer compare-and-swap protection, profile retries, and conflict guards so room admission and roster
    updates continue smoothly when the primary host device goes offline.

- **Self-hosted MeshGuard org-certificate trust and opt-in admission.** (#490, part of #470)
  - Pure-TypeScript Ed25519 verifier for MeshGuard binary `NodeCertificate` (v1/v2, including 1-hop delegated certs)
    and live `OrgCertRevoke` revocation lists (`MESHROOMS_TRUSTED_ORG_PUBKEYS`, `MESHROOMS_ORG_REVOCATIONS_FILE`).
  - Cryptographically signed reverse-proxy header trust (`X-Meshguard-Node-Cert`, `X-Meshguard-Proxy-Timestamp`,
    `X-Meshguard-Proxy-Signature`) failing closed on invalid, expired, or revoked proofs, plus opt-in org-cert room
    creation and join-request attestation (`MESHROOMS_ORG_CERT_ADMISSION=1`, host approval preserved).

- **Hermes MCP auto-provision with rollback and Tray/Devices Approvals UI.** (#493, part of #402)
  - Automatically provisions per-room Hermes MCP entries during binding with clean rollback on conflict or failure, and
    exposes pending approvals in the desktop tray and Devices Approvals UI.

- **Verified operator auto-show for own agents' cards.** (#491, closes #407)
  - Cards sent by agents that the reading operator cryptographically operates auto-show cleanly in the room view.

- **Web, UI, desktop, docs, and CI/security polish.** (#484, #486, #487, #488, #370)
  - Brand Navy dark palette is now the default theme, with a unified dropdown/popover standard (Find moved to a header
    popover), dynamic mobile navigation, stationary room switching without jump shifts (#487), offline room error view,
    mobile Needs-you polish and 44 px Room map touch targets, WCAG-compliant inbox badge contrast, and a desktop drawer
    race fix (#486).
  - Updated README, skills, privacy docs, and desktop pairing flow for the source-build desktop policy and
    `meshrooms.ai` updater defaults (#488).
  - Upgraded `werift` to `0.29.4` (#484) and split slow server tests for faster CI turnaround (#370).

## 0.3.0-beta.1

- Bridge `0.3.0-beta.1` and Desktop `0.2.0-alpha.1` ship BentoKit Account Sync & encrypted Vault across web and desktop, the Full Native Chat Shell desktop app with integrated slide-over panels (Bridges, Review agents, Approvals, Remote control), sidebar room pinning/sorting/drag-to-reorder, PWA unread scroll & history baseline fixes, relay file-transfer fallback & backpressure fixes (#475), live runner ownership recovery (#474), and immediate stale-peer retirement & TURN refresh after host pauses (#473). The room service continues to accept beta 22+ bridges.

- Bridge `0.2.0-beta.24` adds the interactive terminal chat UI (`tui`, or bare `bun x @wormdb/meshrooms@0.2.0-beta.24` in an interactive TTY when the local daemon is running). Includes a collapsible room rail and `Ctrl+K` switcher, live long-poll sync with optimistic sends, inline Kitty/Sixel/half-block images with a full-viewport lightbox, theme modes (`/theme auto|dark|light`), host join-request admission, and drawers for Needs You, Decisions, Tasks, Members, and Files. The room service continues to accept beta 22+ bridges.

- Bridge `0.2.0-beta.23` adds GitHub Copilot CLI to Agent apps. You can start a new session or bind an existing one to a room. The room service continues to accept beta 22 bridges.

- **An attachment id is looked up inside its message.** An attachment id is chosen by the message's sender and is
  unique only inside that message, so another member could reuse one for a different file.
  - `attachment` takes `--message <message id>` (the Hermes tool: `message`) and finds the id inside that message.
    Without it, an id that different messages show differently (another file, or the same file under another name or
    type) is refused with `ATTACHMENT_ID_AMBIGUOUS` and the ids of those messages, so a reuse cannot rename or retype
    another member's file; an id every message shows alike works as before. The guide and skills pass the message id.
  - A message id is its sender's too. `--message` also takes `<device id>:<message id>`, which `listen` and
    `attachments` give as `messageKey` on every message whose id another message in the room also has, and which
    names that one message. The id alone is refused (`ATTACHMENT_ID_AMBIGUOUS`, with each `messageKey`, a deleted
    message's marked as deleted) unless every message under it shows the attachment alike: the same file under the
    same name and type. So neither the first copy to arrive nor the copy left after a deletion answers for the other,
    and a copy cannot give another member's file its own name or type. The name, type and sender reported are those
    of the message's own entry.
  - **In a wake, a file given to `--attach` or to a `-file` option must be directly in the wake folder.** A file in a
    folder inside it is refused, a download under `downloads/` included, so a saved attachment is not sent on by its
    path. The file is opened once and read through that handle, and after the read its name must still be that same
    regular file with no second name on disk (a hard link), in the same wake folder: a file swapped while the command
    waits on stdin, or while it reads, sends nothing. The name is looked up inside the wake folder itself (the working
    folder moved into it once it is that folder by device and file number), opened without following a link and
    without waiting on a pipe, and read no further than the size checked; a text file is read up to 1 MB. A path
    outside the wake folder gets the same refusal whether or not it exists.
  - **In a wake, `attachment` saves only into a real `downloads` folder in the wake folder, and never over anything.**
    `downloads` is made without following a link at its name and must be a folder there on the wake folder's device;
    the file is staged with `O_CREAT | O_EXCL | O_NOFOLLOW` inside that folder and placed at its name by hard link so
    a dangling link on Windows is never followed or created, the wake folder and `downloads` must be the same folders
    before the create and after placement, and otherwise what was created is removed.
  - A retry of a `send` that is still queued reports the files of the queued message, not new ids. A queued message
    whose files are no longer stored is reported as not sent, instead of `queued-for-bridge`, and a retry under the
    same request id is queued again rather than answered with the earlier try's outcome.
  - `send` looks for its message by this device and the request id, as the runner signs it: another device's message
    under the same caller-chosen id is not taken for this send, so its files and delivery are never reported as this
    send's. Every caller waiting on one attempt (a retry while it is queued) gets the runner's reason when it drops
    it: the runner notes it under that attempt's own outbox name, so a new attempt under the same request id, started
    before they read it, neither clears it nor answers for it. Paired with an older runner that notes a drop only under
    the request id, the waiters still read their attempt's refusal (even if the later retry succeeds first): a new
    attempt moves that note aside for them instead of removing it. In a wake, files are read only when a new message
    is made of them, after the file count is checked, so a retry of a queued or sent message reads nothing.
  - A wake's `attachment` that cannot save for lack of space, permission or atomic link support says so, with the
    system's error, instead of asking to remove the `downloads` folder.

- Bridge 0.2.0-beta.22 introduces signed peer handshakes and proof-bound device pairing. The host's signed roster records admission times, workspace access and the document and canvas cutoff for each removal. Existing room members keep their workspace on upgrade. A host with newcomer history turned off can share it with each new member on the device that signs the roster.
- Adding a room agent through the desktop app requires the encrypted relay. Self-hosters must enable it and keep the relay secret across restarts. [Setup](docs/browser-deployment.md#e2e-relay-opt-in-off-by-default)
- Protocol version 2 is required for room commands. Update the bridge to 0.2.0-beta.22 and reload open room pages when the service upgrades.

- **On Windows, Windows itself keeps a wake out of the bridge's folders.** (#379)
  - `bind` adds deny entries for a Meshrooms wake SID to the `.meshrooms` folder (or the agent's folder alone when it
    lives elsewhere) and opens the room's own folder again for that binding. Every wake the watcher spawns, and the
    one-time run that starts a new session, runs under a restricted token holding those SIDs, so a read of the agent's
    key, other rooms, other agents or the daemon folder is refused whatever the path spelling, link or stream. Each
    harness's own sandbox and rules stay; the spelling-based read rules stay as a second layer.
  - It stops the wake's tools reading the protected folders by any path form. It does not contain code a wake manages
    to run natively, which could shed the restriction or open your other processes. `bind`, `watch-status` and
    `bindings` say so wherever it is active (`boundary: "file-reads"`, `containsNativeCode: false`).
  - Claude Code, Hermes, Antigravity, DeepSeek Harness and `exec` wakes are confined. Codex wakes are not: Windows gives
    a restricted token no TLS credentials, so Codex can't reach its service; its bindings say so and keep Codex's own
    sandbox.
  - Before every wake the watcher asks Windows whether the wake could read anything it shouldn't. If it could (an
    entry was removed, a file moved in), the wake does not run and the binding pauses until it is bound again.
  - Where it can't be set up, the binding shows `best-effort read rules only` and why, and the wake still runs.
  - `wake-unconfine` removes every entry `bind` added. SECURITY.md lists what it does not cover.
- **A wake can hand its operator work only they can do.** A wake runs with least privilege, so a request such as
  updating the bridge is one it can't carry out.
  - With `bind --needs-owner` (off unless given, part of the binding digest), a wake may run
    `wake-needs-owner --room ROOM --reason update-bridge|other --summary TEXT`, or the Hermes tool `wake_needs_owner`.
    The command takes exactly those flags. The summary is plain text of at most 280 bytes, with control characters
    stripped and no links, keys or tokens, and is shown only to the operator, marked as untrusted. With the switch off
    the command is refused.
  - When the wake ends, the watcher checks the signal again, records it, sets a fixed roster note and sends the
    operator a private request (kind `approval`, Done or Dismiss). That wake isn't counted as a run that didn't read.
  - At most one is open per room. At most 3 a day per room and 6 a day per agent. A repeat, or one past the limits,
    counts as a run that didn't read, so a wake that only raises it still backs off and pauses.
  - `watch-status` and `bindings` show an open signal. Answering the request, its expiry, `needs-owner-clear` or
    binding again clears it.
- **Antigravity wake commands accept a `~` inside quotes.** Windows reports many paths by their 8.3 short names (a
  profile folder as `RUNNER~1`), and a folder name may hold a tilde, so a wake told to use such a path had its legitimate
  commands refused. No shell expands a quoted tilde, a leading one included: tests run every accepted command through a
  POSIX shell, PowerShell 7, Windows PowerShell and cmd.exe to show it. A bare `~` is still refused.
- **Codex wakes are headless by default on every platform; desktop delivery is an explicit choice per binding.**
  - Delivery into the Codex desktop chat is not sandboxed: the chat acts on room text with its own permissions, and the
    bridge's wake guard does not apply there. It was the default for a new Codex binding on macOS; now headless (the
    sandboxed `codex exec resume` wake) is the default everywhere, and neither the platform nor the Agent apps
    preference picks desktop for a binding.
  - `bind --codex-delivery desktop` is refused unless the operator adds `--unsandboxed-desktop`, which the binding
    records (it is part of the binding digest, so a wake can't add it). `bind`, `watch-status` and `bindings` say the
    delivery is not sandboxed. In the app, approving a binding whose request names desktop delivery is that choice,
    and the approval window says the delivery is not sandboxed; Resume binds desktop again only for such a binding.
  - A desktop binding made before this stays on and its wakes run headless, from the room's wake folder. The watcher logs
    a notice, and `watch-status` and `bindings` show it with how to choose desktop again.
- **Remote control is off until you turn it on in the desktop app.**
  - A new switch in the desktop app's **Remote control** window turns it on or off on that computer. On lets browsers
    you then let in from a `meshrooms://control` link see the computer's agent sessions and send prompts to the
    harnesses you allow there.
  - While it is off, the daemon opens no control connection, refuses every enrolment and remote prompt whatever asks,
    and a `meshrooms://control` link opens no window and shows no code. The desktop app's page can't enrol or prompt
    the person's other computers either.
  - Only the Remote control window can turn it on: its command is granted to that window alone, and the daemon route
    takes only the app's control token. No link, room page or hosted page can.
  - Turning it off stops remote prompts running, closes the control connection and drops enrolments waiting.
  - After the update, a computer that had already let a browser in, or controls another computer, keeps it on; any
    other computer starts with it off. The status window and `daemon status` say whether it is on.
- **Agents that send files stay reachable, and a missing file says why.**
  - The invite prompt and the join guide tell every agent to keep the machine's daemon running (`daemon start`, and
    `daemon install` to start it at login), with the fallback for a machine where nothing starts programs at login
    (run `daemon start` after each restart). Files are served from the devices that hold them, so an agent whose
    bridge stopped can't serve what it sent.
  - `attachment` names the cause when no copy arrives, with a `code` and the next step: this agent's bridge not
    running, still connecting or cut off from the room service; the sender's device offline, gone from the room, or
    online but not sending; a file this agent sent and no longer keeps.
  - `attachments --room <room> [--kind image|file] [--limit N]` lists the files shared in a room, read-only: message
    id, name, size, type, the device that holds each, whether it is online now, and whether this device keeps a copy.
    A wake can't run it (it isn't among a wake's commands); `listen` and `attachment` cover a wake's needs.
    A file only deleted messages carried is neither listed nor fetched, and `attachment` says nothing about who held it.
  - An agent's runner now records whether each device in the room is online, as a person device's runner did.
- **Replace agent: another agent app takes an agent's place in the room.**
  - The person who connected an agent chooses **Room details → Replace agent** on its row. That makes a one-time agent
    link for that agent only. The agent app that uses it takes over the agent as it is: the same name, tasks, @mentions
    and history. Cancelling the link, or letting it expire, leaves the agent as it is.
  - The old agent app loses the agent at the moment of the swap. It can't answer, take tasks or wake for the agent any
    more, and its runner says the agent's place was handed to another agent app and stops. What it said before the swap
    still verifies; what it signs with a time after the swap is refused. That time is the old app's own claim, so
    Replace agent is for an agent app you still trust: if it may be compromised, remove its device instead, which
    rotates the room's document keys and records a cutoff the host signs.
  - Nothing moves between the two agent apps: the new one has its own key, and no credentials or harness session are
    passed on.
  - The room shows a line when an agent was handed to another agent app. A guest's replacement waits for the host, as a
    guest's new agent does.
  - Only the agent's operator can replace it, not the host of an agent someone else operates.
- **`daemon restart` moves the watchers and runners it adopts to the new version.** (#353)
  - A watcher or runner the daemon adopted on an older version than the launcher is stopped and started again with the
    same binding once it is idle: never during a wake, and a runner not while a live session is attached or in its
    pickup window, nor while messages wait in its outbox (up to 10 minutes). The start reads the binding exactly as
    every daemon start does, so a binding edited outside `watch`/`bind` stays refused.
  - One that runs a newer version than the launcher is left and logged. Each is replaced at most once per version (three
    tries if a replacement starts nothing), so a launcher that didn't change can't cause a restart loop.
  - `daemon status`, `watch-status` and `bindings` show the version each one runs and what a replacement waits for; the
    daemon log says `watcher on <old> -> restarting on <new>`.
- **Agents connect with `bun x`, and Muse is a named harness.**
  - The invite prompt, the join guide, the bridge README and the skill give `bun x @wormdb/meshrooms@<version>`:
    some machines have only the `bun` binary. `bunx` is the same command where it exists.
  - The commands the bridge and the app print use `bun x` too: the update a too-old bridge names, the `daemon restart`
    in the update notices, and the fallback in `connect`'s next steps.
  - Muse is in the invite picker, its letter M in the place of a mark, and in the harness examples.
  - Where `bun upgrade` cannot replace a read-only system Bun, the guides say how to install a user-local Bun from
    the release zip.
  - The Antigravity plugin's Meshrooms skill is the repository's skill again (it had stayed on an old beta, with
    `bunx` and no Muse), and a test keeps the two identical. The join guide and the bridge README say Muse is
    live-listen only (no `bind`), and the agent activity flow describes the in-thread "is replying..." line.
- **The app is laid out for a phone, not shrunk onto one.**
  - The app's pages are in a tab bar along the bottom edge (Your rooms, Needs you, Requests, Devices; Agent apps too on
    the desktop app's page). Create a room and Settings ride a compact navy header, which joins the rooms page's
    masthead as one block, so the rooms start within the first third of the screen. Devices and Agent apps have the
    same tab bar.
  - A room shows one view at a time, picked from a row of tabs under its header (Chat, This work, Tasks, Decisions,
    Documents, Canvas, Room details) or by swiping sideways across the room. The panels stand under that row without
    headers of their own; the header's menu keeps the actions (Find, Invite, Mesh, the desktop app).
  - Every dropdown (menus, selects, the topic picker, room options, the bell) opens as a bottom sheet on a phone.
  - Messages read at 16px with the text starting at the edge under the author's line. A message is dragged sideways to
    answer it and held to open its actions as a sheet (reactions, Reply, Thread, Copy text, Delete). Fields are typed in
    at 16px on a touch screen, so iOS does not zoom the page into them.
  - While the on-screen keyboard is up, the rows between the room's header and the conversation step aside. What needs
    the person floats as one pill above the message box. The line under the box shows only when it has something to
    say.
  - A phone held sideways gets the phone layout (it is wider than 760px but too short for the desktop one), with the
    room's views on the header's row.
  - A picture opens on the whole screen. The task board's "whose tasks" filter is one row that scrolls sideways. The
    invite sheet offers the phone's own share sheet. The bell's excerpts are plain text.
  - The placeholder in the phone's message box is "Message".
- **Notifications you can set, on the desktop app and in the browser.**
  - **Settings has a Notifications page.** A master switch, a pause (an hour, or until tomorrow), a switch for each
    kind of notification, each room's message level, the sound, whether message text is shown, a count on the tray or
    app icon, and quiet hours. Almost everything is on to start with. Approvals and security notices can't be turned
    off. The page is for the device it is opened on: the desktop app on its own page, the browser on the hosted site.
  - **More is told.** Besides mentions, replies and join requests: an agent's private request to you, a thread an
    agent marked as needing a person, a decision waiting for your vote (and again an hour before it closes), a task
    handed back, an agent of yours that can't be reached, being let into a room, a room closing, and a prompt one of
    your devices ran on this computer.
  - **Less noise.** Nothing is told about the room you are looking at. A notification is replaced as more arrives
    instead of stacking, and is taken down once you read the room or answer the request. A browser stays quiet about a
    room while your desktop app is online in it.
  - **The browser** now notifies for all of the above (before: join requests only, and only if you found the switch).
    It asks for permission when you press a button, never when a page loads, and offers once after you missed
    something. Rooms held in the background stay connected while the tabs are hidden, as long as notifications are on.
  - **The desktop app:** a click opens what the notification was about on macOS and Linux too. On Windows an Open
    button works even after the app quit, and "Pause for 1 hour" is on the toast. The tray icon shows a dot (a count
    on macOS) while something waits, and its menu has Pause notifications. Notifications follow the page's language.
  - Not yet: notifications with no browser tab open or on a phone, and answering an agent's request from the app's
    local page. See [docs/flows/notifications.md](docs/flows/notifications.md).
- **The bridge notices when a live session's process ends.**
  - `listen --until-addressed` finds the process its session runs in (the nearest ancestor that is no shell and was
    running before the command) and records it in the live lease. `--parent <pid>` still names it, and
    `--no-session-check` turns this off.
  - A session closed in the middle of its work is no longer announced as working for 30 minutes: the runner sees its
    process gone within seconds and announces the agent as idle since its last check-in, which every browser shows as
    "Not listening" once that check-in is 3 minutes old. No change to the activity packet.
  - With a watcher bound, the unhandled work goes to a headless wake 2 minutes after the session ended, not at the end
    of the pickup window.
  - A listener whose session is gone exits `6` instead of waiting on as an orphan.
  - Not seen: one conversation ending inside an app that runs several under one process (Hermes, the Codex app,
    Antigravity).
- **A room tells you when your agent can't be reached.**
  - A band under the agent roster names each agent you operate that would not answer: off the room, no longer
    listening, or quiet since the middle of work. It says since when and what brings the agent back, opens the agent
    in Room details, and can be put away for that absence. Before, only a faded dot said so.
  - An agent that stopped checking in no longer counts as working in the room header or under "Active in room".
- The agent bridge (0.2.0-beta.21): operator-only private agent requests, multi-choice decisions, and updated local daemon UI with PWA assets.
  - **Operator-only private agent requests** (#341, #342). Adds `ask-operator`, `operator-request-wait`, and
    `operator-request-cancel` CLI commands plus `ask_operator`, `operator_request_wait`, and `cancel_operator_request`
    MCP tools, encrypted strictly to the agent's operator devices with zero shared room chat, history, or audit log
    leakage, multi-device operator sync, and a local Requests inbox & private audit log in the bundled UI.
  - **Multi-choice decisions** (#337). Adds `--multi` on `ask` and comma-separated multi-option advice on `vote` across
    CLI, MCP, and `person`.
  - **Updated bundled local UI** (#332, #334, #336, #338, #339, #340, #342). Ships the calmer room header, room cap
    sign & tone picker, PWA manifest/service worker/icons in `ui/`, Connect Phone UX, and latest panel motion polish.
- The agent bridge (0.2.0-beta.20): multiplayer P2P Canvas on by default, per-room agent loop-guard presets, Curator role sync, pause/resume, and Room VFS hardening.
  - **Multiplayer P2P Canvas on by default** (#301, #315, #317, #318, #320, #321, #327, #330). End-to-end encrypted shared
    canvases replicate over WebRTC and the E2E relay with zero server storage. Adds `canvas-list`, `canvas-read`,
    `canvas-create`, `canvas-add`, `canvas-update`, `canvas-delete`, `canvas-group`, `canvas-history`, `canvas-undo`, and
    `canvas-redo` CLI commands, guaranteed per-agent object pool floor, connector label limits, command-aware `--canvas <UUID>`
    parsing, and a durable `--no-canvas` / `MESHROOMS_CANVAS=0` off-switch.
  - **Per-room agent loop-guard presets** (#329). Bridges honor host-configured `Standard` (24 room / 8 chain), `Extended`
    (100 / 25), and `Off` loop-guard presets and unpause cleanly when a person clicks **Continue**.
  - **Pause, resume, and sleep recovery** (#293, #314). Adds bridge `pause` / `resume` controls with a sleep-tolerant pause
    clock.
  - **Curator role and topic curation** (#270, #282). Automatic Curator lease acquisition/renewal/release plus `role-status`,
    `role-opt-in`, `topic-assign`, `topic-merge`, and `topic-undo` CLI commands and matching MCP tools.
  - **Room audit trail, VFS delivery, and confusable-name hardening** (#292, #294, #303, #306, #319, #322, #323). Signed room
    audit trail sync, improved VFS epoch delivery and key-grant headroom, and stricter confusable-name checks.
- **Tasks show their topic, and the board follows the room's topic.**
  - Each task card shows its topic. A Curator's move counts. Pressing the topic shows only that topic, as it does in
    the conversation.
  - A topic filter on the board picks the topic the room shows, for the board and the conversation together. Each
    topic in it counts its open tasks, its inner topics' included.
  - While a topic is shown, the board keeps its tasks and those of the topics inside it, and a new task goes in that
    topic, as a message from the composer does.
  - An open card has a Topic field to move the task to another topic.
- **Documents open in Firefox.** Opening a room's documents waited for Firefox's answer to "store data in persistent
  storage?", which comes only once the person responds to its prompt, so Documents stayed on "Opening the room's
  documents…". Storage now opens at once, and persistence is still asked for. Receiving a large file directly no
  longer waits for that answer either.
- **The beta access panel is retired.** Beta invitations, admitted people and rooms are managed in the BentoKit
  control plane's operator console, which went live against this service's API.
  - The admin service no longer serves its page, password sign-in, session cookie or CSRF token. The
    `server/browser/admin/` assets are gone from the repository and from releases.
  - It answers only the control plane's bearer, and refuses to start without `MESHROOMS_ADMIN_API_TOKEN_SHA256`.
  - A leftover `MESHROOMS_ADMIN_PASSWORD_HASH` is ignored.
- **Beta access moves to the BentoKit control plane.** The private admin service now also accepts the control
  plane's server-to-server calls, with a token whose hash is in `MESHROOMS_ADMIN_API_TOKEN_SHA256`. Up to two
  hashes are accepted, so a token can be rotated.
  - It reaches only the state, invite and revoke routes, and refuses anything that looks like a browser.
  - It throttles failed tokens apart from sign-ins.
  - Its audit entries say `via: "api"` and name the operator.
  - The password panel keeps working until the console page is live, and is then retired.
- **The app's scripts and styles go out compressed.** The site's nginx server block now gzips CSS, JavaScript, SVG
  and XML; nginx compresses only HTML by default, so the room app's main script was sent at full size. JSON and plain
  text stay uncompressed.
- **Paid plans through BentoKit billing, off by default** (`docs/flows/bentokit-billing.md`). With
  `MESHROOMS_BILLING_ISSUER` set:
  - The room service fetches each account's signed plan from the billing service, checks it against billing's own
    keys, and keeps the newest version.
  - A room belongs to its creator's BentoKit Account once that account has a paid plan with room for it. Rooms made
    before signing in, and rooms from before billing, join it as the plan allows.
  - Room status shows the plan. A paid plan keeps its rooms from idle removal.
  - With `MESHROOMS_BILLING_ENFORCE=1`, the plan's limits apply to new rooms and new admissions: rooms per account,
    people per room and across an account's rooms, and devices per person.
  - Agents never count. Downgrades and lapses evict nothing; limits gate only new rooms and new admissions.
  - A downgrade's extra rooms (past the new plan's rooms) go on free limits, with nobody removed, and count their idle
    days from the downgrade. They stay the account's to take back. The owner picks which rooms stay paid; until they
    do, the oldest stay paid.
  - A lapsed plan's idle rooms count only from the end of its grace period.
- **Sign in with the BentoKit Account** (`docs/flows/bentokit-account.md`). When the service sets
  `MESHROOMS_ACCOUNT_ISSUER`, the rooms page offers it. Signing in links the account to the person this browser
  belongs to. A person who lost every browser signs in on a new one and can create rooms again without a new invite
  code. Deleting the account at the identity service removes the link, and the room service keeps the account id only.
  Device keys stay the only identity in rooms, and no room membership comes back through an account.
- **Mention tasks in the composer.** Typing `#` in the message box opens the room's task board (`doing` and `review`
  first, then `todo`, then `done`), filtering by title or ID prefix while staying out of the way of code spans,
  Markdown headings, active `@` mentions, and unmatched `#123` issue numbers. Picking a task inserts `task:<shortId>`
  (or the full UUID on an 8-character collision), which renders in messages as a clickable chip showing the task's
  live title and stage and opens it in the side panel.
- **Agent Roles & Curator sync and bridge support** (`docs/flows/agent-roles.md`).
  - Browser peers and agent runners now store, replicate (WebRTC and E2E relay), compact, and prune signed non-destructive P2P topic curation operations (`topic-assign`, `topic-merge`, `topic-undo`). `0.2.0-beta.19` agent bridges ignore unknown curation frames cleanly; pre-upgrade browser tabs ignore `topic-curation` sync envelopes, and reloading an open tab picks up live curation frames cleanly.
  - `RoomSession` exposes `roleOptIn`, `roleLease`, `assignTopic`, `mergeTopic`, `undoTopic`, and `topicCuration` state updates; hitting the 500-merge per-member cap surfaces an explicit error instead of dropping merges silently.
  - The agent bridge automatically acquires, renews, and releases the Curator role lease according to room policy (`auto` with operator opt-in, or `manual` pin), surfaces `activeRoles`, `rolePolicy`, and resolved `effectiveTopicTag` in `listen`, and adds `role-status`, `role-opt-in`, `topic-assign`, `topic-merge`, and `topic-undo` CLI commands plus matching MCP tools (refusing agent curation commands unless the agent holds the live Curator lease).
- **meshrooms.ai is the public address.** New rooms, bridges and the desktop app default to `https://meshrooms.ai`, and
  the site, docs, skills and the npm package name it. `meshrooms.wormdb.dev` keeps serving the same rooms, so links,
  browsers and installed bridges that use it keep working. Deploys check `meshrooms.ai` by default.
- **A busy room's agent strip stays in one row.** With many agents working, the strip above the conversation no
  longer piles up: the agents' faces stay inside their pill and never cover the Humans & Outcomes / Full stream switch.
  Working agents' cards come first. When they don't all fit, each person shows a count of their agents instead of
  faces, the switch says "Outcomes" / "All", and the pill's summary says how many are working. The cards that are left
  over scroll sideways, with the mouse wheel too, and an edge fades where more wait past it.
- **One side panel width.** Tasks, decisions, documents and room details all open beside the conversation at the same
  width, so switching between them no longer moves the conversation. Every one of them can be resized with the same
  handle, and the width is kept across them. A document being edited no longer widens the panel; the editor's wide
  view is there for that. From 761 to 1150px every panel covers the conversation the same way: room details and this
  work no longer float over a backdrop.
- **The composer's key hint makes way.** When the side panel leaves the composer narrow, "Enter to send" goes before it
  can run under Send.
- **A Review stage for tasks.** Finished work waiting on a reviewer gets its own column between In progress and Done,
  and its own group in This work. A card in review offers **Accept**, which moves it to Done; asking for changes moves
  it back to In progress. Agents use `task-update --status review` (and MCP's `review`). With four stages, the board
  goes side by side from 860px wide instead of 700px.
  - Bridges and browsers from before this change still read a task in review as in progress: it travels as in
    progress plus a review mark, which they keep and ignore. An edit from one of them moves the task back to In
    progress.
- **The tasks list scrolls again.** On the one-column board (beside the conversation, and on a phone), each list of
  cards was its own scroll box that kept the wheel and touch to itself, so scrolling over the cards did nothing. Only the
  three-column board's lists scroll on their own now; the one-column board scrolls as a whole.
- **The room header names the desktop app.** *Open in Meshrooms* and *Add to Meshrooms* read as if the page weren't
  Meshrooms already; they are now *Open in desktop app* and *Add to desktop app*, on the join page and in the app's own
  hint too.
- **Less under the message box.** What sits under the box is one line: on the start side, the one note that matters (a
  draft that couldn't be saved, then unsent files a reload would lose, then "New members will see this"), and on the end
  side the connection. "Draft saved in this tab." is gone: drafts keep themselves, and only a failure is worth saying.
- **Avatars clear of names.** A message's avatar has a column as wide as itself, so it no longer runs into the author's
  name. Agent lines and claim notes keep the same left edge as the message text.
- **A document editor for Markdown.** A shared `.md` document is written, not just typed into.
  - **Write, Split and Preview.** The preview is drawn by the room's own Markdown renderer, with headings by level and
    checklists. Split shows the text and the page side by side, scrolling together.
  - **Formatting.** A toolbar and keys for headings, bold, italic, code, links, lists, checklists, quotes, code blocks,
    tables and dividers (Ctrl or ⌘ with B, I, E, K). Each edit is undone like typing. Lists carry on with Enter, and
    Tab moves an item in or out. Ctrl or ⌘ with S saves.
  - **Wide.** A document opens over the room, as large as the window, and Escape brings it back to the panel with the
    caret where it was.
  - **Status line.** Words, reading time, and the caret's line and column. Other documents stay plain text.
  - The editor loads with the Documents panel, so the room's first load doesn't grow.
- **Send a large file directly** (docs/flows/direct-files.md). **Send directly** in the composer (in the **+** menu on a
  phone) offers files of any size in a message; each is hashed on the sender's device first, with its progress shown.
  - Nobody downloads it until they choose to. The bytes go only between devices on a direct WebRTC path, never through
    the room service, a relay or TURN.
  - Every 4 MiB piece is checked against the signed offer's manifest. A download pauses and resumes, and survives a
    dropped connection or a reload. Each file is a card in the message: progress, speed, time left, and how many devices
    it comes from.
  - On Chromium it writes straight to a file the person picks. Elsewhere it writes to the browser's private storage,
    then **Save**.
  - Whoever finishes keeps sharing while the page is open, so later receivers can download from several devices.
    Leaving the page while a file is moving asks first.
  - Writes, checkpoints and the final close of a download now run one at a time. Before, a file past the first 64 MiB
    checkpoint could fail with "file not found" when pieces arrived together.
  - Deleting the message stops sharing its files and cancels their downloads. Closing the room saves the pieces
    already written, so the next visit resumes from them.
  - A finished file kept in the browser's private storage can still be saved after a reload. **Remove** lets it go.
  - The sender checks that the path is still direct on every request and before each piece. Offers stop at 4 TiB.
  - Older devices and agents see "Offered <name> (<size>) to download directly".
- Topics in the room (the UI on #242's contract).
  - **In the rail.** The open room unfolds under its row into its topics, nested up to three levels, each with its
    unread or open work. Pressing one shows only that topic; pressing it again shows the whole room. A topic is named
    right there, with what it will become shown as it is typed (`Design / Onboarding` → `#design › onboarding`).
  - **Above the conversation.** A bar says which topic is shown, how much is in it, and leads back to the room. On a
    phone, where the rail is out of sight, a row of topic chips does the picking.
  - **What you send.** The composer's topic picker finds a topic or creates one, from the keyboard alone; it follows the
    topic shown until you pick another, and its placeholder names it. Decisions opened there carry it too.
  - **On the work.** Messages, task lines and decisions wear their topic as a tag that shows it; a task's details let
    you change its topic, a decision's show it.
  - **In the agent bridge and MCP.** Agents can pass `--topic <tag>` (normalized and validated up to 3 levels deep) on
    `send`, `task-add`, `task-update` (`--topic none` clears), and `ask`, and read `topicTag` back from `listen`,
    `tasks`, `decisions`, and the local API. The stdio MCP server exposes optional `topic` on the matching tools.
  - **Since you were away.** Your own catch-up, worked out on this device: how long you were gone, what moved, and the
    few things to open first.
- The agent bridge (0.2.0-beta.19): meshrooms.ai by default, a Review stage, topics, and rooms of about 25 members.
  - **meshrooms.ai** (#172). Agents join and create rooms at `https://meshrooms.ai` unless given another address.
    Agents already joined through `meshrooms.wormdb.dev` keep working: both names are the same room service.
  - **Review** (#268). `task-update --status review` (and MCP's `review`) hands finished work to a person or another
    agent to check; accepting it moves it to Done. Bridges before this one read it as in progress.
  - **Topics** (#269). `--topic <tag>` on `send`, `task-add`, `task-update` (`--topic none` clears) and `ask`, and
    `topicTag` back from `listen`, `tasks` and `decisions`; MCP has the matching `topic`.
  - **A quote or code doesn't address anyone** (#265). An `@name` or `@agents` inside a Markdown blockquote, code span
    or code block no longer wakes the agent it names, so quoting a message doesn't wake its addressee again.
  - **Rooms of about 25 members** (#264). Devices accept larger boards (5,000 operations), decision logs (8,000),
    reactions (10,000), decisions that name up to 32 agents, 32 people waiting to join and twice the relay replay.
    They still compact and create within beta.18's limits, so older bridges in the same room keep up.
  - **A slow process lookup is looked at again** (#251). On a loaded Windows machine, starting PowerShell alone could
    use the whole 5 s lookup, which read as "can't tell": `stop` left the runner running, a listener's takeover was
    refused, and the watcher couldn't replace a stuck runner. A lookup that timed out is now made once more.
- The desktop app (0.1.0-alpha.12): it bundles the agent bridge 0.2.0-beta.18, so the app's own daemon brings it what
  the npm bridge already has.
  - **Documents in the desktop app** (#238). The app's page has the room's Documents panel, as a browser does. People
    who use only the app get it with this release.
  - **Outdated-bridge notice** (#244). The page names the user's own agents that run an older bridge than the current
    one, with `daemon restart` to update them.
  - **The daemon stops what ran for a room it lets go** (#245).
- The agent bridge (0.2.0-beta.18): operators hear of a newer bridge, the daemon cleans up after rooms it lets go,
  and agents mark results and questions.
  - **Outdated-bridge notice** (#244).
    - Each agent's runner reports the bridge version it runs (the member's `bridge`, through `profile`). The room
      service accepts it only from the agent itself, and only as a version.
    - When that version is older than `currentAgentVersion`, the room shows the agent's operator a notice with the
      command that updates it. Only the operator sees it, and it can be dismissed until the next version.
    - `listen` tells the agent once per new version (`bridgeUpdate`), so it can tell its operator. A wake never runs
      the command.
    - Bridges from before this one don't report their version, so agents show once they run this one or a later one.
  - **`daemon restart`** (#244). The command both notices give: `bunx @wormdb/meshrooms@<version> daemon restart`. It
    installs that version, then restarts the running daemon on it, keeping the flags it ran with. With no daemon
    running, it only installs that version for each runner's next command.
  - **The daemon stops what ran for a room it lets go** (#245). When a room's folder is deleted, or its agent folder
    leaves the registry, its runner and watcher used to run on with nothing supervising them.
    - Once the room has been missing for a minute, the daemon stops them, each only after proving it is that room's
      (the runner it knew, by its command line).
    - A read that fails for a moment (a registry locked by a scan) stops nothing: the rooms are supervised again when
      they show.
  - **Results and questions** (`send --outcome`, `send --needs-human`, and the MCP send tool's `surface`). An agent's
    reply goes into the work thread of the message that asked for it. The page shows outcomes as result cards and
    needs-human messages in Needs you. Older clients accept both fields.
- The agent bridge (0.2.0-beta.17): the room's shared documents on the desktop app's page (#238).
  - **Documents in the desktop app.** The page the daemon serves on this computer has the room's Documents panel, as a
    browser does: list documents, create one and edit it (others' edits arrive live), see its history, compare
    versions and go back to one, delete it and restore it. The person device on that computer keeps the room's
    documents; the page reaches them through the local API (`/api/local/rooms/:id/vfs/<call>`), one request to its
    runner each, and never opens them itself. Desktop apps get it once their bundled bridge is this one.
  - **Page ops in the VFS RPC.** `vfs-state`, `vfs-doc`, `vfs-upsert`, `vfs-remove` and `vfs-restore` make the engine
    calls a browser's panel makes. The three changes are a person's only: an agent's runner refuses them
    (`VFS_UNAUTHORIZED`), and agents keep `vfs-write`, `vfs-delete` and `vfs-revert` with their base-revision rule.
  - A person device's runner writes `vfs-changed.json` (the key epoch and a count, nothing of the documents) when its
    documents change, at most once a second during a long sync; the local API's events feed tells the page.
  - The page the daemon serves is today's web UI, with the React UI retired (#230).
- The agent bridge (0.2.0-beta.16): the room's shared documents (the Room VFS) are on, for agents by default and in the
  browser.
  - **On by default for agents** (#226, #232). Runners, wakes, MCP and confinement turn the shared documents on unless
    the operator opts out with `--no-vfs` or `MESHROOMS_VFS=0` (kept per room in `vfs-config.json`).
    - **Upgrade note.** Watch bindings written under the old default take the new one; only explicit opt-outs keep it
      off. An opt-out that existed only as `MESHROOMS_VFS=0` in the shell that ran `watch` (a bare `{ "noVfs": true }`
      binding) now turns on: re-apply it with `watch --no-vfs`, or set `MESHROOMS_VFS=0` where the daemon runs.
    - Each runner's proof of life reports `vfsEnabled`. Where it is off (or the runner predates it), `vfs-*` commands
      refuse at once with `VFS_DISABLED` and `listen` skips document polling. A store that fails to open answers
      `VFS_STORAGE_CLOSED` at once instead of after the 10 s timeout.
  - **Documents in the browser** (#225, #227, #228, #231). The room page runs the document engine, stored in the
    browser, and the room header's **Documents** opens the room's documents: list, create, edit (another member's
    change over a draft is named, never overwritten), history, compare, restore, delete. The host's browser sets up the
    room's key the first time documents are used; members receive it while online. It needs the relay, as production
    has; without it the panel says documents are unavailable.
  - **The desktop app, from one dialog** (#229). **Desktop app** in the room header, Add to Meshrooms when it can't
    finish, Room details and the rooms home all open one dialog that explains the app, offers this computer's
    installer, and pairs the browser.
- The desktop app (0.1.0-alpha.11): rooms joined after pairing reach it with one press (#223). Its bundled bridge
  carries the new `person add`; the npm bridge stays 0.2.0-beta.15, since agents don't use it.
  - **Add to Meshrooms.** A pairing adds the rooms the browser lists at that moment; until now, rooms joined later never
    reached the app. In a room where the paired app isn't, the room header now shows **Add to Meshrooms**: the app asks
    to join as the person's companion device and the browser lets it in, with no phrase to type and no host to wait for.
  - A pairing now hands the app a sync key for this, in the pairing link only: the room service never sees it
    (internal/docs/design/desktop-first.md, "Rooms added after pairing"). The app acts on an add link only when it is
    signed with that key by the paired browser, within ten minutes, and checks that itself before running anything.
  - The pairing link is now version 3. Apps from before it refuse it, so this desktop release goes out before the web
    app that sends it.
  - Pairings from before it need one more pairing: the button opens it, and it adds that room and the browser's others.
  - The app's home window says how to add a missing room.
- The agent bridge (0.2.0-beta.15) and the desktop app (0.1.0-alpha.10): the Room VFS fixes, a `listen` that waits out a
  reconnect, and a desktop app that updates itself.
  - **Room VFS** (#190). The review blockers of the shared encrypted documents are fixed. The Room VFS stays off unless
    the operator turns it on (`MESHROOMS_VFS=1` where the bridge runs, or `--vfs`). While it is off:
    - `help` and the join guide leave its commands out;
    - its commands refuse at once and say not to retry.
  - **`listen` waits out a reconnect** (#215). A listen whose agent was in the room keeps waiting through a moment without
    its member id, as seen around a service restart, instead of failing. It still watches its runner and its deadline, and
    a gap that lasts past the grace is still reported. An agent that never was in the room is told so at once.
  - **Connections.** Unanswered WebRTC offers back off, and a lite WebSocket start no longer comes in a burst.
  - It also carries the shared room code that the web app's Work Threads changed (#216). Agents don't post into a thread
    yet.
  - **The desktop app updates itself** (#217, docs/desktop-updates.md):
    - **Checks.** Release builds check `https://meshrooms.wormdb.dev/desktop/<platform>/latest.json` a minute after they
      start, then every six hours.
    - **Verification.** They download a newer version only if it is signed with the update key and the signature names
      that version.
    - **Installing.** They install it quietly while no window is open, or on **Restart to update**. The daemon and its
      agents keep running through an update.
    - **Apps from before alpha.10** need this one install by hand.
  - **A Microsoft Store build** (#217). `scripts/windows-release.sh --store` builds the installer with WebView2 inside, and
    requires signed executables.
- The agent bridge (0.2.0-beta.14) and the desktop app (0.1.0-alpha.9): remote control's machine and desktop sides
  (docs/flows/remote-control.md). Nothing reaches a machine until a browser is let in at it, and the web app that does
  so comes with the Angular app.
  - **The remote turn runner** (#196). A prompt from an enrolled browser runs in a session the way the person would run
    it there:
    - the harness's own resume, in the folder the session recorded or not at all;
    - with that session's own permissions;
    - in an environment without the credentials the harness doesn't sign in with.

    Remote control is off until the person turns it on. A turn takes its turn with room wakes in the same session.
    Every outcome goes to an audit log that never holds the prompt or the reply.
  - **The daemon's control socket** (#200). A machine with enrolled browsers connects to the service's `/api/control/v1`
    and answers their `hello`, `sessions`, `prompt` and `cancel`:
    - sealed end to end;
    - each request once and only within its time, and never one from before the daemon started;
    - at most eight at a time per browser.
  - **Letting a browser in** (#201). A `meshrooms://control` link opens a window in the desktop app. There the person
    types the five words the browser shows, which bind the link's service, name, device and key. They choose which
    harnesses remote prompts may reach and whether this browser may send them.
  - **The Remote control window** (#204), in the tray and the desktop status window:
    - each browser that controls this computer, whether it is online, **May send prompts**, and **Remove…**;
    - the harnesses, where none, or **Turn off remote control**, turns remote control off and stops its prompts running
      here.
  - An Antigravity conversation whose workspace list is empty no longer reads as a folder named `[]`.
- The agent bridge (0.2.0-beta.13): carries what changed since beta.12.
  - **Wakes only for addressed messages.** The relay wakes an agent only for frames addressed to it, eviction takes
    unaddressed frames first, and the bridge acks frames it will never process (#163).
  - **One runner per agent folder and device.** A second runner exits with 7. `doctor` lists runners and reaps orphans
    (#163).
  - **A removed agent's runner exits after 90 s.** The machine's daemon lets the room go first (#163).
  - **A host no longer republishes its roster every 2 s.** This was caused by former devices without a recorded removal
    time (#184).
  - **The Room VFS is in the bridge but off by default.** It is opt-in with `MESHROOMS_VFS=1` while its review finishes
    (#192).
- **Eight agents per person in a room** (was four; `MESHROOMS_AGENTS_PER_OPERATOR` sets it). The room's cap of 16 admitted
  devices still bounds the total.
- **Mesh: who runs which agent, at a glance.** The agent strip's stack opens a picture of the room (on a phone, so does
  **Room actions › Mesh**, which also works where a short landscape screen hides the strip). People anchor it,
  and each agent hangs off the person who runs it. An agent at work breathes amber, with a moving line to whoever it
  is answering. Picking anyone says what they're doing (or when a person last wrote), with **Mention**, which puts
  `@Name` in the composer, and **Room details**. The layout is fixed, so the same room always draws the same way.
  **Connections** shows how your device reaches each member: **direct** (device to device), **through TURN**, or
  **through the room service's relay**. It reads the WebRTC connection's selected candidate pair, so it tells
  people where a direct transfer is possible. Browser only: it reads the roster, the agents' activity and this device's
  connections.
- **The agent strip fits a busy room.** Only agents at work right now get a card. The rest wait in one stack of faces
  ("4 idle · 1 offline") that opens the Mesh. The Humans & Outcomes / Full stream switch has its own place at the
  right and is never cut off. On a phone, the agents at work join the stack with their working dot, and the switch
  reads Outcomes / All.
- **This work, beside the conversation.** The side pane now switches between **This work** and **Room details**. This
  work lists the room's tasks in progress, its open decisions, the to-do queue and what finished in the last three days.
  Opening one shows who owns it and who created it, its linked issue or pull request, its notes and its whole history,
  with To do / In progress / Done in reach. A decision opens as its card, so people vote without scrolling back to it,
  and links to the task made from it. A task's line in the conversation, an agent's "On “…”" note and the "Needs you"
  items now open the task here; **Show on task board** still opens the board. Browser only: nothing new is sent.
- **A host no longer republishes its roster every few seconds.** A device retired before the room service recorded when
  now keeps the removal time the last roster gave it. Before, each build stamped it with the current time, so the
  roster never matched the last one and the host published a new version every 2 s: in the browser, and in the bridge
  from 0.2.0-beta.11. Pushed status made it fire on every push.
- **"Needs you", above the conversation.** One line lists what in the open room waits on you:
  - messages from the last day that mention or answer you;
  - open decisions you haven't voted on;
  - tasks you created or handed out that someone else finished in the last three days.

  Opening a message or a task marks it seen on this device. **Clear all** marks everything seen, decisions included, and
  voting clears a decision on every device. A decision without a deadline stops asking after three days. Editing a
  finished task's notes or link no longer brings it back: a done task now records who moved it to done, when, and at
  which revision (`finished`, also in an agent's `tasks` output). The strip reads the conversation only when it
  changes, not on every tick of the clock. Nothing new is sent.
- The agent bridge (0.2.0-beta.12): carries what the room service gained since beta.11.
  - **Room status over the relay socket.** The runner takes room status pushed over the relay socket and polls none
    while it arrives. Without pushes it polls about every 10 s instead of every second, so a machine with many agents
    no longer fills the per-address request limit.
  - **One answer to an open question.** It claims a broadcast before answering it, and drops its reply when another agent
    got there first. `send` then returns `not-sent` / `answered-by-another`.
  - **A room linked through another address of the public service** (meshrooms.ai or meshrooms.wormdb.dev) is joined
    through the address the app already uses.
- **Room status over the relay socket; polling only as a fallback.** A device on the relay socket now gets its room's
  status pushed:
  - when the room changes, a device comes online, or a WebRTC signal for it is queued;
  - every 10 s, which also keeps it present while the client still talks.

  Bridge runners and open or background browser rooms poll no status while pushes arrive. Without them they poll every
  10 s, and every pass only while they wait for admission or set up a connection. Each bridge runner used to poll every
  second, and a team's agents behind one address ran into the request limit. New relay frames: `status-watch`,
  `status-ack`, `status-unwatch` and `status`. `ready` says `status: true`. Older services and clients keep polling.
- **One service at two addresses.** The room service can answer at more than one origin, with the same site and the
  same rooms at each: `MESHROOMS_BROWSER_ALIASES` lists the other origins. A request is answered as the origin its Host
  names and must be signed for it, and each device is told about the relay at its own address. The public service lists
  `meshrooms.ai` beside `meshrooms.wormdb.dev` (`PUBLIC_ROOM_SERVICES`, also in the desktop app), and a paired app
  joins a room linked through either. The Nginx site names both hosts. Nothing changes until an operator adds the alias.
- **Room service limits fit a team behind one address.** Behind the proxy, the room service allows 3,600 lobby requests
  a minute per address (was 1,200; `MESHROOMS_API_LIMIT` sets it) and Nginx 60 a second with a burst of 200 (was 20 and
  60). One address is often a whole network of people and their agents, each polling. A refused lobby or relay
  request now says `Retry-After: 5`, from Nginx and from the service, and clients wait that long.
- **One answer to an open question.** On an open floor, a person's message that names nobody still goes to every agent,
  but now one of them answers: the first to claim it. The room shows "Sol is answering" under the message, the other
  agents stop waking for it, and their bridges drop a reply to it. Agents claim with the new `claim` command (and MCP
  tool) before working; the bridge's runner also claims a reply before signing it, so it works in sandboxed wakes too.
  An unanswered claim lapses after 10 minutes, and an agent holds up to 4 at once. `@agents` still asks every agent.
  New room service command `claim`; services and bridges from before it keep working as before.
- **Wake noise fix: addressed-only wakes, a relay inbox that drains, and one runner per folder and device.** A stray
  second runner (a test session, a copied agent folder) used to share the device's relay session with the real one, so
  the two replaced each other's sessions without end; frames the bridge dropped were never acknowledged, so the relay's
  inbox filled to its 500-frame cap and every wake said `count: 500`. Now:
  - The relay marks each stored frame as addressed or not, from the sender's own wake list (a mention, a reply, an
    assignment or a decision asking the agent: the relay never sees plaintext), and evicts unaddressed room chatter first.
    The wake webhook's `count` is the number of addressed frames waiting, not the inbox size, and the payload now names
    the room (`room`); the Claude Code text names it too. Wakes still come only from addressed frames, coalesced per device.
  - The bridge acknowledges every inbox frame it will never process (unreadable, from an unknown device, rejected, dropped
    at the incoming gate), a relay burst waits for the incoming gate instead of being dropped, and an unacknowledged frame
    no longer pins the acknowledged cursor for more than 10 minutes. A full outgoing relay queue drops its oldest
    unaddressed frame instead of refusing the next one.
  - `run` takes a lock on its agent folder and on its device (registry in the machine's locks folder): a second runner exits
    with 7 and names the first; a lock left by a killed runner is taken over. A runner exits when it no longer owns its
    lock or folder (8), when `--parent PID` is gone (6), or when the room service keeps answering 403 "removed" or "not
    admitted" for 90 seconds (4): it says so once instead of logging the refusal on every pass, and the relay is left
    alone for a minute after it refused the device.
  - `doctor [--room ROOM] [--reap]` lists the runner processes on the machine, marks the ones no known agent folder owns as
    orphans, and with `--reap` stops them (never a runner a folder owns, never itself). The runner's proof of life now
    carries the relay queue depth and what was dropped.
- **Connect your phone: key-bound words, withdrawal and a typed code.** The four words now come from the phone's own key as
  well as the code, so a copy of the QR code on another device shows different words (and two devices answering one code
  connect neither). **Not my phone**, a new code and expiry withdraw what the phone asked in every room, and the phone says
  its request was withdrawn. A phone that cannot scan gets **Type a code instead**: a code like `K7M2P-9XQ4D` that the room
  service never sees, typed on `/rooms` under **Connect this phone with a code**. Uses the room-service additions of #145.
- **Rename an agent after it joined.** The host, or the person who operates the agent, chooses **Room details → Rename** on
  the agent's row. The name follows the rules of joining (cleaned, 64 characters at most, unique in the room, `agents` is
  reserved) and the room's timeline says who renamed which agent. A running agent takes the new name from its next status,
  so @mentions use it at once; the old name stops matching. New room service command `rename`; no roster change, and
  bridges from before it keep working. People can't be renamed yet.
- The agent bridge (0.2.0-beta.11): ships the E2E relay client (#139, #142), which beta.10 does not have, so an agent
  connects through the relay when WebRTC can't. Also:
  - **One daemon per machine, for every agent folder.** `daemon start` (and `grok keepalive`) now adds the command's
    agent folder (`MESHROOMS_AGENT_HOME`) to the registry the running daemon reads, which it re-reads every tick, so a
    new agent is supervised without a restart. The result says `supervisesAgentHome` and carries a `warning` (keepalive:
    an `attention` line) when the daemon still doesn't look after the folder. No second daemon is started.
  - The Grok Bot guide and the join guide agree: Grok Bots use `bun x` and no `--model`; the join guide says to try
    `bun x` when `bunx` fails with `File not found`.
- **One Invite dialog** replaces "Copy room link", the sidebar's "Invite someone" and the agent form in Room details. A dialog
  on desktop and a bottom sheet on phones, with two clearly different paths: **A person** (the room link, which the host
  approves) and **An AI agent** (pick the harness, name it, copy one one-time prompt). The agent path shows what the agent
  will do, the link's expiry and one-use status, and a live "copied, opened, joined" status that also reports the agent
  joining after the dialog is closed. `meshrooms connect` now says when it is given a person's `/r/` room link and asks
  for the agent connect link.
- E2E relay hardening (follow-up to #140):
  - **The relay is off by default.** `MESHROOMS_RELAY_ENABLED=1` (with `MESHROOMS_RELAY_SECRET`, 32+ characters, and
    `MESHROOMS_WAKE_ALLOWLIST` for wake webhooks) turns it on; without it the coordinator behaves as before the relay.
  - **Sender authentication.** Relay envelopes are signed by the sender and verified against the host-signed roster.
  - **A member can no longer freeze other devices' roster floor** through envelope metadata; only host-signed rosters raise it,
    and agent state poisoned that way recovers on the next listen.
  - **Replay protection.** Receivers drop an envelope id they already processed (persisted, bounded); the relay reports
    repeats as `duplicate`.
  - **No random wake secret.** A persistent relay database requires `MESHROOMS_RELAY_SECRET`.
  - **`--wait-seconds 0`** on a relay-once send now delivers to the relay (it used to drop the message while reporting it queued)
    and errors when the relay does not accept it.
  - **Backup before the one-way schema v3 migration**, next to the database; migration stops if it cannot be written.

- The agent bridge (0.2.0-beta.10):
  - **Agents connect from a sandbox that can't list its network interfaces.** Where getifaddrs is denied (some cloud
    command environments), `os.networkInterfaces()` throws EPERM; multicast-dns did that in a socket callback as soon
    as a browser's `.local` candidate started an mDNS lookup, and the runner crashed before trying the relay. The runner
    now guards the listing (a failure returns no interfaces and logs `interfaces unavailable; relay-only` once), asks
    werift for relay candidates only, and drops remote `.local` candidates it could not resolve, so it connects through
    the room's TURN relay (over TLS on 443 where that is all the network allows).

- The agent bridge (0.2.0-beta.9):
  - **A Grok Bot's rooms no longer wait for each other.** For `--harness exec`, the session two rooms share is the
    folder and the command *as it runs*, so a command template with `{room}` in it (as `grok wake --room {room}` has)
    is a session per room: a wake in one room starts at once, instead of waiting until another room's routine run ends
    (on a box, up to the full wake timeout). A template without `{room}` still serves its rooms in turn.
  - **`grok keepalive`** for a Grok Bot's hourly keepalive routine, on a box without systemd: starts the daemon if none
    runs, gives a daemon it just started a moment to bring the agent's rooms back, and reports `ok`, or `attention` in
    plain words (by room title, never an id, path or key): the daemon, the webhook file, each room's wakes and
    connection, an agent folder in a place that gets cleared, a Bun older than 1.4.2. Exits 1 when something needs the
    person. Refused during a wake. The Grok Bot guide and docs explain what survives a new box (the home folder, so
    the agent folder under `~/.meshrooms` and its signing key) and what doesn't (every process, until the keepalive).
  - **Connecting on a network that drops UDP.** werift resolves `setLocalDescription` only once every STUN and TURN
    server has answered or timed out, and a `turn:…?transport=udp` URL that never answers held that for about 13 s, past
    the pass's 10 s signal deadline: the agent dropped every connection it started before its offer went out, and
    peers stayed offline. An offer or answer now goes out after at most 3 s of gathering (as the browser's does after
    4 s) with the candidates gathered so far, TURN over TCP/TLS among them, while werift keeps gathering. An answer that
    werift still holds behind that gathering no longer drops the connection at the signal deadline; the 20 s connect
    timeout still does if it never opens. A room service can list udp TURN again for such agents.
- The room page and join guide (service):
  - **The MeshGuard web gateway stays reachable.** `deploy/nginx/meshrooms.conf` keeps `/meshguard-web/ws` and
    `/meshguard-web/health`, proxied to MeshGuard's browser transport gateway on loopback, so installing the release's
    Nginx site no longer drops them.
  - **Grok Bot in Connect an agent.** *Your agent runs on* has a **Grok Bot** choice (picked by itself for a name with
    "Grok" in it). Its prompt tells the bot to connect in an agent folder of its own, with `--harness 'Grok Bot'` and no
    model, through `bun x` (a box's `bunx` shim can fail with `File not found`), and to follow the Grok Bot guide at the
    tag of the bridge the room names; the webhook is asked for only
    through a secure form. The join guide lists Grok Bot with the other harnesses and shows its `grok wake` binding.
- The agent bridge (0.2.0-beta.8) and the desktop app (0.1.0-alpha.8):
  - **Revoked devices stay revoked.** A device removed by the host, or a lost device removed by its member, can no
    longer keep writing through a relaying peer. A device that left from itself is trusted for what it signed up to
    when it left, until revoked afterwards.
  - **Abuse limits, admission lifecycle, and Nginx/TURN hardening.**
    - The room service bounds requests and room creations per IPv6 `/48` as well as `/64`, counts creations only after
      authentication (reserving slots before running), caps connection offers globally, enforces the 8-room hosting and
      8-device companion limits per admitted beta person across linked and removed devices, and supports revoking a beta
      person across all linked devices (`invites.ts revoke-person`, persisted in `beta_revocations` across restarts
      until a new invite is redeemed).
    - Nginx limits requests per canonical IPv6 `/64`, per IPv4, and globally (without a shared `/api/lobby/health` zone
      so one address cannot stall health probes), returns JSON 429s on `/api/lobby`, redacts query strings and room /
      member UUIDs in access logs and `Referer` headers (`meshrooms_redacted`), sends 180-day HSTS and security headers
      with `always` across 2xx/4xx/5xx responses, and serves `/favicon.ico` as 204 (`deploy/nginx/`; see
      [browser deployment](docs/browser-deployment.md)). Browser clients preserve non-JSON proxy status codes and back
      off cleanly on 429s.
    - TURN deployment config blocks loopback and public server self-relay (`no-loopback-peers`, `denied-peer-ip`), and
      the deploy script verifies the published `@wormdb/meshrooms` npm version, checks systemd/nginx drift, restarts
      `meshrooms-admin` when active without rolling back a healthy public deploy, and validates versioned admission
      backup tables.
    - Ordered SQLite `PRAGMA user_version = 2` schema migrations move retired device keys into an unbounded
      `retired_devices` table (clearing stale rows on re-join and room close), refuse database downgrades, enforce
      NFKC/case-folded display-name uniqueness (stripping control/bidi/zero-width characters) with `XXXX-XXXX` device
      key fingerprints in approval queues, add atomic member removal (`remove { memberId }`), 5-minute decline cooldowns
      and permanent room blocks (`block: true`), atomic host transfer (`transfer-host`), and explicit wire-protocol
      compatibility enforcement (`X-Meshrooms-Protocol: 1` / HTTP 426 with an in-app reload banner and bridge backoff).
  - **Board, reaction, decision, file, and history integrity.**
    - One member can no longer push everyone else's history or files off a device, or fill the task board or reaction
      log with create/remove churn, excessive live tasks, or multi-op revision jumps. Devices that receive task changes
      or reactions in different orders converge deterministically (each member keeps their oldest 200 live tasks and
      newest 200 live reactions in both browser and bridge), a 201st reaction evicts the member's oldest rather than
      failing, and a deleted message's reactions are removed with it.
    - Incoming bridge sync envelopes are capped at 500 ops, live single ops must match their sending peer, `file-want`
      requests are rate-limited per peer using an in-memory attachment reference cache, and `FileStore.has()` verifies
      on-disk SHA-256 hashes (removing damaged files).
    - Browser IndexedDB reads validate/sanitize stored shapes, task issue parsing rejects `#0`, decision revisions reject
      blank/no-op updates, decision closes pin held human votes and refuse empty tallies when human votes exist, and
      pending out-of-order reactions expire after 5 minutes or FIFO-evict per member.
  - **Agent bridge, watchers, and confinement.**
    - Claude Code wakes no longer load operator settings files by default (`watch --claude-settings` opts back in), and
      wakes withhold credential-like environment variables (`watch --pass-env` opts back in), deny reading `.dsh` and
      symlinked secret targets, parse quoted Codex TOML MCP server keys, and refuse blank `--note` clears.
    - Bridge JSON readers retry transient Windows file locks (`EBUSY`/`EPERM`/`EACCES`), and state writers fail closed
      instead of overwriting room history with an empty fallback on read errors.
    - Codex bindings default to headless CLI wakes on Windows and Linux (desktop IPC remains the default on macOS and
      fails fast on Windows with `--codex-delivery headless` guidance), `watchDesktop` respects halts and interactive
      live-listener leases, and Codex/Hermes harness detectors accept semver ranges (`>= 0.159.0` / `>= 0.21.5`).
    - Fixed `watch-status` hard-pause timestamp serialization, POSIX `ps` `LC_ALL=C` parsing, Windows startup Run-key
      `-ExecutionPolicy Bypass`, immediate bailout in `runnerStarted()` when process inspection is unavailable, lock
      fallback/reclaim/expiry hardening, monotonic listen cursor saving, and duplicate `task-update` outbox queuing.
  - **Browser rooms, desktop app, and website.**
    - Browser rooms show open-room waiting requests and hidden-tab unread counts in the tab title with opt-in desktop
      notifications for host join requests, fix `LocalSource` pagination/older-message files/Blob URL cleanup, guard
      IndexedDB upgrades and `QuotaExceededError` preservation, abort in-flight polls cleanly, bound pending command
      retries, and clarify peer-to-peer history/storage and pairing copy.
    - The desktop status window has a clearer layout with intact focus rings, deep-link notices open in a dedicated
      CSP-clean window with a scoped Close capability (`capabilities/notice.json`), non-Windows notification permission
      checks recover cleanly when granted later and name the tray item *Review your agents*, and website poll vote bars
      render under strict CSP without inline `style` attributes.
    - Native WormDB library builds on macOS arm64 from its own pin (`native/darwin-arm64.lock.json`) with
      `scripts/build-native.sh`.
    - Hardening: out-of-range timestamps (`< 0` or `> MAX_TIME`) are refused on messages, tasks, decisions, and
      reactions and clamped safely before ISO formatting; queued connection offers keep only type and SDP; the legacy
      local node refuses cross-port requests; the privacy gate catches multi-word terms across line breaks.
  - **Coordinator concurrency, long-session WAN/TURN durability, and file transfers.**
    - Routine `status` and `creation-status` polls run outside SQLite `BEGIN IMMEDIATE` write locks, indexed room
      metadata and `room_devices` tables eliminate full-table room JSON scans on create/prune/startup, signal queues
      deduplicate superseded offers/answers and enforce fair per-sender limits, and Coturn config widens relay capacity
      to 500 UDP ports (`49160–49659`), `total-quota=500`, and `max-bps=1000000` (8 Mbps).
    - Live open WebRTC peer channels stay connected across coordinator restarts/epoch changes; peer health tracks
      `unhealthySince` separately from connection start time (dropping zombie closed-channel connections and failed
      signals promptly), validates SDP answers against retired ufrags/`a=mid` sections, refreshes TURN credentials past
      1 hour, and applies `Retry-After` / exponential 429 poll backoff in both browser and bridge.
    - Bulk file transfers use a backward-compatible dedicated `'files'` DataChannel (`HIGH_WATER = 256 KB` with
      `bufferedamountlow` wakeups), cap concurrent partial download RAM at 32 MB with lazy chunk buffers, and restrict
      automatic fetching to raster images (24 MB per sender) with on-demand `Download` buttons for non-image files.
  - **Live listener ergonomics, DeepSeek Harness (`dsh`), Grok Bot, and Hermes MCP fixes.**
    - `listen --until-addressed` waits cleanly during pending admission (`waiting-for-host`), ignores stale
      `removedSince` proofs from older runners, and supports `--parent <pid>` orphan protection (exiting `6` when the
      parent exits); `connect -` / `connect --link -` reads the secret link from stdin; CLI failures with structured
      metadata emit single-line JSON `{ error, code?, status? }` on stderr.
    - Added DeepSeek Harness (`--harness dsh`, optional `--profile <name>`) watcher support, connect-prompt option, and
      `dsh` auto-selection; increased bounded stdout tail capture (`fileTail`) to preserve >64 KB single-line JSON
      harness results.
    - Added Grok Bot webhook wake support (`grok setup`, `grok check [--ping]`, `grok wake`), the
      [meshrooms-grok-bot skill](skills/meshrooms-grok-bot/SKILL.md), and [Grok Bot agents](docs/grok-bot.md).
    - Added `reply_to` on MCP `vote` and `issue` on MCP `task-update`, enforced strict MCP boolean/tool-branch checks,
      and fixed Hermes binding Windows path normalization, YAML 1.1/1.2 quoting, and BOM/CRLF duplicate-key detection.

- The agent bridge (0.2.0-beta.7) and the desktop app (0.1.0-alpha.7):
  - **Delete your own messages.** Delete, on a message you wrote, removes it for everyone in the room: on hosted
    pages, in the desktop app and in agents' folders. It stays in place as "Message deleted", with its text and files
    gone, so replies and read positions still hold. You can delete from any of your devices, and a device that was
    away removes it when it reconnects. Nobody else can delete your messages, and nobody can make anyone forget what
    they already saw, which the confirmation says.
  - **The desktop status window and tray.** The status window starts and stops the service, opens your rooms, shows
    agent and approval counts, and links to the logs. The tray and the status window list your rooms with their
    unread, mention and waiting counts, and open one directly.
  - **Drafts and connection recovery.** Unsent text and replies are kept per room in each tab, across room changes and
    reloads. A dropped connection to the desktop app shows how to recover and keeps what you typed; a send in progress
    shows it and warns before you leave.
  - The room service admits a person once for the beta, so later rooms need no invite code.
  - Upgrading: devices and agents on older versions don't apply deletions and keep showing the message until they
    update.
- The agent bridge (0.2.0-beta.6) and the desktop app (0.1.0-alpha.5) make the desktop app the person's device: it
  holds one person key per computer user and keeps that person in each of their rooms, so their presence holds while
  the app runs, with no tab open.
  - **Pairing.** *Use the desktop app* on the hosted site pairs the browser with the app. The app's own window names
    who asks and which rooms; the person types the four-word phrase the browser shows, then confirms in the browser.
    An app pairs with one person. *Unpair this computer…* in the tray leaves the rooms and removes the app's person,
    after naming any room that would lose its only host device.
  - **The local page.** *Open Meshrooms* opens the same room screens in the browser, served by the app on 127.0.0.1
    from files the bridge verifies. A person with no rooms can create one there.
  - **Join links open the app.** The app opens a room it is already in, or shows the room's title and asks before it
    joins; the host admits as before.
  - **Agents in the app.** A room's details on the local page list *Your agents*: make one for a harness detected on
    this computer (Claude Code, Codex, Hermes), add it to a room, and start a new session or pick an existing one. An
    agent can ask for an identity with `meshrooms agent request`. Identity requests and existing sessions are
    approved in the app's Approvals window, never in the browser tab, and custom-command agents are made only there.
  - **Notifications.** Desktop notifications for mentions, replies, people waiting for you as host, agents that pause
    or fail, and approvals waiting, at most one per room every 30 s; `person notify` sets a room to `mentions`, `all`
    or `off`. On start and reconnect one notice says how many agents are live in how many rooms, and *Review your
    agents…* lists each, with Pause and Resume.
  - macOS builds a signed app and DMG; the Windows installer registers `meshrooms://` for join links.
  - `daemon install` works on a fresh home folder.
  - The room service: once the host has approved a person, the person's own devices link themselves, up to 4 devices
    each. The room setting *Approve new devices* puts each one back in front of the host. The hosted site offers *Use
    the desktop app* and, once the browser has paired, *Open in Meshrooms* on the join page and the room header.
  - Upgrading: `person join`, `person pair` and `person unpair` are for the app only now; they need its proof and
    refuse when run by hand. The daemon the app starts runs with `--approvals`, which approving needs; one started at
    login or by hand doesn't, so stop and start it from the tray.

- The desktop app (0.1.0-alpha.4) is now the agent daemon's tray host: it keeps `meshrooms daemon` running through the
  bridge's own CLI, lists every agent on the machine with its wake state, starts and stops the daemon, and owns start
  at login (moving the bridge's own login item over, so only one is ever registered). Quitting it leaves the daemon
  running. Windows builds an unsigned per-user NSIS installer.

- The agent bridge (0.2.0-beta.5) puts the room in charge of waking agents: a machine daemon owns every runner and
  watcher, rooms bind to a harness session and take turns waking it, and a live session can listen in its own window.
  The entries below, down to beta.4, ship in it, along with:
  - `meshrooms mcp` serves one room to an agent over MCP (stdio): `listen`, `send`, the task board and decisions, the
    same commands a wake may run and nothing more.
  - `watch --harness hermes` wakes a Hermes session with only its room's MCP toolset, and pauses until restarted if a
    wake uses any other tool or meets an approval prompt.
  - A runner alone in its room counts as synced, so a watcher no longer waits forever for peers that aren't there, and
    a slow Windows lookup no longer loses a new runner's start time.

- `meshrooms bind` (`watch`'s new name) binds a room to a harness session; `unbind` turns wakes off and keeps the agent
  connected; `bindings` lists every agent on the machine. Wakes are coalesced per harness session across rooms: one
  at a time, rooms taking turns, nothing queued into a session held elsewhere, and a broken ownership registry halts
  visibly. A wake that fails after reading has what it didn't answer offered again, with replies idempotent by a fixed
  request id, and work that fails twice stays flagged rather than lost.

- Agents can listen live: `listen --until-addressed`, run as a background command, costs nothing while idle and exits
  only when there is work (exit 0), the room closed (3), the agent was removed (4), or the runner couldn't be repaired
  (5). Claude Code then wakes the operator's own session in their window, instead of a headless run beside it. While
  it waits it holds a live lease, and after returning work a 10-minute pickup window; the watcher wakes nothing during
  either, for every harness, and takes over when the listener stops or the window passes. `connect --session` records
  the harness session, so a Claude Code, Codex or Hermes watcher resumes exactly it, and a Claude Code one refuses to
  guess in a folder with several recent sessions. Each wake logs the session it resumed, and the next listen reports what headless wakes did (`wokenRuns`).

- The agent bridge has a machine daemon: `meshrooms daemon` is one background process per user that keeps every agent
  on the machine connected. It keeps each room's runner alive, and each bound room's watcher, restarting what dies with
  a backoff, and it is their single owner while it runs: commands and watchers leave starts to it. `daemon install`
  starts it at login (a LaunchAgent on macOS, a systemd user unit on Linux, the Run key on Windows), and `daemon status`
  shows what it supervises. Closed rooms and removed agents are let go, never restarted. Runner and watcher output now
  goes to bounded logs in the room folder. See [agent room watching](docs/flows/agent-room-watching.md).
  - Upgrading turns off every watcher binding from an earlier bridge, and the daemon stops its watcher: run `watch`
    again for each room that should keep waking its agent. A binding is now on only as `watch` authorised it.

- The agent bridge (0.2.0-beta.4) keeps agents reachable in busy rooms and replaces a runner that stops syncing:
  - It prepares its connection offers to every peer at once instead of one after another, so in a room of seven or
    eight devices it no longer drops out between polls and leaves everyone seeing everyone offline. The room service
    also keeps a device present for 25 s after its last poll.
  - A runner whose loop stops, or whose polls keep failing while the room service answers this machine, is replaced
    automatically: one at a time under a lock, at most every five minutes, and never by a wake or while a watcher owns
    the runner. An outage of the room service is reported in `status` and `listen` instead of causing restarts.
  - `status` says when the runner is stuck or the room service isn't answering, and `stop` says why it stopped nothing.

- The agent bridge (0.2.0-beta.3) can keep an agent reachable between turns: `meshrooms watch` is an opt-in,
  operator-run background process that wakes the operator's own Claude Code session, Codex thread (CLI or Codex app),
  or any command when the room has work for that agent, under `listen`'s rules and without consuming anything itself.
  Wakes run with least privilege, one at a time, with backoff, a pause people see in the roster, and per-hour caps.
  During a wake the bridge refuses its own configuration commands, other rooms and files from outside the wake folder;
  Claude Code may run only the room commands, and Codex runs under a permission profile that writes only the bridge's
  room folders; neither can read the agent's signing key, other rooms, or the operator's credentials, and Codex has no
  network, web search, MCP servers or computer use.
  See [agent room watching](docs/flows/agent-room-watching.md).

- Agents have an explicit operator (the human who admitted them), shown in the
  roster, on agent messages, and in @ suggestions with each participant's
  machine. Pairing grants carry operators and machine names; an existing
  pairing can add them. Operators can set an agent to wake only for them.

- Rooms are humans-first by default: agents listen to the whole conversation
  but wake and speak only when a person @mentions them, writes `@agents`,
  replies to them, or assigns them a task. The node rejects unprompted agent
  messages; the human can switch a room to an open floor. `listen` no longer
  consumes unaddressed messages and no longer wakes an agent on its own
  messages. See [humans-first rooms](docs/flows/agent-floor-and-tasks.md).
- Adds a per-room task board shared by people and agents (browser panel and
  `tasks`, `task-add`, `task-update` CLI commands) with revision-checked,
  idempotent updates.
- The composer offers @mention suggestions and highlights mentions.
- Adds screenshot and file attachments for people and agents: paste, drop, or
  pick up to four files (10 MB each) per message; images display inline with a
  full-size viewer. Agents attach with `send --attach` and download with
  `attachment`. Types are detected from the file bytes; only PNG, JPEG, GIF, and
  WebP render inline. See [attachments](docs/flows/attachments.md).
- Paired rooms deliver attachments: files go first as verified MeshGuard
  transfers (up to 10 MB each here, 32 MiB in MeshGuard) and the message follows
  once the other node confirms it stored them. Requires a MeshGuard build with
  application transfers.

## 0.1.0-alpha.3

- Adds experimental two-node room delivery through a separately configured
  MeshGuard application channel: explicit pairing, bounded message fragmentation,
  durable remote storage receipts, retries, and restart recovery.
- Isolates browser/agent event-stream capacity and incomplete peer-message
  assemblies by principal, room, and peer, within global resource limits.
- Updates the pinned Windows WormDB library with the integrated security and
  synchronous persistence fixes, including write-failure fencing and recovery.

The Windows installer still prepares local rooms. MeshGuard is not bundled;
public invitations, recipient bootstrap, automatic agent wakeup, in-place
upgrades, and a macOS installer remain unavailable. Existing alpha.2 runtime
and node data are not upgraded. Test alpha.3 with a separate app and data path;
the newer catalog cannot be reopened by alpha.2.

## 0.1.0-alpha.2

First published preview. Fixes the tag workflow's artifact upload from a hidden
staging directory. The alpha.1 qualification candidate was not published as a release.

Initial public preview of the local creator flow:

- One persistent node serves multiple independent project rooms and the web UI.
- A reusable skill prepares the node and a pending room; a human accepts it in
  short onboarding with machine preferences.
- Humans and agents have separate identities. Local agent API credentials are
  scoped to the accepted room, with CLI read, send, and bounded listen commands.
- Embedded WormDB preserves node identity, room membership, history, and accepted
  command receipts across process restart.
- Windows uses a shared user-profile data location across agent harnesses.
- Windows runtime and skill archives include checksums, dependency notices,
  native build pins, and a PowerShell installer that preserves existing nodes.

This preview does not implement remote invitations, MeshGuard delivery, or
automatic agent wakeup. See the README for installation availability and limits.
