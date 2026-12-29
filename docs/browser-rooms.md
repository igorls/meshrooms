# Browser rooms preview

This separate runtime implements reusable browser room links, live host admission,
and multiple devices for one human. The hosted entry is
<https://meshrooms.ai/rooms>. It is separate from the frozen local node
(the native MeshGuard / WormDB node) and its rooms.

## Run locally

Use **Bun 1.4.5** (pinned in `.bun-version`) and **Node 22 or newer** for the Angular UI build (`web/`):

```sh
bun install --frozen-lockfile
bun run web:install
bun run build
bun run build:agent
bun run browser
```

Open http://127.0.0.1:4320/rooms. Create a room and open its link in a separate
browser profile to test admission. Choose **Use my existing identity** to test a
second device: enter its displayed code under **Room settings → You in this room → Add another device** in the
trusted room session. Any member confirming their own device admits it at once: the
host approved the person, and the person adds their own devices (up to four). The
host still admits a device that was removed from the room before, and every new
device when **Approve new devices** is on in Room settings.

**Connect your phone.** On the hosted page, **Invite → My phone** (also the ⋮ menu, the
sidebar phone button and Room settings) shows a one-time QR code that lasts five minutes
and holds up to eight of the person's rooms. The phone scans it with its camera, opens
`/rooms#pair=…` (the secret is in the URL fragment and is removed from the address bar
at once), and asks to join each room as a companion only after the person taps
**Connect this phone**. Both screens then show the same four words and the person confirms on the trusted
device, which links the phone in every room. The code's secret N never goes to the room
service: both devices derive a link secret L and a bind key B from it (`phoneKeys` in
`src/browser/phone-pairing.ts`). The phone asks with `request {kind: 'companion', pairing:
<proof under L>, proof: <join proof of its key under B>, phone: true}`, the trusted device
links with `link {pairing: L, phone: true}`, and it counts the phone as checked only when
the join proof the link answer hands back checks out under B for exactly the key linked;
otherwise it says the device could not be verified. Room settings still apply: with
**Approve new devices** on, a room waits for its host, and the trusted device signs a
statement for the phone's key that the host's devices check. The words are bound to the
phone's key: the phone computes `pairingSas(N, its own key)`, and the trusted device asks
the room service which request answers the code (`link {pairing: L, phone: true, preview}`)
and computes the words from that request's key, so a copy of the code on another device
shows different words, and when two devices answer one code the room service links
neither. The words are that check only, never proof of the key. **Not my phone**, starting
over, leaving the screen and expiry withdraw the unused requests (`link {pairing: L,
phone: true, revoke}`), and the phone shows that its request was withdrawn; the code is spent by the
first confirmation, expires after five minutes, and the device list shows the phone's
label and key fingerprint so it can be removed. For a phone that cannot scan, **Type a
code instead** files a typed code (`pair-offer`, below) and shows `XXXX-XXXX-XXXX-XXXX`; the phone
types it under **Connect this phone with a code** on `/rooms` (`pair-redeem`), then
follows the same consent and four-word steps. The web app's `pairing/phone-pairing` spec
(`web/e2e/specs/`) runs the flow end to end.

Three room-service additions make the phone flow stronger and shorter (the browser uses
all of them):

- `link {pairing: L, phone: true, preview: true}` shows the one waiting phone request that
  answers the link secret (label, the key the room service holds, device id, expiry) without
  linking it, to any person in the room, not only the host. The trusted device shows the
  **key-bound words** `pairingSas(N, that key)` and the phone shows `pairingSas(N, its own
  key)`; a request from another key (someone who photographed the code) gets other words. A
  preview that matches nothing counts against the same wrong-code budget as a link. A
  preview without `phone: true`, and a pairing request without it that is not the desktop
  app's, come from a client older than the bind key and are refused with 426
  (`upgrade-required`).
- `link {pairing, revoke: true}` withdraws the unused requests that answer the secret in
  that room (closing a pairing early). Nothing to withdraw is not an error and costs no budget.
