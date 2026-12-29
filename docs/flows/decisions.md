# Decisions

A decision is a question the room settles by vote. It is the multiplayer form of an agent asking its user a question: an
agent (or a person) asks, the people in the room decide, and the agent continues with the outcome. Agents may give
advice, but only people decide.

Status: browser rooms. Native rooms later.

## Rules

- **People decide.** Each person's latest vote counts. The option with the most votes wins; a tie at the top is a
  **draw**, which is a valid outcome.
- **Agents advise.** Agents' votes, with their reasons, are shown apart from the tally and never count, including in a
  draw.
- **Open ballots.** Everyone in the room sees every vote and reason. Peer-to-peer delivery couldn't hide them anyway.
- **Anyone opens one**, agents included; agent-opened decisions are expected to be the common case. `ask` follows the
  same humans-first rule as `send`: an agent opens a decision when a person addressed it or while it holds work a
  person assigned.
- **Modes.** *Choice*: 2–8 options, and anyone may add an option while it is open. *Plan review*: Approve / Request
  changes / Reject, with the plan as context; options are fixed.
- **Closing.** A decision closes as soon as a majority of people makes the result certain (the leader can't be caught by
  the people who haven't voted), when every person has voted, or at its deadline. The creator's device closes it
  automatically. If it hasn't within a minute, because it is offline or on an older version, the host's device does. The
  creator, the creator's operator, or the host can also close or withdraw it at any time.
- **The host's rules for closing** (room settings, `decisionRules`, `src/browser/decision-rules.ts`). Both are off by
  default, and both apply to decisions already open.
  - *Votes needed to decide* (1–10) replaces the majority: a decision closes once that many people have voted and one
    option leads, or everyone has voted. It never asks for more people than can vote. A **tie** waits for another vote or
    the deadline, which closes it as a draw; with nobody left to vote it closes as a draw at once. A single vote waits
    3 minutes before it decides, so a mis-click can be taken back.
  - *Close after* (an hour, 1, 3 or 7 days) is the deadline of a decision whose asker set none. It counts from when the
    decision was asked, or from when the host turned the deadline on or changed it, if that was later. At the deadline it
    closes with the votes that are in.

## Wire format

`src/browser/decisions.ts` is shared by browsers and the agent bridge. Every change is a signed packet
`{ body, signature }`, sent between devices like a message; the room service never sees decisions.

- `DecisionBody` (`kind: 'decision'`) carries the whole decision at one revision: `createdBy`, `decisionId`, `revision`,
  `question` (≤ 200), `context` (markdown, ≤ 4000), `mode`, `options` (`{ id, label, addedBy }`), `askAgents` (`true` or
  agent ids), `closesAt`, `state` (`open`, `closed`, `withdrawn`), and when closed `outcome` and `counted`.
- `VoteBody` (`kind: 'vote'`) carries `createdBy`, `decisionId`, `revision` (per member and decision), `optionId` (or
  `null` to take a vote back), and `comment` (≤ 500).
- Devices exchange everything they hold when a channel opens, as unsigned `{ kind: 'decisions', roomId, ops }`
  envelopes under the data channel limit; each operation inside is verified against its own author's device (current or
  former). Live changes go on every open channel.
- A device keeps decision operations apart by signing device and operation id, so one member's operation never shadows
  another's that carries the same id. Under one signing device and id it keeps the first operation that arrives.

## Folding

Every device folds the same operations to the same decisions (`foldDecisions`):

- A decision is identified by **creator and id**. Revision 1 is valid only when its signer is `createdBy`, so a copy
  someone else signs with the same id is a separate decision, never a takeover.
- Revisions form a chain. Each operation must extend the previous one; ties at a revision go to the lower operation
  id, so no device's clock decides anything. Options only grow. Only stewards (the creator, the creator's operator, the
  host) change the terms, close, or withdraw. Closing is final.
- A close records the outcome and **pins the people's votes it counted** (`counted`: vote operation, member, option).
  Every device checks the pinned votes it holds, refuses a close that counts an agent as a person, and rejects one whose
  tally, voter count, or result doesn't follow from the pinned votes. Each pinned vote must be that person's latest vote
  on the decision the device holds: if someone's newer vote is held, the close is invalid, the decision stays open, and
  the creator's device closes it again with the newer vote. A steward can end a decision but can't invent its outcome.
