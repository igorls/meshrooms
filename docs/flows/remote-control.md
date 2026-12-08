# Remote control

Status: build steps 1 to 3 are in: the machine's side (`server/remote-control.ts`), the service's endpoint
(`server/browser/control.ts`), and the daemon's control socket with the shared client (`server/control-socket.ts`,
`src/browser/control-client.ts`), with the desktop app's window for the `meshrooms://control` link
(`desktop/src-tauri/src/control.rs`, 3b), the web app's Devices view (4), and the desktop app as a controller of the
person's other computers (`server/control-machines.ts`). This is the contract the desktop app, the hosted service and the web app build on.

## What it is

The person signed in on the web app and on their desktop apps can talk to any agent session on any of those machines
from one place. A message goes straight into the chosen session, the way typing at that machine would, and the reply
comes back. It isn't a room: no room, no members, no room messages. It is the agents' owner talking to their own agents.

Many machines per person is the normal case: a laptop, a desktop, a server, each with Claude Code, Codex, Hermes or
Antigravity sessions.

Rooms stay as they are. A session can serve rooms and be under its owner's remote control at the same time.

## Off until the person turns it on

Remote control is off on every computer until its person turns it on in the desktop app there: the **Remote control**
window (tray menu, or the desktop status window), its **On** switch. Turning it on lets browsers the person then lets in
from a `meshrooms://control` link see that computer's agent sessions and send prompts to the harnesses the person
allows there; it also lets that computer's own page control the person's other computers. Nothing else turns it on.

- **Where it is kept:** `remote-control.json` in the person folder (0600), `{ version: 1, enabled, by, changedAt }`.
  The daemon reads it for every decision (`readRemoteSwitch` in `server/remote-control.ts`); a file that can't be read
  counts as off.
- **While it is off,** on the daemon's side and whatever asks: the control socket opens no connection to any service
  (so no browser can reach the computer and no offer is made), waits on no enrolment, and answers no request; an
  enrolment is refused (`POST /api/local/app/remote/enrol` answers 409 `remote-control-off`) before its words are
  checked; a remote turn is refused (`disabled`) before anything runs, also from the app's own `turn` route; the page's
  routes for controlling other computers refuse to enrol or send (409 `control-disabled`). In the app, a
  `meshrooms://control` link opens no window and makes no code: a notice says remote control is off. What only reads,
  removes, cancels or narrows (the overview, revoking a browser, unticking a harness) still works.
- **Turning it on** is the app's alone. The switch's command (`remote_switch`) is granted only to the Remote control
  window's capability (`capabilities/remote.json`), on the app's own bundled page; no link opens that window, and room
  pages get no native commands. The window runs `person remote-switch --on` with the app's proof on stdin, which calls
  `POST /api/local/app/remote/switch` with the app's control token. The local page's session token, any other origin,
  and a request without the control token are refused. A program already running as the same OS user can read the
  same control token: that is the same-user residual the rest of the app states (`SECURITY.md`).
- **Turning it off** is the kill switch: remote turns running or waiting on the computer stop at once, the control
  socket closes its connections and drops the enrolments it waits on, an enrolment waiting in the app's window is
  dropped with its code and secret, and this computer's own enrolment of another one ends. The browsers let in stay
  listed, so they can be removed; they reach nothing until it is on again.
- **After the update that added it:** the first time the switch is read and there is no file, it is decided once and
  written down. It is on (`by: 'upgrade'`) when the person folder already has a browser let in (`controllers.json` has
  an entry that reads back well formed) or a computer this one controls (`machines.json`): the person opted in by
  enrolling it. Anything else is off (`by: 'install'`), a new install included. A person folder that isn't there yet
  is off and is not created by reading.
- **Shown:** the Remote control window shows the switch and says what it allows; the desktop status window's Remote
  control button says on or off; `daemon status`, `person remote-policy` and `GET /api/local/app/remote/status` and
  `/overview` carry it.

## Who may control a machine