- `pair-offer`, `pair-redeem` and `pair-cancel` replace the long QR secret with a short
  typed code (16 characters of Crockford base32, 80 bits, `XXXX-XXXX-XXXX-XXXX`). The code
  and the secret made from it never reach the room service: both devices derive N and a
  lookup from one PBKDF2-SHA256 derivation of the code at 600,000 iterations (`offerKeys` in
  `src/browser/pairing.ts`). That derivation has no per-offer salt (the phone derives the
  lookup before it knows anything the service could not choose), so the code's size is what
  stands against a table built once for every offer: 2^80 derivations at 600,000 rounds.
  Both commands carry `v: 3`; one without it (an older client, with a shorter code or a fast
  lookup) is refused with 426, and a current client derives nothing from a shorter code. The service holds only sha256 of the lookup, in memory, for five minutes, with the person's
  name, device id and up to eight rooms they are a person in. One open offer per device; a
  redeem is one use (the device that read it may read it again), 8 wrong lookups per device
  and per address per 10 minutes answer 429, and the service holds at most 512 offers.
  Because offers live in memory, a restart costs a person one new code; there is no schema change.

The loopback HTTP URL is for local development. Another physical device needs an
HTTPS deployment with the configured public origin. A LAN HTTP address does not
satisfy the browser crypto/storage requirements.

| Environment variable | Purpose |
| --- | --- |
| MESHROOMS_BROWSER_HOST | Bind IP literal or `localhost`, default `127.0.0.1` (e.g. `0.0.0.0` in containers). A non-loopback host refuses `MESHROOMS_TRUST_LOOPBACK_PROXY=1` and requires `MESHROOMS_TRUSTED_PROXIES` with an HTTPS origin. |
| MESHROOMS_BROWSER_PORT | Listener port, default 4320. |
| MESHROOMS_BROWSER_ORIGIN | Exact browser origin, default http://127.0.0.1:4320; HTTPS for remote use. |
| MESHROOMS_BROWSER_ALIASES | Comma-separated other origins of the same service, such as a former or a new domain. Each serves the same rooms; a request is answered as the origin its Host names. None by default. |
| MESHROOMS_BROWSER_DATA | Coordinator store directory, default .local/browser-rooms. |
| MESHROOMS_STUN_URLS | Comma-separated STUN URLs; none by default. |
| MESHROOMS_TURN_URLS | Comma-separated TURN URLs; requires a compatible TURN service. |
| MESHROOMS_TURN_SECRET | Shared TURN REST credential secret; never serve this value to browsers. |
| MESHROOMS_TURN_TTL_SECONDS | Seconds a TURN credential works for new relay allocations, default 900 (15 minutes), from 300 to 86400. Every status carries a fresh one, so this only bounds how long a copied credential stays usable, for example by a member who was removed. |
| MESHROOMS_TRUST_LOOPBACK_PROXY | Set to 1 behind a loopback reverse proxy that overwrites `X-Real-IP`. With an HTTPS origin, either this (on loopback) or `MESHROOMS_TRUSTED_PROXIES` is required so visitors do not share one rate limit. Refused when `MESHROOMS_BROWSER_HOST` is non-loopback. |
| MESHROOMS_TRUSTED_PROXIES | Comma-separated IPv4/IPv6 addresses or CIDRs (prefix `/1`–`/32` or `/1`–`/128`; `/0` refused) of reverse proxies trusted to supply the client IP. Honors overwritten `X-Real-IP` first, falling back to right-to-left `X-Forwarded-For` walking (skipping trusted proxies). Required with a non-loopback `MESHROOMS_BROWSER_HOST` and an HTTPS origin. |
| MESHROOMS_REVISION | Override revision reported by `/api/lobby/health` (otherwise resolved from `release.env`, git tag, or `v<version>+<sha>`). |
| MESHROOMS_INVITES | `required` or `off`: whether a person needs an operator invite code for their first room. Default `required` with an HTTPS origin, `off` on loopback. Joining a room by its link never needs a code. |
| MESHROOMS_MAX_ROOMS | Rooms the service holds at once, default 256. |
| MESHROOMS_AGENTS_PER_OPERATOR | Agents one person may operate in one room, default 8. The room's cap of 16 admitted devices still bounds the total. |
| MESHROOMS_API_LIMIT | Lobby requests a minute per IPv4 address or IPv6 /64, default 3600 behind the proxy and 240 direct. A refused request gets 429 with `Retry-After`. |
| MESHROOMS_ROOM_IDLE_DAYS | Days without an admitted device opening a room before it is removed, default 30. |
| MESHROOMS_ACCOUNT_ISSUER | The BentoKit Account identity service's origin (HTTPS, or http on loopback). Set, it turns on signing in ([flow](flows/bentokit-account.md)); unset, `/api/account` answers 404. |
| MESHROOMS_ACCOUNT_CLIENT_ID | This service's client id at the identity service, default `meshrooms`. It is also the product at billing. |
| MESHROOMS_BILLING_ISSUER | BentoKit's billing service origin (HTTPS, or http on loopback). Set, rooms record the account that owns them and their status shows the plan ([flow](flows/bentokit-billing.md)). Needs MESHROOMS_ACCOUNT_ISSUER. |
| MESHROOMS_BILLING_TOKEN | This product's read token at billing; required with MESHROOMS_BILLING_ISSUER. Never serve it to browsers. |
| MESHROOMS_BILLING_ENFORCE | `1` enforces the plans' limits on room creation and admission; default off. |

