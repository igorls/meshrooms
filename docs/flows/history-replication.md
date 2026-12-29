# Room history and what new members can see (design & protocol)

Status: implemented on browser/bridge storage (step 2 of the approved roadmap "WormDB and MeshGuard in the browser").

A person or agent who joins a browser room sees only messages sent after they joined, unless the host shares more
("What new members can see" below). This protocol lets newly paired devices (same member) and newcomers (when allowed) receive
earlier history peer to peer, without trusting the peers who relay it and without exposing anything people said under
a different expectation.

## Requirements (from the roadmap decision)

1. **Verifiable per author.** A peer that relays history can't forge, alter, or reattribute anyone's messages. It
   can only withhold them, and gaps are visible.
2. **The host chooses, and people know.** What new members can see is a room setting, shown to everyone, including in
   the invite and join screens, and everyone sees when earlier messages are shared with someone.
3. **Same log as native nodes.** Entries and their replication must not depend on the browser's storage engine, so
   WormDB in WASM (step 1) and native WormDB can hold and replicate the same entries.

## What is already shared, and what isn't

| State | Newcomers today | With this design |
| --- | --- | --- |
| Task board, decisions, reactions | Full state, exchanged when a channel opens | By the room-state boundary ("Room state" below) |
| Messages and their files | Only those sent after they joined | By each message's visibility (below) |
| Documents, folder tree, files, canvas | Full state | By the workspace rule ("The workspace" below) |

Tasks and decisions are the room's shared work, but they are written with an audience in mind too, so with history off
a newcomer gets the work that moves after it joined rather than the room's whole past ("Room state").

## What new members can see

The host picks one of three (`NewcomerMode`, `src/browser/roster-newcomers.ts`):

| Setting | In the signed roster | What a member admitted later gets |
| --- | --- | --- |
| **Only what's sent after they join** (`after`, the default) | neither field | What is written after it joins, by the rules below |
| **Everything, including earlier messages** (`all`) | `newcomersSeeAll: <time>` | For a person, the share below comes ticked when the host admits it; for an agent the host ticks it |
| **Everything since {date}** (`since`) | `historyForNewcomers: true`, `historySince: <time>` | Also what was written while it was on (`visibility: 'room'`), and nothing from before |

"History for newcomers" in the rest of this document is the third one, `historyForNewcomers`. Clients from before the
other two know only it, as on or off.

### Letting a member in with the earlier history

Whatever the setting, the host decides at each admission whether the new member gets the room's earlier messages, tasks,
decisions and reactions. The share is the flag `MemberJoin.history` on that member's join record in the host-signed
roster:

- **Settled when it joins.** Only the roster that adds the member can carry the flag. The host's device never adds it to
  a membership the last roster records (`withEarlier`), and a roster that does is refused by every device that checks it
  (`memberStepError`). A member let in without it gets the earlier history only by leaving and being admitted again.
- **Who serves it.** Any device that holds a roster with the share treats that member's devices as its own member's:
  it hands over all it holds, whatever each entry's audience, messages sent before this existed included
  (`rosterServeRule`, `state-boundary.ts`). Files follow their messages.
- **`all` serves nobody by itself.** It is what fills in the host's boxes. A person admitted without the share gets
  nothing earlier, and the host is never made to share with an agent: a long history costs tokens and goes to the
  agent's AI provider.
- **For as long as the membership lasts.** Every later roster carries it, a host transfer's included. It is never
  cleared while the member is in the room, stays on the record once it left (what it was given stays shown), and a
  member that comes back joins anew: with it only if it is let in with it.
- **Whoever learns of it last starts the exchange.** Devices may meet before both hold the roster that adds the member. One
  that adopts it for its own member drops its history cursors and asks everyone again. Any other device sends that member
  the room state it may now have, and an empty page with `more: true`, which makes the member's device ask again if it
  had asked before the roster arrived.
- **Everyone is told.** The conversation shows when `all` was turned on, and when and with whom earlier messages were
  shared, from the signed roster. It names no one as having done it: the roster knows only its current host.
- **It arrives quietly.** What was written before the member joined adds nothing to unread counts and notifies no one;
  what of it still needs a person (an open decision, a thread) is listed in the bell without a notification.
  An agent's listener marks it `beforeJoined: true` and is never woken by it, nor by a decision that asked for advice
  before it joined.