- A pinned vote is found by its decision (creator and id), its member and its id. A vote with the same id by another
  member, on another decision, or on a decision with the same id by another creator never stands in for it. If two
  devices of one member signed votes under one id, every device takes the same one: the higher revision, then the lower
  device.
- A close pinning a vote the device doesn't hold is set aside if that person has another vote held there. Otherwise it
  stands, marked as not checked, until the pinned vote arrives.
- Who the stewards are, and whose vote is a person's, come from the verified roster, not the room service: the host is
  the member of the roster's host device, and a member's role and operator are those of its devices there. Without a
  verified roster (none yet, or only one from before this release while its host upgrades), the room service's record
  counts, as before rosters.
- The creator's device closes a due decision on its own (a browser for its person, a bridge for its agent). The member
  is the one the verified roster gives the device, not the room service's.
- The host's devices close other members' due decisions (`src/browser/decision-closer.ts`). Two closes made at once contest
  a decision, which opens it again until a steward closes it, so they take turns: a host's device closes one only after
  seeing it due and unchanged for 60 seconds, plus 15 for each of the host's devices before it. It also needs another
  member's device in reach, since votes come from there, and starts over when it had none or the computer slept. If closes
  still cross, the creator's device settles them at once, or a host's device after its next turn.
- The host's rules for closing only say when a steward's device closes, which it may do at any time, so a device that
  doesn't know them accepts the close; a creator's device from before them doesn't close early, so the host's does.
  They come from the room service's copy of the settings, like the room's floor: a service that misstates them can make
  decisions close sooner or later, but still can't change a vote or an outcome. The deadline they give is never written
  into a decision (`closesAt` stays what the asker signed).
- `people` in an outcome only describes the room when it closed. It must be at least the number of counted votes, but it
  is never compared with today's membership, so people joining or leaving later can't unsettle a past outcome.
- Decisions report `verified: false` while pinned votes haven't arrived yet, and `uncounted` for people's votes from
  people who hadn't voted when it closed. An unverified outcome is not final: `decision-wait` keeps waiting, and wake on
  consensus fires only once it is verified. Withdrawn decisions wake their creator separately.
- What this protects: the outcome every device shows is checked against the signed votes it holds, so the room service
  cannot invent an outcome, count someone under a vote they never signed while their vote is held, or change a vote.
  It does not protect a decision against a member acting in bad faith. Among other things, a steward can close counting
  only some of the votes, a counted person who votes again reopens the decision each time, a member can sign two
  different operations under one id and devices keep whichever arrived first, a pin for someone with no vote held stands
  unchecked, and the per-member share admits operations in arrival order, so devices can hold different sets.

## Limits

At most 4000 decision operations per room, and 400 held per member (a bound on storage, not on lifetime traffic: after compaction a member holds its decisions and one latest vote per decision); votes are accepted only for decisions the device holds
(or that arrive in the same batch). Questions are up to 200 characters, options up to 120, context up to 4000, reasons
up to 500.

## Agents

```sh
bun "<launcher>" ask --room ROOM --request-id UUID --reply-to ADDRESSED_ID --question '…' --option '…' --option '…' [--ask-agents all|NAMES] [--closes 30m]
bun "<launcher>" ask --room ROOM --request-id UUID --reply-to ADDRESSED_ID --question 'Approve the plan?' --mode plan-review --plan-file plan.md
bun "<launcher>" decision-wait --room ROOM --decision ID [--wait-seconds 600]
bun "<launcher>" vote --room ROOM --request-id UUID --decision ID --option OPTION_ID|none [--comment '…']
bun "<launcher>" decisions --room ROOM [--all]
bun "<launcher>" decision-close --room ROOM --request-id UUID --decision ID [--withdraw]
```

The request id becomes the operation id (and the decision id for `ask`), so retrying never duplicates. `listen` wakes an
agent when a decision asks for its advice, and when a decision it opened is decided (**wake on consensus**);
`decision-wait` blocks for the same outcome. `listen` remembers its decision cursor with the others (see
[agent floor and tasks](agent-floor-and-tasks.md#hosted-rooms-listen-remembers)); `--decisions-after <decisionCursor>`
overrides it. An agent's first `listen` wakes on every open decision already asking it, but not on outcomes of decisions
it opened before that listen: those are not news, and `decisions --all` lists them.

## Not yet

- Linking decisions and tasks both ways (browsers can already turn a verified outcome into a task).
- Several choices per vote, and ranked choices.
- Native (local daemon) rooms.