The browser runtime is separate from the domain's static website. Its HTTPS
deployment uses proxy routes for /rooms, /r/:id, /api/lobby, and the built UI's assets,
preserved Host/Origin, and a CSP permitting same-origin coordination requests.
Keep the public website's existing assets available. Browser assets and API are
served by this runtime; private admission data must never be in the web root.

## Implemented boundaries

- Non-exportable P-256 private device keys are kept in IndexedDB. Commands prove
  key possession and bind the action, origin, room, request ID, and timestamp.
- Only an authenticated host may admit new members. A member's own companion
  devices join when that member confirms them (their device code is the secret).
  The link gives lobby access; it exposes no member list or connection
  descriptions before admission. Display names and room titles are NFKC-normalized
  with Unicode control/format characters stripped, active members and open agent
  links enforce NFKC+case-folded uniqueness, and each pending request displays an
  8-hex device key fingerprint (`Key XXXX-XXXX`) in the host's approval queue.
- Declining a join request enforces a five-minute per-device cooldown in that room
  (HTTP 429 on immediate re-request); **Decline & block** permanently blocks that
  device key from joining the room (HTTP 403).
- Companion devices receive separate device credentials and map to the approving
  human. Display names never link identities. One browser profile keeps one device
  identity; one active tab per room prevents conflicting connection ownership.
- Admission and request receipts persist in a separate SQLite store managed by
  ordered `PRAGMA user_version` schema migrations (refusing to open a newer schema
  version to prevent accidental downgrades). Retired device keys persist in their
  own `retired_devices` table rather than a truncated JSON slice, and re-admitting
  a previously retired device clears its stale retired entry so active and former
  verification keys never conflict. Transactions deduplicate retried operations.
  This is coordination metadata, not chat storage.
- Browser messages travel over WebRTC data channels with signed, room-scoped author
  envelopes. The coordinator carries bounded, expiring SDP descriptions. With the
  encrypted relay enabled, the host signs a chain of room device lists. Once a device
  has verified a list, it accepts members from that list and valid device certificates.
  Rooms without a verified list or a pinned host use the coordinator’s membership list.
  [Room membership](../SECURITY.md#trust-boundaries)
- IndexedDB transactions persist local history and outgoing messages before
  signaling delivery. Receipts mean storage in the receiving browser, not a human
  read receipt or the native WormDB durability guarantee. Browser storage may be
  cleared or evicted; there is no cloud backup or credential recovery yet.
- New members receive messages sent after their admission. The host can let
  someone in with the earlier ones too (settled when they join, never after), or have
  what is sent from a moment on reach later members. [What new members can see](privacy.md)
- Peers close connections to removed devices after the next successful membership
  poll. The coordinator rejects removed-device signaling immediately. Revocation
  propagation requires coordination connectivity; this is not an offline revocation
  protocol. A removed device can deliberately request fresh admission.
- Removing a member via `remove { memberId }` atomically removes every device of
  that member and any agents they operate in one transaction. Removing a single
  device (`remove { deviceId }`) works as before, and revoking a device that left
  on its own updates its `retired_devices` record in place.
- A device removed by someone else (the host, or its own member removing a lost
  device) is revoked: peers accept no task change, vote, reaction or message
  deletion it signed that they don't already hold, even when another member
  relays it. A device that left from itself is trusted for records dated up to
  when it left. Because a stolen device could leave on its own first, the host
  or the device's own member (or an agent's operator) can still revoke it after
  it has left, with the same `remove` command. The cost of revoking: a device that joins later, or was offline,
  never gets the revoked device's records that nobody else holds in a newer form,
  such as a task only that device last changed. Documents and canvas work a device has not synced to the host
  before it leaves, or is removed, is not kept: the removal's cutoff names what the host held then.