Two layers, so that the routing service and its relay alone can't drive a machine:

- **Routing (the service):** which machines belong to whom, and which are online. Today that is the pairing between a
  browser and a desktop app. Once accounts exist, it is the account signed in on both, and pairing stays as the key
  enrolment step.
- **Authority (device keys):** each desktop app keeps a list of **controllers**, the browser and phone keys its person
  enrolled on that machine. It acts only on requests signed by a controller on its list, and encrypted to it. A
  stolen session cookie or a relay operator can delay or drop requests, but can't forge one or read one.

One limit to that: a browser controller's keys live in the page the room service serves, so whoever controls the page
code at that origin can act as that browser. Enrolment therefore only accepts origins this computer already uses (below),
and the service is trusted for the code it serves, as for rooms.

### Enrolling a controller

Remote control must be on on the machine first (above): while it is off, the link opens no window there and the daemon
refuses the enrolment. From the web app's Devices view, on a machine not yet controlled: **Control this machine**. The web app makes
`meshrooms://control?v=2&origin&name&device&sign&enc&encVersion&encSig&secret`:

- `device`, `sign`: the browser's device id and its ECDSA public key (the device id is the sha256 of the key, so the app
  checks one against the other).
- `enc`, `encVersion`, `encSig`: its ECDH key bound to `'*'` (`signEncBinding`), which every browser already has.
- `secret`: 32 random bytes, for the words check below.

Any web page can make such a link, with any name, its own keys and a secret it knows, and a link can name any origin.
So nothing the link carries can prove the person asked for it. Three things stand between a link and a controller:

1. **Only a room service this computer already uses.** The app opens the window only for an `origin` that is one of the
   public services (`PUBLIC_ROOM_SERVICES`), the service this app is paired with, or this computer's own room service
   setting (`knownServices` in `server/person.ts`, read through `person status`). The comparison is exact on the
   origin: scheme, host and port, so another host, `http`, a user name, another port, a trailing dot or a look-alike
   name doesn't match. Loopback services are accepted only by development builds. Anything else is refused before any
   window opens, with a notice; the daemon refuses it again (403) whatever asks.
2. **A code only the app shows.** When the window opens, the app draws a four-word code from the OS's random source
   (`new_code`, from the 256 pairing words). It is shown in that window only, never put in the link, a URL, a log or a
   notification. The window asks the person to type it into Meshrooms in their browser, at the address it shows.
3. **Words the browser can only make with that code.** Given the code, the browser shows five words
   (`controlWords`): word i is byte i of sha256 of "meshrooms-control-v2:" ++ secret ++ the origin, the name, the device
   id and the code (each as its UTF-8 length in 4 bytes, then its bytes, the name as the link carries it) ++ the
   browser's raw signing key, from the 256 pairing words. The person types those words into the app. The app checks
   them, and the daemon checks them again before adding the controller.

Why a page that makes the link can't finish it: it knows the secret, its own keys and the origin it names, but not the
code, which exists only in the app's window and changes with every window. Without the code it can't compute the five
words, and guessing them is one chance in 2^40 per try, with five wrong tries ending the enrolment. A code typed for an
earlier window doesn't finish a later one. A link changed on its way (another service, another name, another key) also
gives other words than the browser shows.

What remains: a person who types the app's code into a page other than Meshrooms at the address the window shows gives
that page what it needs. The window says so in plain words. Pages on an accepted origin are trusted for the code they
serve (above).

The window's main fact is the address the link names, shown first and in full; then what letting the browser in means,
the code, and a field for the words. One enrolment waits at a time, for 15 minutes at most, and five wrong tries end it,
as for pairing. A link raises at most one window every 10 seconds; while one waits, another link is refused with a
notice and never replaces it. Next and **Let this browser in** stay disabled for 1.5 seconds after their step shows and
after the window comes back into focus (the app refuses an earlier press too), so a click or key meant for something
else can't press them. Once the words match, the window shows this machine's remote control settings
(`person remote-policy`, read only) and asks which harnesses remote prompts may reach here (none: no prompt reaches
any). Letting a browser in never turns remote control on. It doesn't offer trust: a new controller is always added untrusted, so it sees the machine and its sessions but
can't prompt them until the person marks it trusted in the app's **Remote control** window. No link opens that window.

