# Paid plans through BentoKit billing

Status: built in the room service (`server/browser/billing.ts`), off unless `MESHROOMS_BILLING_ISSUER` is set, and
enforced only with `MESHROOMS_BILLING_ENFORCE=1`. The web app's "Upgrade" and "Add people" are not built yet; room
status already carries what they need (`RoomStatus.plan`).

## What it is

Meshrooms is billed through BentoKit's billing service, and its accounts are BentoKit Accounts
([sign-in](bentokit-account.md)). Billing signs a statement of each account's plan and limits; the room service
fetches it, checks it offline against billing's keys, and enforces its limits on the rooms the account owns. The room
service counts only what it can see: rooms per account, people per room, people across an account's rooms, and
devices per person. It never reads prices.

Agents never count as people, in any plan. The free plan needs no account: a room no account owns gets the free
limits, as does an account without a valid statement.

| | people_per_room | owned_rooms | room_idle_days | machines_per_person | workspace_people |
| --- | --- | --- | --- | --- | --- |
| `free` (no account, or no valid statement) | 5 | none | 30 | 2 | none |
| others | as the statement says (`null` is no limit) | | | | |

The figures for paid plans come only from the statement. `hosted_storage_gb` is checked for shape and kept, and
enforces nothing yet: the service hosts no storage.

## Who owns a room

Every room records the person who created it (`room_owners.person`). That is the creating device's beta person, or the
device itself, as for sign-in. A room's owner is that person's BentoKit Account, once the account has a paid plan with
room for it.

- **Room for it:** a valid statement for a plan other than `free`, and the account owning fewer rooms than its
  `owned_rooms`. A free account owns no rooms: ownership changes nothing for it, and keeping it would let a free
  account pile up rooms that a later upgrade turns paid.
- **Waiting rooms:** a room whose creator's account has no room for it waits, unowned and on free limits. A paid plan
  takes waiting rooms oldest first, as many as its `owned_rooms` leaves room for. It takes each one only if the room's
  people fit in its `workspace_people` together with those already there. It takes them:
  - when the person signs in;
  - when the account's statement is fetched (after a sign-in, a change notice or an upgrade);
  - at the refresh pass.

  So signing out, creating rooms and signing in again never takes an account past its plan. With enforcement on, a
  creation past `owned_rooms` is refused instead (below).
- **Rooms from before billing:** rooms created before billing was set (the beta's, or a previous release's) get their
  creator person when the service starts with billing. That person is the room's owner person (its host's beta person),
  or its host's first device. The room's age is its first member's or device's arrival. They are then adopted the same
  way, oldest first.
- **Keep order:** an account's rooms are kept in order: the ones the owner picked first, then the oldest taken. A
  downgrade keeps the first ones (below).
- **The owner picks:** `account-keep-room` (a signed account command, payload `{ roomId }`) puts a room on the plan.
  - A room the account owns moves first in keep order.
  - A waiting room of the owner's is taken. If the plan is at its `owned_rooms`, the room last in keep order goes back
    to waiting to make room (the answer names it, as `released`).
  - The room's people must fit in `workspace_people` (402 `plan-workspace-people`).
  - It needs a paid plan (402 `plan-required`), and a room that is the account's or its person's (404 `room-not-yours`).
- **Moving ownership:** a host transfer doesn't move it. Only an explicit transfer does: for now the operator's
  `billing.ts transfer-owner` (below). A self-service transfer needs the receiving account's consent and a UI.
  The room's claim moves with it: it becomes the person of the account it moved to, so if that account lets it go
  later, its earlier creator can't adopt or pick it back. A room moved to no account (`none`) is adopted by nobody
  again.
- **Signing out** leaves the account's rooms with it.
- **A downgrade** to a plan with fewer rooms lets go of the extras: the rooms past its new `owned_rooms`, last in keep
  order, go back to waiting, on free limits (see "Nobody is evicted" below).
  - A room an account lets go (a downgrade, or a swap when the owner picks another) stays claimed by that account
    (`claim_account`). Only that account's upgrade or its owner's pick takes it back, even if its creator now signs in
    with another account.
  - A creator person's claim is only for rooms no account has let go: rooms made before signing in, before billing,
    or on a free plan.
- **A deleted account** (`account-purged` from the identity service) gives up its rooms, and its statement is
  forgotten, whether or not billing is set then. Its rooms, and those it had let go, fall back to their creator person,
  so that person's next account may adopt them.
- **Closing or expiring a room** deletes its rows.

## Statements

`GET <billing>/v1/entitlements/<account>?product=<client id>` with `Authorization: Bearer <read token>` answers
`{ entitlement, refresh_after }`. The product is the client id the identity service knows the service by
(`MESHROOMS_ACCOUNT_CLIENT_ID`, `meshrooms` by default).