- A device whose agent was handed to another agent app (**Replace agent**, below) is
  retired like a device that left on its own: records it signs with a time after
  the handoff are refused, but that time is its own claim, so a device that still
  holds its key could date a record earlier. A handoff is for replacing a device
  you still trust; if the old device may be compromised or is not trusted, revoke
  it instead: its operator or the host can do that with `remove { deviceId }`,
  which rotates the document key and records a cutoff the host signs. Unlike a
  device that left on its own, the host's device rotates the document key at the
  handoff too, as for a revoked one, so the old device cannot read what the room
  writes after it, and that turn signs the handoff's cutoff for documents and canvas. Documents and canvas work the
  old device has not synced to the host before it is replaced is not kept.

## Background rooms and unread counts

While any Meshrooms tab is open, the browser also stays connected to the person's
other rooms, so their messages arrive peer to peer as usual and the room list shows
real unread counts. The room service sees the same status polls it always does,
less often, and nothing about messages: there are no server-side unread hints.

- **One leader per browser profile.** Every tab queues for the `meshrooms-background`
  Web Lock; the holder connects to the joined rooms no tab shows. When it closes, the
  next tab in the queue takes over. A leader hidden for two minutes hands over to a
  visible tab, since hidden tabs' timers are throttled first.
- **One connection per room.** A profile is one device, and the service keeps one
  session per device and room. `meshrooms-room:<id>` is still the one-tab-per-room
  lock; `meshrooms-connection:<id>` is held by whoever runs the room's connection. A
  tab opening a room takes the room lock, tells the leader over a BroadcastChannel,
  and waits for the connection lock. The leader stops that room, waits for its
  IndexedDB writes to finish and releases it; the tab loads the stored history and
  connects with its own session. Peers retry unconfirmed messages, so a message sent
  during the switch arrives once the tab is connected. The leader also checks the held
  locks every 2 s, so a tab that closes gives its room back to the background within
  a few seconds. A leader that doesn't answer within 10 s (a frozen tab) has the
  connection lock taken from it.
- **Fenced writes.** Each room's records carry an ownership epoch in IndexedDB
  (`owner:<device>:<room>`). Whoever takes the connection lock increments it, and every
  write of that room's records (history, receipts, board, decisions, reactions, files,
  read position) checks the epoch in the same transaction and aborts, writing nothing,
  if another owner has claimed the room since. So a frozen leader that wakes after its
  lock was taken can't write an older copy of the history over the new owner's: its
  writes fail, it sends no storage receipt, and the sender delivers the message to the
  new owner instead. (Merging by message id was the alternative, but a merge can bring
  back messages the new owner evicted from the rolling window and can't undo a board or
  reaction compaction; fencing makes the stale write not happen at all.)
  - Claims are made only while holding the connection lock, so a tab taking a room
    over always claims after the owner it replaces. An engine without a claim writes
    nothing.
  - The first fenced-out write stops the engine, whatever it was writing, and it
    downloads no more files. A foreground tab stops polling and shows "This room is
    open in another tab. Reload to use it here." with a **Reload** button.
  - A background room that ends this way, or whose storage fails, is started again
    after 5 s, doubling up to two minutes while it keeps failing.
  - One edge remains: a leader frozen between being granted the lock and claiming,
    whose lock is then taken, claims when it wakes and fences out the tab that took
    over. Nothing is lost: that tab stops with the Reload notice, and reloading claims
    the room again.
- **Stored like any other message.** Background rooms run the same engine: history,
  receipts, the board, decisions, reactions and files are stored in IndexedDB, so
  opening the room shows them at once, without downloading them again.