What the member is told (`history-earlier.ts`), decided from its own roster and what it holds. Every author numbers its
messages from 1, so an author whose first message here has a later number wrote earlier ones. Of someone who was there
before and has written nothing since, nothing is known, so the member is told all the same, in words that hold either
way (in a room set to `since`, only once a device has handed over all it may):

- `unshared`: what was sent before, if anything, was not shared with them;
- `getting`: they are shared, and a page is being fetched;
- `waiting`: they are shared, and no device that has them has answered yet;
- nothing once a device whose member was there before, or was given them too, has handed over all it holds.

**Limits.** Someone who holds the messages must be online with a version that knows the share; older ones ignore it and
serve by join time. Each device keeps the newest 5,000 messages of a room. Deleted messages do not come back, and
messages of people removed from the room arrive only while their device keys are still known.

## Visibility is decided when a message is sent

Each new message carries a signed visibility the author's device sets from the room's setting at that moment:

```ts
type MessageBody = { /* existing fields */ visibility?: 'members' | 'room' };
```

- `members`: only devices that were members when it was sent. This is today's behaviour, and the default for
  messages without the field (older clients).
- `room`: also anyone admitted later.

Since the author signs the visibility, changing `historyForNewcomers` later is never retroactive. Turning it on exposes
only what is said from then on, and turning it off stops sharing new messages but keeps earlier `room` messages
shareable, because their authors agreed to that. Only the host's share with a member goes past what the author signed,
which is why it names the member, is shown to everyone and is never done by the setting alone. A client with a stale
setting could still sign `room` just after the host turned history off; that remains the author's own consent. The
composer shows the visibility that will be signed ("New members will see this") so it is never a surprise.

### The host setting

A room setting next to the others, **What new members can see**. New messages are `room` with *Everything since*, and
`members` with the other two. The setting is shown:

- In the room header, unless it is the default ("New members can read what's sent here"), and in Room settings.
- On the join screen and in the invite link's page, before someone asks to join. The unauthenticated room
  endpoint (today `{ roomId, title }`) and pre-admission `status` grow to include it; agent `status` and
  `listen` expose it the same way.
- To agents, in `status` and `listen` output, so an agent's operator knows what it will see.

The setting lives in the host-signed roster (`RosterBody.historyForNewcomers`, present only as `true`). Only the
roster host changes it, by signing a roster: the web app sends the change to the open room's engine, which refuses it
(`not-roster-host`) unless this device is the roster host, and the desktop app, on the roster host's device only (or,
before the room has a roster, on the device that made it), hands it to its bridge (`history-wanted.json`, stamped with
the roster version it was asked against), which signs it into its next roster built on that version and otherwise drops
it. Authors sign `visibility` on every message and room state
operation from the verified roster's value, and the app shows that value; the room service's copy
(`RoomStatus.settings.historyForNewcomers`) is never read for it, on any device. With no verified roster the setting
reads as off. Before admission, the invite page and the join screen can only show the service's copy.

The room service can only delay one device learning that the host turned history off, by withholding the roster that
says so, for at most the stale-roster window (`ROSTER_FRESH_MS`), and only while that device hears from no member that
already holds the newer device list: a member's signed claim to the newer list puts the device on hold. Until then
that device keeps signing `room`. The signing rule asks for no fresher roster than that, because a shorter freshness
requirement would leave holes in the history of rooms with history on whenever their host is offline.

There is no *On, last N days* option. Peers can't be made to forget what they hold, so a window would promise more than
peer-to-peer can keep.

## Replication

History moves peer to peer on the existing data channels (and over the E2E relay when no WebRTC channel is open),
like decisions and task operations. The room service never sees plaintext history.