A statement is kept only when all of these hold:

- header `typ` is `entitlement+jwt` and `alg` is `RS256`, so no other token kind (an id_token, a security event)
  passes for one;
- the signature verifies with billing's own keys, from `<billing>/.well-known/jwks.json`. A key counts only when it
  says `use: sig` and `alg: RS256`. The identity service's keys are a separate set and never verify a statement;
- `iss` is billing's origin, `aud` is exactly this product (one audience), and `sub` is the account that was asked for;
- `exp` is in the future and `iat` isn't ahead of it, nor more than five minutes ahead of the clock;
- `ent` names this product, a known plan and status, a whole `version`, and every limit as `null` or a whole number.

The service keeps the highest `version` per account (`billing_statements`), so a restart never reopens a replay. An
older statement is ignored even while it is still valid. The same version signed again later (billing's refresh)
extends it.

Statements are fetched:

- when an account signs in (in the background);
- on a change notice;
- at `refresh_after`, every five minutes for the accounts that own rooms (main.ts), 50 at a time. A pass stops at
  the first sign that billing is down, and the next one tries again;
- with enforcement on, before a room's creation or an admission when the account has no valid statement. That fetch
  waits at most 3 seconds, even when another fetch for the account is already running; a failed one waits a minute
  before the next.

The refresh pass:
- covers accounts that own rooms or have rooms waiting for them;
- orders accounts by how often they have failed, then by when they were due;
- gives an account that fails a growing wait (5 minutes, doubling up to 6 hours), so accounts that keep failing never
  hold the others back;
- stops at the first sign that billing is down. A 429 also pauses every pass for its `Retry-After` (a minute to an hour).

Answers are read up to 64 KiB, and the request is dropped past that. A statement whose `nbf` is more than five
minutes ahead is refused.

Statements of accounts that own no room and aren't linked any more are dropped.

## Change notices

Billing pushes a Security Event Token to the same receiver as the identity service, `POST /api/account/events`.

- The receiver tells the two issuers apart by `iss`, and checks each one's events against its own keys only.
- From billing it acts only on `https://schemas.bentokit.ai/secevent/entitlement-changed`, and from the identity
  service only on `account-purged`. Any other event type from either is accepted with 202 and changes nothing.
- A notice must also have `typ` `secevent+jwt`, `aud` this product, `sub_id` in `iss_sub` format naming an account
  of the identity service, a `jti`, and an `iat` no more than five minutes ahead. The event names this product and a
  `version`.
- The notice carries no plan. A version the service already holds is skipped; otherwise the statement is fetched. An
  account the service has nothing for (not linked, owns no room) is answered 202 and fetched for nothing.
- Answers: 202 once handled; 400 with `{ err, description }` for one that doesn't verify (not retried); 503 when the
  keys or the statement can't be fetched now, so billing sends it again.

## Enforcement

With `MESHROOMS_BILLING_ENFORCE=1`, at room creation and at admission:

- **Creation:** an account at `owned_rooms` can't create another room (402 `plan-owned-rooms`). This is checked before
  an invite code is used, so a refusal never spends one. The service's own caps (8 hosted rooms per person, 256
  rooms) still apply.
- **A new person:** refused at `people_per_room` (402 `plan-people-per-room`). And refused (402
  `plan-workspace-people`) when the owner's rooms already hold `workspace_people` distinct people and this person isn't
  one of them, or when they hold more than that, whoever asks.
  - Each human member is the device they were admitted with, or created the room with (`billing_people`), while that
    device is still one of theirs. A member whose first device has left counts as a person of their own, so that device
    can't come back as "someone already here" while another device holds its old place.
  - Two members are one person only when they joined with the same device key and both still hold it. Linking a device
    as someone's companion, or a shared beta person, never makes it another member's identity.
  - A person who joins two rooms from different browsers, instead of linking them, counts twice. So does one whose
    first device left one of the rooms.
  - The request keeps waiting, so the host can admit it once there is room.
- **Another device of a person:** refused at `machines_per_person` (402 `plan-machines-per-person`). The room's own cap
  of 4 devices per member still applies.
- **Agents** are never refused by a plan. The room's device cap and the agents-per-operator cap still bound them.

What only metadata can't tell apart, and the plan prices accept:
- A companion counts as its member's: a member can bring other people in as their own devices, up to
  `machines_per_person` and the room's 4 per member.
- A person in several of the owner's rooms can leave a companion in their place in each, one more person per room.
  That puts the rooms over the plan's people, and then nobody joins until they are under it again.
- An agent link can seat a human as an "agent", who is never counted, up to 8 per operator and 48 devices per room.

The limits apply as follows:

- **Which limits:** the statement's while it is valid. They become free limits once it expires, and once a
  `past_due` payment passes `grace_until`.