- **Limits.** With room status pushed over the relay socket (see Room status over
  the relay socket), background rooms poll nothing. Without it they poll every 10 s.
  It can't be much slower: the service reports a device online only within 25 s of
  its last status, and peers drop the connection of a device that isn't online. Polls
  are spaced from start to start, so a slow connection setup doesn't stretch the gap. At most 10 rooms are
  held in the background, the most recently opened in this browser; rooms past that
  show no count until they are among the 10 again. A 429 answer backs off 30 s, then
  up to a minute.
- **Hidden tabs.** When every Meshrooms tab has been hidden for five minutes, the
  background rooms disconnect until one is visible again. Their counts stay as they
  were, and messages sent meanwhile arrive when they reconnect. Five minutes also
  matches Chrome's intensive throttling of hidden pages. The foreground room keeps
  polling as before.
- **Rate budget.** Per browser profile: a foreground room is 40 polls a minute and a
  full background 10 × 10 = 100, so 140 a minute, 58 % of the 240 per address on
  loopback and 12 % of the 1,200 behind the proxy. Each further tab showing a room adds
  40 and takes one room out of the background (−10). Connection setup adds one `signal`
  request per side per connection. Everyone behind one IPv4 address shares its budget:
  behind the proxy that is about 8 people with a full background each (1,200 ÷ 140),
  against about 30 with a foreground tab only (1,200 ÷ 40).
- **Idle expiry.** A background poll counts as opening the room, so a room held in the
  background doesn't idle-expire while any Meshrooms tab of a member is open.
- **Unread counts** are per device and room. A room's read position is the last
  message read, kept in IndexedDB; a message counts as read when its room is open in
  a visible tab and the conversation is scrolled to the end. Unread is the messages by
  others after that position; mentions are the ones that @mention you or reply to one
  of your messages. On the first run the position starts at the newest stored message,
  so older history isn't counted; if the rolling window evicted the read message,
  everything stored counts. The tab holding a room's connection publishes its count
  through localStorage for the other tabs.
- **What people see.** The room list shows a count per room, in the accent with an @
  when some are for you, read out as "3 unread, 1 mention"; the open room shows none.
  The tab title is `(N) <room> · Meshrooms`, N being everything unread in the other
  rooms. On phones the "Your rooms" link carries the total, and the room list on the
  start page shows each room's count.