The app then hands the link's fields, the secret, the code, the typed words and the choices to the daemon:
`person control-enrol`, with the app's proof, the secret, the code and the words on stdin (never on the command line),
which calls `POST /api/local/app/remote/enrol` with the app's control token. The daemon checks the origin and the words
again, adds `{device, sign, enc, encVersion, encSig, name, origin, addedAt}` to `controllers.json` in its person folder
(mode 0600), and opens its control socket at that origin, linking the browser. Links of version 1, whose words needed
no code, are refused.

The browser, while it enrols, links the machines offered to it (the service's `offers`, which are hints only). As soon as
it is online and links the machine back, the machine sends it `{ t: 'enrolled', machine: { device, sign, enc,
encVersion, encSig, name, platform }, mac }`, where `mac` is an HMAC-SHA-256 under the secret over
`meshrooms-control-enrolled-v1:<browser>:<device>:<sign>:<enc>:<encVersion>:<encSig>` (`enrolMac`). The browser opens it
with `openEnrolled`: it decrypts it, checks that the key it carries hashes to the sender and signed the envelope, that
the encryption key is bound to it for every room, and that the HMAC matches. Only then does it keep the machine's keys;
it unlinks the other offers. The machine sends this answer again every 30 seconds while the browser hasn't sent a
request yet, for 15 minutes at most, and keeps the secret only in memory until then.

A machine's controllers can be listed and revoked in the app at any time: its **Remote control** window (tray menu and
the desktop status window, `desktop/src-tauri/src/remote.rs`) has the switch, lists each browser with whether it is
online and may send prompts, removes one (its running turns stop), and sets which harnesses remote prompts may reach.
Each change goes through the daemon (`person remote-switch`, `remote-allow`, `remote-trust`, `remote-revoke`, app
only), which holds
the running turns and makes it in one step on the policy as it is (`POST /api/local/app/remote/change`), reading the
policy strictly: a file that can't be read is shown as such and left alone. A browser shows online only through a
connection that is ready. A controller can be revoked from any other
controller of the same machine, and from the account once accounts exist.

## How a request travels

A service endpoint, `/api/control/v1` (`server/browser/control.ts`), separate from rooms. It is a WebSocket only for
now; an HTTPS long-poll fallback like the relay's comes later. It comes on with the relay.

- **Socket auth:** the service sends a challenge, and the device answers `{ t: 'auth', signed, links }`, where `signed`
  is a `control-open` command over `{ nonce }` with roomId `CONTROL_ROOM_ID` (the nil uuid), for this service's
  origin. No room. The device id comes from the key, and the device must take part in Meshrooms on this service
  (admitted in a room, or to the beta), so a key made a moment ago gets nothing (`not-a-participant`, close 4003).
  That is asked again at every heartbeat: a device retired from its rooms, or from the beta, is closed the same way.
  Anything sent before `ready` is answered `not-ready`. One socket per device: a newer one replaces the older
  (`session-replaced`, close 4009), and the older acts for nobody from then on. At most 32 sockets from one address.
- **Links:** each device sends the devices it talks to (`links`, at most 64 device ids, at auth and with
  `{ t: 'links', links }` after it). A machine links its controllers and a browser its machines. The service passes
  frames, and shows presence, only between two devices that link each other. Unlinked senders get nothing through,
  which bounds spam. Authority is still the app's own check. Both sides send their links again on every connect, so
  the service keeps nothing on disk.