1. **Author sequence numbers & signed `audienceUntil`.** New messages carry `seq` (a per-author-device counter,
   capped at `MAX_MESSAGE_SEQ = 10,000,000` with forward jump limit `MAX_SEQ_JUMP = 50,000`), signed `visibility`
   (`'members' | 'room'`), and for `'members'` messages a signed `audienceUntil`: with a verified roster that carries
   admission times, the newest join time that roster records (a value of the roster's admission sequence), with the signed
   `audienceRoster` naming the roster's version; otherwise the newest `member.joinedAt` known to the author from
   `status.members` at send time. A device summarises what it holds as a contiguous version
   vector `{authorDevice: highestContiguousSeq}`, coalesced `[start, end]` sparse sequence ranges (`haveSeqs`, up to
   64 per device), 16-hex `(deviceId, id)` digests for held conflicts (`conflictIds`, up to 128) and legacy seq-less
   messages (`legacyIds`, up to 512), bounded to fit under `HISTORY_CHUNK_CHARS` (15,000 chars).
2. **Exchange on connect with server-side pagination.** When a channel opens (or when syncing over the relay), each side
   sends `{ kind: 'history-have', roomId, vector, haveSeqs?, conflictIds?, legacyIds?, cursor?, windowFullAt? }`.
   The serving peer filters authorized missing entries and orders them strictly by its own receipt clock and immutable
   identity `(receivedAt desc, deviceId desc, seq desc, id desc)` — **never by author-chosen `at`** — sending up to
   `MAX_HISTORY_PER_RESPONSE = 64` entries per round split into chunks under 15,000 characters. The final chunk of a
   round carries either `{ more: true, nextCursor }` or `{ done: true }`. The requester echoes `cursor: nextCursor` on
   the next `history-have` round so convergence is guaranteed even past summary caps (e.g. >64 sparse ranges, >128
   conflicts, or >512 legacy entries) and cannot be stalled by an author signing far-future `at` values.
3. **Who may receive what, decided from the verified roster when present (the room service's view otherwise).** A
   serving peer looks up the requester's device in `verifiedRoster` (when a host-signed roster is present; a device it
   lists only by a certificate is served nothing) or `status.devices` and `status.members`, never trusting anything the
   requester claims. Retracted stubs are never served. With a roster, a member's join time is the one the roster records
   for it (`memberJoins`, `rosterJoinedAt`; see "Admission times" below), and a `'members'` entry is served when the
   author signed `audienceRoster` and the requester's join time is `<= audienceUntil` (two values of the same sequence,
   no clock involved). For one without `audienceRoster` (signed before rosters carried
   admission times, its audience on the service's clock and possibly inflated) that audience is ignored: it goes to
   another member only if that member's join time is `<= min(body.at, entry.receivedAt)`, admitted by the time the
   message was written (an entry without `receivedAt` goes to no other member); this legacy rule is the only one that
   compares a join time with a clock. A member the roster does not record has no join time. The serving peer's own member is the one the roster lists the serving device under
   (never `status.memberId`, the service's word); that member's devices receive everything it holds. A member's own
   earlier messages follow the same rules by its recorded join time once the roster carries times (written time for
   legacy messages, which may lack `receivedAt`). A peer that holds no verified roster
   but knows the room has had one (a kept roster, a host pin, or a held message with `audienceRoster`) serves
   `'members'` entries to nobody, and no peer serves an entry with `audienceRoster` by the service's join times. Without
   a roster, an entry is served only if:
   - `visibility === 'room'` (servable to any admitted device); OR
   - `body.memberId === requesterMember.id` (a member's companion devices always receive their own member's messages); OR
   - `entry.replicated === true`: a `'members'` entry learned via history replication is only re-served to this peer's
     **own companion devices** (`requesterMember.id === selfMemberId`), never across members (preventing multi-hop leaks); OR
   - Otherwise (a `'members'` entry received live by this peer):
     - When the author signed `audienceUntil`: `requesterMember.joinedAt <= body.audienceUntil` (both timestamps come
       from the room service's admission clock, eliminating local-clock skew and delayed-delivery leaks).
     - **Stale-author tradeoff:** if a new member was admitted just before a send and the author's `status` poll had not
       yet seen that member, `requesterMember.joinedAt > body.audienceUntil`, so that newcomer never receives that
       `'members'` message via history replication (fail-closed by design).
     - For older/legacy `'members'` messages without `audienceUntil`: `requesterMember.joinedAt <= Math.min(entry.receivedAt ?? body.at, body.at)`
       so delayed outbox/inbox delivery never widens visibility past send time.
   **Admission times.** The roster host stamps each entry's `admittedAt` the first time a roster lists the device, from
   its clock but always later than every admission and join time the previous roster carries (`admissionFloor`), so the
   times form one strictly increasing sequence that may run ahead of real time; every later roster (a host transfer's
   included) carries it unchanged. The roster records each member it has listed with its join time (`memberJoins`, the
   admission time of its first device), never dropped. A member keeps its time while it has a device listed, so a member
   who replaces a device (the new one listed before or with the removal of the old) keeps its history. A member left with
   no device has departed (`left`: the roster version and a time in the sequence); a device listed under its id later
   starts a new membership at its own admission time, so a person who loses every device and returns gets no
   members-only history from before the return.
   `verifyRoster` refuses, against the roster before it (or, after skipped versions, the roster the verifier holds), a
   roster that changes or drops an admission time or a recorded member, gives a device or member it did not list a time
   no later than the newest time that roster carries, records a member as joining after one of its devices, gives some
   devices a time and not others, or carries a time past 2200-01-01. The roster's signing time `at` is not part of the
   sequence and may go back. A host admits a new member only under an id no roster recorded, and lists no new member
   once the record holds 4,096. The room's first roster, and the first roster a host publishes after updating (for
   devices already listed, capped at the previous roster's time), take the room service's join time once (trust on
   first use). See `SECURITY.md` ("Members-only history").
4. **Verification, deduplication, and first-seen canonical references.** Every entry is checked exactly as live messages
   are: valid body, strict UUID, `withinSeqJump`, room id, author device (current, voluntary-rejoin `priorMembers`, or
   non-revoked `formerDevices`) signature, and `memberId`. Storage deduplicates by composite `(deviceId, id)` so a
   malicious member cannot squat on another member's message ID; retractions and reactions also dedupe op IDs by
   `(deviceId, id)`. Bare-ID references (`replyTo`, reaction display, agent listen cursors) resolve using a first-seen
   canonical rule (and composite `<deviceId>:<id>` cursors for colliding copies), and retracting a colliding copy never
   wipes reactions while another live message with that ID remains. Replicated entries merge without reordering existing
   live messages (`mergeHistoryMessages`), protecting positional agent cursors.
5. **Equivocation is detected, not hidden.** A modified client could sign two different messages with the same
   `(authorDevice, seq)`. Both are kept, its vector stops advancing past the conflict, peers forward both entries, and
   both equivocation and cross-device ID collisions are flagged with warnings in the UI.
6. **Gaps are visible without false positives.** Sync vectors track every missing sequence from 1 so peers fill any
   authorized hole. The UI warning ("Some earlier messages aren't available on this device") reports only unexplained
   interior gaps strictly between the oldest and newest held sequences for a device — excluding leading prefixes normal
   for late joiners / 5,000-message rolling-window eviction and missing sequences explained by signed retractions
   (`RetractBody.seq` / unresolved retractions by that member).
7. **Files follow messages.** Attachments named by history entries become fetchable through `FileTransfers` only when
   referenced by a message `mayServeMessage` allows for that requesting peer, within the room storage cap.
8. **Rate limits, retry-after, and full-window churn protection.**
   - `serveHistory` uses a per-peer token bucket (`HISTORY_SERVE_BURST = 24`, `HISTORY_SERVE_PER_MINUTE = 60`), ignoring
     request digests. When throttled, instead of dropping silently, it replies with a rate-limited `{ entries: [], retryAfterMs }`
     hint (at most once per second per peer) so the requester resumes cleanly from its saved pagination cursor.
   - `acceptHistory` bounds signature verification with a per-peer **entry-counted** token bucket
     (`HISTORY_ACCEPT_ENTRIES_BURST = 2048`, `HISTORY_ACCEPT_ENTRIES_PER_MINUTE = 3840`) — counting entries rather than
     15 KB wire chunks so multi-chunk rounds of 3–4 KB agent messages are not penalized — plus a per-member `'history'`
     bucket on `ReceiveQuota` (`HISTORY_QUOTA_BURST = 512`, `HISTORY_QUOTA_PER_MINUTE = 600`) across browsers, live
     bridges, and cold `relayListenOnce` runs. Any dropped chunk/entry holds the start-of-round cursor and records a
     `QuotaDrops` resync (over WebRTC or relay) so convergence finishes cleanly after the burst.
   - When a peer's 5,000-message window is already full, `buildHistoryHave` advertises `windowFullAt` (when no member is
     in half-cap eviction) and `acceptHistory` skips storage writes and stops pagination if `windowHistory` evicts every
     newly arrived entry.

## Room state

Tasks, decisions, reactions, retractions and topic curation cross the same boundary as messages
(`src/browser/state-boundary.ts`). Every operation carries the audience its author signed (`visibility`,
`audienceUntil`, `audienceRoster`; `audience.ts`), set as for a message. A serving device resolves the requester as
for history (the verified roster's member and join time; a device listed only by a certificate, or unknown, gets
nothing; the serving device's own member gets everything) and, with history off, hands it:

| Kind | What a member admitted later gets |
| --- | --- |
| Tasks | Each operation written after it joined (`audienceUntil` at or after its join time) or signed for the room. A task operation carries the task's whole state, so the first edit after it joined shows the task as it now is; one untouched since stays hidden. Without the task's first revision the creator shows as unknown. |
| Decisions | All of a decision's operations, earlier votes and comments included, once a member who could see it touched it after it joined (`itemThreshold`). A touch counts only when its author joined no later than the audience reached so far, so a newcomer, or an agent that joined after the decision, cannot open it by voting blind. |
| Reactions, retractions, topic assignments | On a message: those on a copy it gets, matched by author device and id; one that names only an id, when every copy held under that id is servable. On a decision: by the decision's creator and id. On a task: one operation at a time, as tasks. A deleted message counts as the message would (the stub keeps its audience), so a deletion reaches whoever could have the message. |
| Topic merges and undos | Each operation by itself, as tasks. |

An operation signed for the room (`'room'`, while the roster had history on) goes to everyone. An operation without a
roster audience (from an older client) counts at its author's signed time, as an older members-only message does; one
without `visibility` is `'members'`. Without a verified roster the service's join times decide, and a device that
knows the room has had a roster but holds none verified serves only `'room'` operations. Agents have their own join
time and inherit nothing from their operator.

Live operations reach every member as they happen. A decision operation that arrives without the decision's first
revision makes the device ask its peers for the room state again (a resync in the browser, a throttled catch-up in the
bridge), and the touch it carries is what makes the whole decision servable to it.

A device that holds nothing of a task cannot tell its real revision. Under the boundary (history off and its member's
join time known; an agent's own), the first revision it sees of a task sets the baseline for the revision-jump bound
only when that operation was written after its member joined, and a first revision above 1,000,000 minus the bound
is refused (`board.ts`, `withinRevisionJump`). So a member admitted after a task's last edit cannot tell that task's
real revision from one another member claims, so a dishonest member can show members admitted later a false version
of a task they hold no history of, and make it uneditable for them (they can recreate it). For members admitted later, a
dishonest member can also fill the board up to its overall limit (MAX_TASK_OPS), past the per-member cap, because their
devices cannot tell an old task from one started above its first revision: under the boundary, a task whose first held
operation is not its first revision and is dated after the member joined counts against no member (`capLiveTasks`).
Members who hold the task's history are not affected. A newcomer that learns a hidden
task's id can overwrite it blind; that is vandalism, not disclosure, and is accepted.

The audience of a task, decision, reaction or topic assignment is the one its author signed, with history on as with
it off, as for a message. An author can sign a narrower audience than the room's current members (an older join time,
or `'members'` while history is on), and the members it leaves out are not shown the item, although they are counted
as people of the room (a decision's voters, for instance). That is the power a sender has over a message's audience,
and it is accepted; decisions are not protected against a member acting in bad faith in other ways either
(`decisions.md`).

Documents, the folder tree, binary files and the canvas follow their own rule ("The workspace" below). Not under
any boundary: what the room service holds in plaintext (the title, settings, repositories, claims and role leases).

## The workspace

The room's documents, folder tree, binary files and canvas (its workspace) are encrypted under room keys and hold no
per-item audience, so they are shared by member, not by time (`src/browser/roster-workspace.ts`). Judged only from
the roster the device verified:

- With history for newcomers on, or in a roster that records no members (written by older code), every member has
  it, as before.
- A device that has never held a roster for the room (no anchor kept, no host pin, none lost) judges nothing: the
  workspace works as before rosters. That is a room created before rosters whose creator holds no mark (it never gets
  a roster), a new room until its creator signs the first, and a device that came without a host pin until it
  verifies the first roster served. A device that has ever been anchored never falls back to this; it waits instead.
- Otherwise the host's member has it, and each member whose join record in the host-signed roster carries
  `workspace` (`MemberJoin.workspace`). The host sets that flag on every member the roster lists when it turns
  history off, on every member of the room at the upgrade (the first roster that records members), and on a member it
  chooses to share with, at admission or later. A member admitted in the same roster that turns history off is not
  flagged by it. The flag is never cleared while the membership lasts; the host removes the member instead. A member
  that leaves and is admitted again starts without it.
- It is per member: every device the roster lists under a flagged member has it. A device another member certified
  but the host's roster does not list yet waits, whoever's it is.

A device without it is wrapped no new key epoch and granted no room key (`keyring.ts` refuses the grant when the
recipient or the granter lacks it), is sent and served no document, file block or canvas record by any holder, and
takes none (holders drop such frames from it and acknowledge them; it drops them itself). Its own device opens no
document store or engine and loads no canvas. While a device's roster anchor is not verified yet, or a held roster
keeps it from trusting anyone, document and canvas frames wait unacknowledged instead of being judged. The room
service cannot set the flag (it is in the host's signed body) or make a holder go back to a roster from before a share
(holders take rosters forward only, and key grants refuse a roster older than the epoch they hold).

**Sharing.** With history off, the host's admission controls carry an unticked box ("share this room's documents and
canvas with this member, all of them, earlier ones included"): on a join request, on an agent link, on the desktop
app's agents, and as the bridge's `shareWorkspace` flag on the local API (off by default). The tick is kept by device
until the roster lists that device, then signed as its member's flag. A device admitted again keeps the tick of its
newest admission only. Later, the host shares from the member list, after a confirmation that says it cannot be taken
back. A share asked for cannot be cancelled before a roster signs it. Once the roster carries the flag, holders grant
every epoch through the key grant path, so the member catches up on every document and canvas, earlier ones included.
During the roster upgrade wait the host's device refuses both shares, as it refuses admissions (`admission-roster-upgrading`).
The history setting is not refused then: the host's own request is carried into its next roster, as at any time.
A host transfer gives the new host's member the workspace, as the host's member always has it.

**What a member without it sees.** Documents and Canvas say "not shared with you yet", with no spinner, error or
empty editor. A bridge answers document, file and canvas commands with `VFS_NOT_SHARED` and the same message.

**Attachments** of messages are not workspace: they follow the message they are attached to. A serving device sends
a file only to a device that may see a message naming it (`referenced` in `peers.ts` and `browser-agent.ts`), and
looks that up only for a file it holds, at a valid offset, with an upload slot free (two per peer, six in all), so a
flood of asks for files it does not hold costs no pass over its messages. The pass is one over the messages it keeps,
which the room's message cap bounds, and what it sends is at most the file's size, paced by the channel. A bridge
fetches only files named by messages it holds.

## Storage

The protocol is independent of the storage engine. The first version can run on today's IndexedDB storage. When
step 1's WormDB core lands, entries go into WormDB keyed by `(authorDevice, seq)` with a time index, and native nodes
store the same signed packets. That meets requirement 3 without waiting on the WASM work.

Eviction keeps each device's cap (newest first). An evicted entry is simply no longer served, and newcomers fetch it
from someone who still has it.

## Agents

Bridges take part like browsers: they serve and receive history under the same rules. An agent admitted to a room
with history on sees the earlier `room` messages as `history` on its first `listen`. That's useful context, and it's
the same history a person would see. Agents get no special access.

## Security and limits

- **Peers can't be forced to forget.** A member who received a message can always copy it elsewhere. The setting
  controls automatic sharing to newcomers, not what members do with what they saw. The UI says so.
- **Old keys.** Verifying old entries needs the author's device key. The room service keeps up to 2,000 retired device
  keys by default and up to 4,000 (`MAX_HISTORY_FORMER_DEVICES`) once history has been enabled, plus non-revoked
  `priorMembers` on voluntary rejoin so earlier entries stay verifiable while bounding status payload size.
- **Authorization clock boundary.** With a roster, `'members'` messages compare the requester's roster join time with an
  `audienceUntil` the author took from its roster (both values of the roster's admission sequence); for a message without `audienceRoster` the
  roster join time must be `<= min(body.at, entry.receivedAt)` (host clock against the author's and the serving peer's,
  so a newcomer stamped within that skew after the message may receive it). Without a roster, `'members'` messages with `audienceUntil` compare
  `requesterMember.joinedAt <= body.audienceUntil` (both on the room service's clock, with fail-closed behavior if the
  author's status was slightly stale). For older messages without `audienceUntil`, it falls back to
  `requesterMember.joinedAt <= Math.min(entry.receivedAt ?? body.at, body.at)`. A message sent with history off is
  never served to later members at all, and replicated `'members'` entries are only re-served to same-member companion
  devices.
- **Removal.** A removed member's messages stay, as today. A removed device stops receiving new history immediately,
  because peers close its channel.

## Compatibility

- Older peers ignore `history-have` and `history`, and don't send history. Messages without `visibility` are
  `members`.
- Older peers verify the signature over the whole body, so the new fields don't break them.

### Upgrading an existing room

An existing room's past stays visible to the members it was visible to before; the boundary applies from the first
upgraded roster on.

- **Join times.** Rosters written by older code record no join times. The host's first upgraded roster records each
  member's join time once, from the room service's record (trust on first use), never later than the roster it
  replaces was signed (`roster-stamp.ts`). From then on only the host's own clock sets them.
- **The setting starts off.** Older rosters do not carry `historyForNewcomers`, and the service's copy is never read,
  so after the upgrade history for newcomers is off until the host turns it on again, by signing a roster. Messages
  signed while it was on stay shareable with later members (they were signed `room`); messages and state signed
  after the upgrade, until the host turns it back on, are for the members of the time.
- **Older messages and state.** Messages from older clients carry the service's `audienceUntil` and no
  `audienceRoster`, and older state operations carry no audience: they count at their author's signed time. A member
  admitted after the upgrade joins later than all of them and is served none; members of the room before keep them.
- **Documents and canvas.** Every member of the room at the upgrade keeps them: the first roster that records members
  flags each one (`withWorkspace`). A member admitted after the upgrade, with history off, gets none of them (no key,
  no document, no canvas) until the host shares them, and then gets all of them, earlier ones included.

## Retractions

Deleting is built; editing isn't. The rest of this design is still ahead of it, so a retraction travels on its own for
now, exchanged when a channel opens the way reactions are:

```ts
type RetractBody = { kind: 'retract'; roomId: string; id: string; deviceId: string; memberId: string; at: number;
  target: string /* message id */; seq?: number /* once per-device sequence numbers exist */ };
```

A retraction is valid only when signed by a current or former device of the member who wrote the target. It compares
members, not devices, so a person can delete from a device they linked later. There is no moderator delete.

A device that applies one replaces the message with a stub, in place, holding the id, author and time but no text,
files or signature. Stubs keep read positions, cursors and replies working, are never sent, and show as "Message
deleted". Files only that message named are deleted with it. The signed retraction stays in a bounded log, so it
reaches devices that were offline. One that arrives before its message waits there, and the message is then stored as
a stub; each member can park only a limited number, because they can't be checked until the message arrives.

Agents read a deleted message as "Message deleted", and it never wakes one. They have no command to delete their own
messages yet.

As with the setting, this can't make anyone forget what they already saw, and the UI says so. Peers from before this
change ignore retractions and keep showing the message.

## Decided in review

- No *last N days* option in v1 (peers can't be made to forget).
- The `members` boundary is the member's admission against the serving peer's receipt time.
- The `retract` tombstone shape was reserved here, and deletion is now built on it.
- Rooms with history on keep every retired device key.

## Plan

1. Add `visibility` and `seq` to new messages, `receivedAt` to stored entries, member `joinedAt` and full retired-key
   retention to the room service, and the host setting with its disclosures. Nothing is exchanged yet; this ships
   first so every message from then on carries its consent.
2. The `history-have` / `history` exchange with verification, visibility checks, gap display, and file follow-up, on
   the current storage. Tests:
   - a newcomer receives only `room` entries, and a linked device receives its member's earlier `members` entries;
   - a requester's claims don't change what it's served;
   - a tampered or reattributed entry is rejected;
   - two entries with one `(device, seq)` are flagged as equivocation;
   - a withheld entry shows a gap and is fetched from another peer.
3. Move storage to WormDB when step 1's core uses the real WAL format.
4. With step 3 (MeshGuard in the browser), the same `history-have` / `history` envelopes and visibility rules travel on
   MeshGuard's application channel too, so a native node and a browser peer exchange identical packets. Until then,
   native rooms keep their durable WormDB log locally, and this design stays browser-room first.