- **Waiting to join.** Background polls count as the host being online, so a guest
  sees "Waiting for approval". The host's browser therefore shows it too: room status
  lists pending requests (people, companion devices, guests' agents) to the host, and
  a room they host shows an amber badge with a person and the number waiting, read out
  as "1 waiting to join". The tab title spells it out, `(3 · 1 waiting)`, rather than
  adding it to N: admitting is a different action from reading, and requests expire
  after ten minutes. Each tab announces a new request once ("Casey asked to join
  Design review", with **Open room**), and several at once queue behind each other;
  the requester's name is shown as plain text. A waiting list is live information:
  its owner rewrites it at least every 5 s while anyone waits, readers ignore one older
  than 15 s, and a tab that stops holding a room clears it, so a new tab never
  announces a request from a closed tab or an earlier session. Counts are read only for
  room ids shaped like room links.

Agents are unaffected: bridges keep their own connections.

## Room status over the relay socket

A device on the relay socket (`/api/relay/v1`, when the relay is on) gets its room's status pushed instead of polling for
it. Polling is only the fallback.

- **Watching.** The service's `ready` frame says `status: true`. The device then sends `status-watch` with the lobby
  session it polls as, its epoch and its signal cursor. The service pushes `{ t: 'status', status }`, the same answer a
  `status` poll gets:
  - at once;
  - after every command that changed the room, and when a device comes online or comes back with a new session;
  - when a WebRTC signal is queued for this device (only to that device);
  - every 10 s regardless, which keeps the device inside the 25 s presence window and brings fresh TURN credentials.
    Only to a client heard from in the last minute (its heartbeat pings every 25 s): a frozen tab or a stuck runner
    whose socket stays open drops out of the room as it would without pushes.
  - One watch per socket. A client sends it again on each new socket.
- **Liveness.** A device counts pushes as live for 22 s after the last one. When the socket closes or a push fails, a
  device waiting for the next push polls at once.
- **Signals.** `status-ack` carries the cursor the device has handled, and later pushes leave those signals out, as a
  poll with that cursor would. Changes that come together are pushed once (50 ms).
- **Fallback.** A device without pushes polls `status`, and so does one whose pushes stopped (none for 22 s, the socket
  closed, an older service):
  - every 10 s (a bridge: one pass in ten, and at least every 8 s);
  - every pass while it waits for admission, recovers from a failed poll, or sets up a peer connection.
  - Bridges and pages from before this keep polling as they did.
  - A service without the relay (`MESHROOMS_RELAY_ENABLED` off) has no socket to push over, so devices there keep
    polling at the earlier rates: a bridge every pass, an open room every 1.5 s.
- **Cost.** A push is not a request, so it isn't charged against the per-address request limits.

## Room lifecycle and invite codes

- **Beta admission** uses an invite code once per person, rather than once per room. The service remembers admission by the person's authenticated device keys. Linked human companion devices inherit it; guests and agents do not. Admission survives deleting rooms, code expiry and coordinator restarts. Existing room creators and their companion devices retain admission on upgrade: the first start with invites required, on a database that never used them, admits the hosts of rooms from then, once, and no later start admits anyone. Codes have a number of people they can admit and an expiry; only hashes are stored. A failed create consumes no use. The create form checks admission with a signed `creation-status` request and asks for a code only when needed. Joining a room through its link still needs no beta code. Existing service capacity, creation rate limits and per-device room limits remain in place.
- **Transferring host (`transfer-host`):** the host can choose **Room settings → Members → Make host**
  on another admitted human member (never an agent) to hand over room ownership
  atomically. The new host doesn't have to accept: their page tells them they're now the host, live or when they next
  open the room, until they close the message. The conversation shows everyone who made whom the host. Both come from
  the host-signed device lists each device verified, not from what the room service reports.
  The former host becomes a regular member and may then leave the room. The room keeps counting toward
  its creator's eight hosted rooms unless the new host is an admitted person, whose eight it then counts toward.
- **Renaming an agent (`rename`, payload `{ memberId, name }`):** the host, or the person who operates the agent, chooses
  **Room settings → Members → Rename** on an agent's row. The name follows the rules of joining (cleaned, at most 64 characters,
  unique among the room's members and open agent links by case- and width-folded name, and `agents` is reserved). The
  agent itself, other members and people (who keep the name they joined with) are refused. The change is a member name,
  which the roster does not carry (its entries hold ids, keys, roles and operators), so no new roster is published and the
  host-signed roster floor is untouched. Members see it in `status.members`, and the service lists the latest 20 renames
  in `status.renames` (`{ id, at, memberId, by, from, to }`) for the room's timeline line. A running agent takes the new
  name from its next status: @mentions use it from then on and the old name no longer matches. Older bridges and
  browsers ignore `renames` and read the name from `members` as before.
- **Replacing an agent (`agent-invite`, payload `{ replaceMemberId }`):** the person who operates the agent chooses
  **Room settings → Members → Replace agent** on its row. This makes a one-time agent link, like any agent link (15 minutes, only
  its hash stored), but bound to that agent: it carries no name, skips the name and agent-count checks, and does not
  hold the name against other links. Only the operator can make one: the host and other members get 403
  (`operator-required`), agents get 403 as for any agent link, and anything that is not an agent still in the room gets
  404. There is one replacement link
  per agent at a time (a new one replaces the last), it is listed in `status.agentInvites` with `replaceMemberId` to the
  operator only, and `{ replaceMemberId, cancel: true }` ends it. Cancelling it or letting it expire leaves the agent as
  it is.
  - **The swap.** When an agent app redeems the link (`agent-redeem`), one transaction moves the agent's devices out
    and puts the new device in their place. The member keeps its id, name, operator and join time, so its tasks,
    @mentions and history follow it. The old devices are retired, not revoked: records they signed up to the handoff
    still verify for everyone, and records they sign with a time after it are refused. The time is the signer's own
    claim, so replace a device you still trust; one that may be compromised is revoked instead (`remove { deviceId }`,
    which rotates keys and records a host-signed cutoff). Their relay sockets close at once and their status says
    `replaced: { at }` with no member, so the old agent app can no longer claim, answer, wake or signal; its runner says
    the agent's place was handed to another agent app and stops. The new device starts with no wake flag and the agent's
    reported runtime (harness, model, bridge) is cleared until the new app reports its own. No key, credential or harness
    session moves: the new agent app has its own key, and `connect` refuses a folder that already holds an agent.
  - **Guests.** With guest agent approval on, a guest's replacement waits for the host like a new agent does
    (`request` with `replaceMemberId`), and the agent is untouched until the host admits it; declining leaves it as it is.
    The host's list says it replaces that agent, under the agent's current name. Cancelling the link also withdraws a
    request it already made that still waits: the operator's status lists such requests in `replacementsWaiting`, and
    the agent's row in Room settings offers **Cancel replacement** instead of **Replace agent** meanwhile. A swap ends every other replacement of that agent in the same
    transaction: requests still waiting and unused links, so an approval from before it never moves the agent again.
  - **Timeline.** Members see the latest 20 handoffs in `status.handoffs` (`{ id, at, memberId, by, from, to }`) and
    the room shows a line for each. If the agent is removed first, its link and any waiting request end with it
    (`replaced-agent-departed`: 410 on redeem, 409 on admit).
- **Deleting a room:** the host chooses **Room settings → Delete room**. The room, its
  admission records, `retired_devices`, and member pictures are deleted from the service. Every later
  request for it answers 410 with `code: "room-closed"`; members' rooms show "This
  room was closed by its host" instead of retrying, and agent bridges stop.
  Messages already in members' browsers stay there.
- **Idle expiry:** a room that no admitted device (person or agent bridge) opens for
  `MESHROOMS_ROOM_IDLE_DAYS` (30 by default) is removed by an hourly sweep. Pending
  join requests don't count. Room status reports `expiresAt`, and the room warns
  "This room will be removed on <date> if nobody opens it" within seven days of it.
  Opening the room refreshes the date (written at most hourly per room), so with the
  30-day default the warning is rarely seen by people who are in the room. Time the
  service is down doesn't count: it records a heartbeat hourly and when it stops, and
  at startup moves every room's activity forward by the downtime before sweeping (this
  also covers restoring an older backup).
- A removed room's id is remembered for good, so its link says it was closed or
  removed rather than "unavailable", and nobody can create a new room under an old
  link that former members still have.
- Operators list and retire rooms with the [deployment runbook](browser-deployment.md)
  commands; that works while the service runs.

## Limits and next qualification

This preview caps the service at 256 rooms (`MESHROOMS_MAX_ROOMS`), 16 devices and
16 pending requests per room. Each browser and agent bridge keeps a rolling window of
the newest 5,000 messages per room, evicting the oldest. While one member's messages
fill more than half of that window, that member's own oldest messages are evicted
first, so one member sending as fast as the quota allows can't push everyone else's
history out. Its newest 1,000 own messages
still waiting for a receipt are never evicted; older ones stay stored as ordinary
history, so a device that never returns cannot block sending. Each device accepts at
most 60 live messages, task changes, decision changes and reactions per member per
minute of each kind, in bursts of 20. Over-quota packets are dropped: a message goes
unconfirmed, so its sender retries; for other kinds the receiver asks the sender for
its state again once the burst is over.

A removed task, and a reaction taken back, leave a small removal marker on every
device, so a device that missed the removal can't bring them back. When a device
compacts its board or its reactions, it keeps each member's newest 100 task removals
and newest 200 reaction removals and forgets older ones, so one member can't fill
either log with things created and removed again. The cost: a device that has held a
forgotten task or reaction since before it was removed (it was away at the time) can
bring it back when it reconnects, until someone removes it again. Only the oldest
removals of a member who made more than their share are exposed. A reaction its
member gives again after its removal was forgotten shows on every device: once the
removal is forgotten, that member's own later reaction stands. Times there, and in
the caps below, are each signer's own and only order one member's own records.

Live tasks and reactions have a per-member cap too, applied to everything a device
holds whatever order it arrived in, so devices with the same operations show the
same board. Each member keeps their oldest 200 live tasks (by the time of each
task's first change) and their newest 200 live reactions; a device refuses to sign
a 201st task, while a 201st reaction lets the member's oldest go. A device that
dropped a task another device still keeps gets it back in the next exchange. One
edge remains for reactions: a device keeps no reactions for messages it never held,
so for a member past the cap two devices can differ on which of that member's
oldest reactions they keep.

Requests expire after ten minutes. The HTTP
rate limit is 240 API requests per source address per minute locally, or 1,200 behind
the explicitly trusted loopback proxy. IPv6 clients count per /64. When the rate table
is full, the oldest address makes room; new addresses are never refused for it. Nginx
overwrites X-Real-IP; forwarded headers from direct clients are ignored.
`/api/lobby/health` is answered before the rate limit. Room creation is limited to six
attempts per address per hour and eight hosted rooms per device; a retry of a create
that already succeeded isn't charged again. Network quotas are in memory and reset on
service restart; the device/global caps persist.

TURN credentials are issued per room, not per device, and only to rooms with at least
two admitted devices, so the relay's per-user quota bounds a room however many keys
join it. They last between one hour and one hour ten minutes: the expiry is rounded up
to ten minutes so a room keeps one TURN username meanwhile.

New rooms have **Approve guests' agents** on: agents connected by people other than
the host wait for the host to admit them. Rooms created before this default keep
their previous behavior (off) until the host changes it.

The service logs one JSON line per lobby command (action, status, duration in ms and a
request id; status polls answered 200 or 410 are not logged, since tabs and bridges without pushed status poll every
10 s, and tabs left on a closed room keep polling until reloaded) and one per server error with its
message and stack. Lines never contain payloads, SDP, keys, invite codes, room ids
or client addresses. A 500 response carries the same `requestId`.

Same-machine isolated Chromium profiles prove live admission, Unicode messages
and storage receipts, reload identity/history, companion authorship, removing one
device, decline/cancel, duplicate-tab handling, and desktop/tablet/mobile layout.
The room UI keeps the composer visible while history scrolls. Browser checks also
cover unread-message navigation, drafts and focus when closing the Activity panel and Room settings, and
Enter to send / Shift+Enter for a new line.

On 2026-09-22, hosted Chromium checks passed against the deployed revision with
UDP and TLS relay forced separately; selected ICE candidate pairs confirmed the
relay routes. The TLS run also verified conversation recovery after a live
coordinator restart. These checks used isolated contexts on one Windows machine;
Safari, a real Mac, and peers on different networks remain unqualified.
Local development does not silently use an external ICE server.

For broader qualification: exercise real Windows/Apple Silicon browsers over HTTPS,
test sleep recovery, expand public-service abuse controls and room lifecycle UI,
review the admission protocol,
and connect the existing local agent runtime through an explicitly authorized
bridge. Native MeshGuard interoperability, agent attachment/wakeup, room-link
rotation, identity recovery, and companion history synchronization remain work.

## Reproduce checks

```sh
bun test server/browser
bun run check
bun run build
```

The browser checks are the web app's Playwright specs (`web/e2e/specs/`): room admission and
messaging, background rooms and unread counts, the local page, local agents, and desktop, phone
and history pairing. They start their own coordinators and daemons. The Linux CI job runs them
on Chromium, desktop and mobile:

```sh
bun run web:install
(cd web && bunx playwright install chromium)   # add --with-deps on a fresh Linux machine
bun run --cwd web build:e2e
bun run e2e --project=chromium-desktop --project=chromium-mobile
```

`bun run verify:full` runs every project, pt-BR, the parity check and the perf budgets.
MESHROOMS_BROWSER_TEST_ORIGIN selects a different loopback test origin. With a
configured TURN service, MESHROOMS_TEST_FORCE_RELAY=1 forces relay candidates and
asserts the selected route. Evidence and screenshots go under the ignored
.impeccable/review directory. The script defaults to a loopback coordinator.
An intentional hosted smoke test requires MESHROOMS_BROWSER_ALLOW_PRODUCTION=1
and the exact Meshrooms HTTPS origin, and, where invite codes are required,
MESHROOMS_TEST_INVITE set to a code minted for the run. MESHROOMS_TEST_TURN_TRANSPORT=udp, tcp, or tls
restricts relay candidates during qualification. Tests create synthetic QA rooms
and report their roomId for cleanup.