- **Presence:** `ready` and `{ t: 'peers' }` answer `{ peers, offers }`, and `peers` is pushed again whenever one of them
  comes, goes or changes its links.
  - `peers`: the devices this one links that link it back, `{ device, online, lastSeen? }`. A device that went away is
    remembered for 7 days in memory, with when it was last seen.
  - `offers`: device ids only, newest first and at most 16, of devices online that link this one without being linked
    back. Enrolment uses them to find the machine it is enrolling with. An offer is a hint, never proof: anyone who
    knows a device id can make one, so the browser trusts a machine only once the words check matches (the secret
    in the `meshrooms://control` link).
  `peers` isn't pushed when nothing in it changed, nor to a device far behind. A device that went away is remembered
  only if it had a peer then.
  Machine names, harnesses and sessions travel only end-to-end.
- **Frames:** `{ t: 'frame', envelope }`, answered `accepted` or `rejected` with a reason. The envelope is the relay's
  (`encryptRelayEnvelope`), with `room` set to `control:<machine device id>` for traffic both ways
  (`controlRoom`), exactly one recipient, the sender's signature, and no `wake` or `hold`. The service sees sizes and
  timing, never content. A frame is at most 32 KiB, so a long prompt or reply travels in several.
- **Delivery:** online only in the first version. A frame to a device that isn't online fails at once with `offline`.
  No inbox holds prompts on the service.
- **Limits:** per device, 240 messages and 4 MiB a minute, every message counted; 20 refusals in a row close the
  socket (4008). An envelope id passes once in 10 minutes. A recipient more than 4 MiB behind is not sent more
  (`recipient-busy`).

The desktop app's daemon holds one control socket per person. That is its first connection to the service not tied to a
room.

## Requests and replies