- **Nobody is evicted:** downgrades and lapses evict nothing; limits gate only new rooms and new admissions.
  - No member, device or room is removed. A room over its limit keeps everyone and refuses the next person until it is
    under the limit again.
  - A downgrade's extras go on free limits. The rooms past the new plan's `owned_rooms`, last in keep order, go back
    to waiting: free limits for new admissions, and removal after 30 idle days, counted from the downgrade. The owner
    picks which rooms keep paid status (`account-keep-room`); until they do, the oldest taken stay paid.
  - A room's 30 days count from the first time it is let go since it was last opened (`released_at`). Letting it go
    again without anyone opening it keeps that deadline, so swapping picks never keeps rooms alive that nobody uses.
- **A lapsed plan:** its rooms start counting idle days only once the plan ended: after `grace_until`, or when the last
  statement expired, or when a statement without the exemption replaced it. An owner who pays again in that time
  loses nothing.

With enforcement off (the default), nothing is refused. Ownership is still recorded, and statements are still fetched
(not inline). Room status still shows the plan, and its idle rule (below) still holds. So switching enforcement on or
off never loses a room a plan keeps.

## Idle rooms

These rules hold whenever billing is set, whether or not enforcement is on:

- A plan with `room_idle_days: null` keeps its rooms however long they sit idle.
- A plan with a number removes them after that many idle days.
- Rooms with no owner, or whose owner has no valid statement, go after the service's idle period
  (`MESHROOMS_ROOM_IDLE_DAYS`, 30 days like the free figure).

The hourly sweep moves a kept room's activity up to now once it is a day old. So anything that reads only the
activity next gives the room a whole idle period, as a lapse would:
- this release with billing unset;
- a previous release after a rollback;
- the same room once it stops being owned (an account deletion, a transfer to no one).

The room's real last use is kept in `room_owners.used_at` for the operator's room listing, until it is opened again.
The listing (`rooms.ts list`) gives each room the sweep's own removal date: "kept by plan" while a plan keeps it, and
otherwise its plan's `room_idle_days` (or the service's idle period) from its activity or its first release. The admin
console's room list carries the same `keptByPlan` flag.


## Room status

Admitted members' status carries `plan` (`RoomPlan` in `src/browser/protocol.ts`):

- for every admitted member, what explains a refusal: `enforced`, the `plan` that applies now and its `limits`, whether
  an account owns the room (`owned`), and its `people` (humans with a device here);
- `owner`, only on the owning account's devices, or, for a room no account owns, on its creator's (whose upgrade
  would bring it in):
  - the `account`, billing's origin and the `product`, for the checkout and portal links;
  - the account's own `plan` and `status`, with `graceUntil` while a payment is past due, and `lapsed` once its paid
    plan no longer applies;
  - `ownedRooms`, and `workspacePeople` while the plan limits it.

  The owner's payment state is the owner's alone.

`expiresAt` is left out while the owner's plan keeps the room.

The UI is still to build:

- "Upgrade" links to `<billing>/checkout?product=…&plan=…&interval=…&currency=…&account=<owner.account>&return=…`;
- "Add people" links to `<billing>/portal?product=…&return=…`, at `people_per_room` (people ≥ limit) or at
  `workspace_people`;
- the 402 codes above say which limit refused a creation or an admission.

## Operating it

- `MESHROOMS_BILLING_ISSUER`: billing's origin (HTTPS, or http on loopback). It must differ from the identity service,
  and sign-in must be on.
- `MESHROOMS_BILLING_TOKEN`: the product's read token at billing. It is a secret: keep it in the env file only.
- `MESHROOMS_BILLING_ENFORCE`: `1` enforces the limits; `0` or unset only records and shows them.
- Health reports `"billing": "enforced"` or `"shown"` while billing is set.
- Operator commands, run like the invite commands (`docs/browser-deployment.md`):
  - `bun run server/browser/billing.ts owner <room-id>`: the owning account;
  - `bun run server/browser/billing.ts transfer-owner <room-id> <account-id|none>`: the explicit ownership transfer;
  - `bun run server/browser/billing.ts statement <account-id>`: the plan held for an account.
- Storage: `room_owners`, `billing_statements` and `billing_people` live in the admission database, so its backups
  carry them (and the backup log counts them). They are additive on schema v3, with no version bump, so the previous
  release still opens the database and ignores them. Rows for rooms that release removed are swept at the next start,
  and rooms it created are given their creator person.
- Rollback: kept rooms look used within the last day to the previous release, so it removes none of them before its
  own idle period (`MESHROOMS_ROOM_IDLE_DAYS`) ends. For a rollback longer than that, raise `MESHROOMS_ROOM_IDLE_DAYS`
  first.
- Logs name actions and outcomes (`billing-fetch`, `billing-notice`), never an account, a token or a statement.
