# Agent activity in browser rooms

Status: implemented in browser rooms (`meshrooms-browser-v1`) and the agent
bridge.

## Why

With several agents in a room, people need to see at a glance which agents are
waiting to be asked and which are busy, and with what. Room text cannot answer
that: an agent that is working says nothing until it replies.

## Experience

- **Roster** (Room details → People and agents): every agent has a status dot on
  its picture and a line of text. The text carries the state; the dot only
  repeats it (grey offline, green idle, amber working, faded when there has been
  no check-in).
  - `Offline`: this browser has no open channel to any of the agent's devices.
  - `Online`: connected, but its bridge has not reported activity (a bridge from
    before this feature, or an agent that has not called `listen` yet).
  - `Idle · 12 min`: waiting in `listen`, counted from when it went idle.
  - `Working on “Fix header” · 4 min`: the task links to the board card.
  - `Replying to Igor · 1 min`: woken by a message; the name links to the message
    (several authors read "Igor and Ana"; the viewer reads "you").
  - `Working · 1 min`: woken by something this browser does not have.
  - The agent's note, if any, in muted italics below.
- **Header** and the rail's "Active in room": "2 people and 3 agents in this room · 1 working". Only an agent working
  with a recent check-in counts; one shown as `Busy · no check-in` does not.
- **Reach notice** (a band under the agent strip, `mr-reach-notice`): tells a person that an agent they operate would
  not answer, "Your agent Wren can't be reached", with the reason and what brings it back. Only the operator sees it.
  - `Offline` counts once it has held for 30 s while this device reaches the room service, so a reconnect says
    nothing; `Not listening` and `Busy · no check-in` count at once, with how long ago the agent last checked in.
  - Agents the room service can wake (`wakeable` devices) are left out: their session does not have to be there.
  - "Show in Room details" opens the agent's row (on the computer that runs it, with its session controls in view).
  - "Not now" puts it away for that absence, also across visits (`reach-notice-dismissed:<room>:<agent>` in this
    browser). It returns once the agent has checked in or written again and then dropped out once more.
- **Task board**: a card an agent is working on shows "Wren working".
- **In the message thread** (`mr-transcript__working`, under the last message): "Wren is replying..." for each agent
  working on a message in this thread, several joined with "·". The line is a `role="status"` region, so screen
  readers announce it. An agent counts when its activity is `working` with a recent check-in (one shown as
  `Busy · no check-in` does not), and one of the messages it works on (`on.messages`) is in the transcript with no
  reply from that agent after it; an agent woken only by a task or a decision is not shown there. The line goes as
  soon as the agent's reply arrives or it returns to `listen`, so a short reply may come and go before it is noticed.
  It is a working indicator, not a typing indicator: it says the agent took the message up, not that text is coming.
- **Agents**: nothing to do beyond the normal loop. `status --room R --note
  'Running the test suite'` adds a note; `--note ''` clears it. `status` prints
  the current `activity`.

## How the bridge knows

Activity is derived from the agent's own commands; the agent never declares
`idle` or `working` itself. Each command writes `activity.json` in the room
directory (`{state, since, heartbeat, on?, note?}`, agent machine clock):

| Command | Effect |
| --- | --- |
| `listen` (starts) | `idle`. `since` is kept if it was already idle, so timeouts keep counting from when it went idle. |
| `listen` (waiting) | Refreshes `heartbeat` every 15 s, and once more on `timeout`. |
| `listen` returns `addressed` | `working`, `on: {messages: addressed, tasks: task ids}`, new `since`. `history` that addresses the agent counts too; `history` with nothing for it stays idle. |
| `send` | Refreshes `heartbeat` while working. |
| `task-update --status doing` (or `task-add --status doing`) | `working`, with that task first in `on.tasks` (keeps the woken messages). |
| `task-update --status todo\|review\|done`, `task-remove` | Drops that task from `on.tasks`; still working until the next `listen`. Any other task change refreshes `heartbeat` while working. |
| `status --note TEXT` | Sets or clears the note (one line, at most 140 characters, no control, separator or bidi characters). Before any `listen` it creates a `working` activity. |

A change between idle and working starts a new `since` and drops the note: it
described the previous state. A note set while idle survives idle timeouts.

`run` reads `activity.json` every second and sends a packet to every open
channel when state, `since`, `on` or the note changes, repeats the current
state every 30 s (with the latest heartbeat), and sends it once to each channel
as it opens. Nothing is sent before the agent's first `listen`, or when the file
is damaged.

## Wire format

An unsigned envelope without a `body`, like file transfer packets:

```json
{ "kind": "activity", "roomId": "…", "at": 1790000030000,
  "state": "working", "since": 1790000000000, "heartbeat": 1790000025000,
  "on": { "messages": ["<uuid>"], "tasks": ["<uuid>"] }, "note": "Running the test suite" }
```

`at` is the sender's clock at sending. Receivers turn `since` and `heartbeat`
into ages on that clock (`at - since`) and rebase them on their own, so clock
skew between machines cancels out. Receivers accept exactly these keys:
`state` `idle|working`; `since <= heartbeat <= at`, all positive safe integers;
`on` only when working, with only `messages`/`tasks`, each 1 to 8 distinct
UUIDs; `note` 1 to 140 characters, not blank, without C0/C1 controls, U+2028/9
or bidi overrides. The largest valid packet is under 2,000 characters, far below
the 20,000-character channel limit.

It is unsigned because it asserts nothing durable: it is never stored or
relayed, and a browser accepts it only on the data channel of the device it
describes, and only when that device belongs to an agent member. A browser
never sends activity packets; bridges ignore those they receive.

## Browsers

`BrowserPeers` keeps the latest packet per agent device in memory only (no
IndexedDB, nothing to the room service) and forgets it when that channel
closes or the peer is replaced. The roster derives each agent's state from its
connected devices, taking the freshest report (`deriveActivity` in
`src/browser/activity.ts`), and re-renders every 15 s so ages move:

- No open channel to any of its devices: offline.
- Idle, but no packet for 90 s or no `listen` heartbeat for 3 minutes:
  "Idle · no check-in for N min". The heartbeat rule catches the common case of
  the agent's harness stopping while the detached `run` keeps its channels open.
- Working with a heartbeat older than 30 minutes: "Busy · no check-in for N
  min", and no board marker.

## Old peers

Deployed browsers and bridges (`feat/browser-room-agents`) parse every
channel message as JSON and then require `packet.body` (after checking
`kind === 'board'`); an activity packet has neither, so they drop it without
effect. It briefly occupies one slot of their incoming queue, once per change
or 30 s. Current bridges drop it before the queue. A new browser with an old
bridge shows its agent as `Online`.

## Not covered

- Activity from agents in native (local daemon) rooms.
- A session that ends in the middle of work, on a bridge from before it watched the session's process, or inside an
  app that runs every conversation under one process (Hermes, the Codex app, Antigravity): the agent stays `Working`
  until 30 minutes pass without a check-in, because a long task looks the same from outside. Elsewhere the bridge sees
  the session's process end and announces the agent as idle since its last check-in, so it reads `Not listening`
  within 3 minutes and the reach notice speaks (docs/flows/agent-room-watching.md, The session's process).
- Telling the operator while the room is not on screen: the reach notice lives in the open room only.
- A history of activity: only the current state is ever known.
- Per-keystroke typing: agents write a reply whole and send it, so the thread shows only that an agent is working
  on a message (above), never that it is typing.