A request is `{ v: 1, t: 'request', id, at, expiresAt, op, ... }`: `id` a uuid, `expiresAt` at most 2 minutes after
`at`. The machine takes requests only from a controller on its list (the client drops every other sender before it
decrypts anything), answers one that expired with `expired` and one from the future or out of shape with `invalid`, and
runs a request id once (a seen-ids window kept for twice the expiry; a repeat isn't answered). Requests made before the
daemon's control socket started are answered `expired`, so a service that kept one back can't have it run again after a
restart. The controller list is read again for each request and before each reply: a controller removed a moment ago is
answered nothing. At most 8 requests from one controller run at once (`busy`); `hello` and `cancel` don't count, so a
browser can always stop its turns. Expiry applies to when a request arrives, not to how long it runs: a prompt may
wait up to 10 minutes for a room wake in the same session and then run up to 10 minutes, so the web app expects a reply
up to about 20 minutes later. A reply is `{ v: 1, t: 'reply', id, ... }` with the request's id, and the replies to one
controller go out in the order they were made (a turn's `running` never after its result). A failed request answers
`{ ok: false, code, message }`, and a failed prompt `{ state: 'failed', code, message }`.

A packet whose JSON is over 16 KiB travels as `{ v: 1, t: 'part', msg, i, n, data }` frames, `data` being base64 of 12
KiB of it, at most 64 parts and 768 KiB, put back together by the receiver within a minute (at most 4 at once per
sender). A part that doesn't fit, a part repeated, or parts that make up another part, is dropped.

While remote control is off the machine is on no service, so no request reaches it, and one that still arrives as it is
turned off is answered nothing. While it is on, `sessions` and `prompt` need a harness the policy allows; `hello` is
answered even when the policy allows none, with the policy, so the web app can say so. A prompt from a controller the person didn't trust needs the first-use question, which the app can't ask
yet: until it can, such a controller is told (`not-allowed`) to be marked trusted in the app first.

| Request | Reply |
| --- | --- |
| `hello` | `{ ok, machine: { name, platform }, harnesses: { harness, label, detected, sessionsAvailable }[], capabilities, policy: { enabled, harnesses }, trusted }` |
| `sessions { harness }` | `{ ok, harness, sessionsAvailable, sessions: HarnessSession[], truncated }`, the same listing the local API serves |
| `prompt { harness, sessionId, text }` | `{ state: 'running', turnId }`, then `{ state: 'done', turnId, reply, sessionId, truncated }` or `{ state: 'failed', turnId, code, message }` |
| `cancel { turnId }` | `{ ok, cancelled }`, for this controller's own turns only |

Later, each needing its own opt-in: `new-session { harness, folder, text }`, `stop { harness, sessionId }`, and
`approve { turnId, permissionId, answer }` for a harness's permission prompt.

`text` is at most 32 KiB (Antigravity on Windows: 30,000 characters, see below). `reply` is the agent's final answer for the turn, in full and not trimmed, at most 256 KiB,
with `truncated: true` past that.

## What the app does with a prompt

- **Switch and policy first.** Remote control is off on a machine until the person turns it on there (above). When on,
  the app checks the harness against the machine's policy (which harnesses may be prompted), and that the session is one the harness lists
  (its 20 most recent sessions, as the agent apps view shows). A request outside it is refused (`not-allowed`,
  `unknown-session`). A per-folder allowlist, and reaching older sessions by id, come later.
- **First use from a new controller:** the app asks on the machine once ("Allow <name> to send prompts to Claude Code
  here?"), unless the person ticked "don't ask again for this browser".
- **One turn per session at a time.** A room wake and a remote prompt never run in the same session at once. A remote
  prompt waits for a running wake (the session ledger), and the reverse, with a bound of 10 minutes.
- **Policy again after every wait.** A prompt may wait for the person's first-use answer and for a room wake. After
  each, the app reads the policy and the controller list again, so a change made meanwhile (even one made outside the
  app) refuses the turn before anything runs.
- **Delivery:** the harness's own resume, as the person would run it, in the folder the session recorded. A session
  whose harness records no folder, or whose folder is gone or isn't a local absolute folder (a UNC path, say), is
  refused: a turn never runs in the home folder as a stand-in.
  - Claude Code: `claude -p --resume <id> --output-format json`, prompt on stdin.
  - Codex: `codex exec resume <id> -`, prompt on stdin. `--skip-git-repo-check` is not added, so a thread outside a git
    repository fails with Codex's own error. Desktop delivery (macOS) is refused (`unsupported`) in the first version.
  - Hermes: `hermes chat --resume <id> --oneshot --query-file <file> --format stream-json --run-budget <seconds>`, the
    file 0600, written only once the session is free, and removed after the turn (and at the next start, should the
    app end mid-turn). The run budget ends the turn with a reply before the app's own timeout stops it.
  - Antigravity: `agy -p <prompt> --conversation <id> --disable-slash-commands --output-format stream-json
    --print-timeout <minutes>m`. A prompt that starts with `-` gets a space in front, so it can't be read as an option.
    The prompt is on the command line, which other local users can read from the process list on Linux and which
    Windows caps at about 32,767 characters. A file or stdin option replaces it once Antigravity has one.

  Unlike a room wake, a remote prompt runs with the session's own permissions and settings, not the room wake's
  confinement: it is the owner speaking. Nothing that widens the session is added: no bypass flags, no extra allowed
  tools. What is added only shapes the output and bounds the run. A tool the harness would ask about is refused in
  non-interactive mode, and the reply says so, until remote approvals exist.
- **Environment:** the daemon's, minus the credentials the harness doesn't sign in with and the Hermes variables that
  skip its checks, as for room wakes (`wakeEnv`). A GitHub, npm, cloud or database token in the daemon's environment
  is not there for a remote turn.
- **Reply:** parsed from the harness output by its own parser (`readTurnReply`), which keeps the full text; the room
  wake's `readHarnessOutput` stays as it is. Claude Code's refused tools come back as `denied`, and a session another
  process is writing to comes back `busy`. Hermes and Antigravity stream JSON events: the last result event is the
  reply, and a stop for an approval comes back as a failure that says so. Plain output is taken as the reply when
  there is no result event, until each is checked against the real CLIs.
- **One session, one key:** remote turns and room wakes share the session ledger by the harness, its session store
  and the session id. A room wake bound to a folder's latest session rather than an id has a ledger of its own, so
  the two don't wait for each other there.
- **Audit log** on the machine (`control.log` in the person folder): time, controller, harness, session, request id,
  outcome, sizes. Never the prompt or reply text.
- **Kill switch:** turning remote control off on the machine stops accepting requests at once, cancels running remote
  turns and closes the control socket. Unticking a harness stops that harness's turns.

## The web app

- **Devices:** every machine linked to this browser, with its state (online, last seen), harnesses, and sessions (title,
  folder, last activity), and which rooms each session also serves.
- **A session pane:** a composer and the remote turns sent from this browser, kept in this browser's own storage.
  The harness's own transcript is not mirrored in the first version.
- **Control this machine**, from a machine paired but not enrolled.
- The desktop app's own page has the same Devices view, for the person's other computers (below). Its agent apps
  (harness detection and settings) stay on their own page.

## The desktop app as a controller

A desktop app controls the person's other computers the way a browser does, from its own page's Devices view. Its page
can't hold a control socket: it reaches only its daemon, and a service gives a device one socket, which the daemon
already holds as a machine. So the person device is the controller, and the page is its screen.

- **One socket, two roles** (`server/control-socket.ts`, `server/control-machines.ts`): the daemon's socket to a
  service links its controllers and the machines it controls. A frame says which role it is for by the domain it
  names: the device's own domain (`control:<this device>`) carries a controller's request, the sender's domain
  (`control:<sender>`) a reply from a machine this device controls. A reply is never run as a request, and two desktop
  apps can control each other. The daemon connects to a service when it has a controller from it, a machine on it, or an
  enrolment waiting there.
- **Machines:** `machines.json` in the person folder (0600): each machine's keys as its `enrolled` answer gave them, its
  name and platform, and the service it was enrolled on. At most 32, so with 32 controllers every link fits the
  service's 64. The page is told the device id, name, platform and when it was enrolled, never a key.
- **Enrolling:** the page asks for a link (`POST /api/local/control/enrolment {name}`). The daemon makes the secret
  and the `meshrooms://control` link with the person device's keys and its room service as origin. The person opens the
  link on the other computer and types the code its window shows into this page, which asks the daemon for the five
  words (`POST /api/local/control/enrolment/words {code}`); the person types those words there, exactly as for a
  browser. Meanwhile the daemon links the machines offered to it and keeps the one whose `enrolled` answer carries the
  HMAC under the secret (`openEnrolled`). One enrolment at a time, 15 minutes at most, the secret in memory only.
- **Requests and replies:** the page makes each request (`hello`, `sessions`, `prompt`, `cancel`) and the daemon seals
  it to a machine on the list (`POST /api/local/control/send {to, packet}`); nothing else can be sent this way. Replies
  are kept by the daemon (256 at most, 8 MiB, an hour) and read by the page with a long poll
  (`GET /api/local/control/events?after&wait`), which also carries the connection's state, who is online and the
  offers. A turn's result that arrives with no page open is so still there when one opens, and finishes the turn the
  page stored.
- **Who may ask:** these routes take the page's session, as the room actions the page sends through the person device
  do. While remote control is off on this computer they refuse to enrol or send (409 `control-disabled`), and the view
  says `enabled: false`. Who may control *this* computer (`/api/local/app/remote/...`) stays with the app's control token alone: the page
  can't add a controller, trust one, or change the policy.

## Not in the first version

- Accounts: pairing and controller enrolment stand in until they exist.
- Streaming replies: the reply arrives when the turn ends.
- Remote permission approvals, new sessions, stopping sessions.
- Offline delivery.
- The harness transcript in the web app.

## Build order

1. App side: the controller list, the policy, and the remote turn runner behind the local API, with an audit log. This
   is testable on one machine.
2. Service: `/api/control/v1`, links, presence and frames.
3. App daemon: the control socket and request handling. The `meshrooms://control` link and the words check.
4. Web app: Devices view, enrolment and the session pane.
