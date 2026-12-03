# Signing in with the BentoKit Account

Status: built for the hosted site: the room service's side (`server/browser/account.ts`) and its section in the
Settings dialog (`web/src/app/features/settings/account-section.ts`). Off unless `MESHROOMS_ACCOUNT_ISSUER` is set. The
desktop app's local page doesn't offer it yet.

## What it is

People can sign in with their BentoKit Account. The account is linked to the **person** a browser device belongs to
on the room service: the beta person its invite admitted, or the device itself when it was never admitted. A device
key stays the only identity in rooms and the only key of end-to-end encryption: signing in changes nothing in any
room, and gives nobody a seat, a key or a message.

What it gives today:

- **Room creation comes back with the account.** A person who lost every device (cleared site data, a new computer)
  signs in on the new browser, and it joins their person: it can create rooms again without a new invite code. Room
  membership doesn't come back this way; hosts admit the new device as before.
- **A deleted account is forgotten.** The identity service tells the room service, and the link goes.
- **Paid plans.** A room's creator's account owns it once the account has a paid plan with room for it, and the
  plan's limits then apply to the room ([billing](bentokit-billing.md)). Rooms the person created before signing in
  join the account they link, as its plan allows.

The room service keeps the account id only: never an email, a name or a token. The page shows who is signed in from
what the identity service said at sign-in, kept on that browser.

## Sign-in

Authorization code with PKCE (S256), as the public client `meshrooms`; the code exchange is server to server, since
the identity service sends no CORS headers.

1. The page sends a signed `account-login` command (`POST /api/account`, the device's key, `roomId` set to
   `ACCOUNT_ROOM_ID` so no room command can pass for it). The service stores the sign-in under the hash of a random
   `state`, with the device, the nonce and the PKCE verifier, for ten minutes, and answers the identity service's
   authorization address. Three may be open per device, 20 per address (IPv4, or IPv6 /64) and 10,000 in all; past
   each limit the oldest goes, so a flood from many addresses can make someone sign in again but never refuses them. The page keeps the `state` in `sessionStorage` and goes there.
2. The identity service sends the browser to `/api/account/callback?code&state`. The service answers 303 to
   `/rooms#account-state=…&account-code=…`: the code reaches the page in the fragment, never a server log again
   (Nginx logs paths without query strings).
3. The page reads and clears the fragment at boot (`ENTRY_CONTEXT.accountCallback`). If the `state` isn't the one
   this tab started, it does nothing. Otherwise it sends a signed `account-complete` with `state` and `code`.
4. The service takes the stored sign-in once, whoever asks, and refuses it unless the **same device** signs the
   completion. A sign-in link someone passes on therefore can't link the receiver's account to the sender. It then
   exchanges the code and checks the id_token: RS256 against the identity service's signing keys, `iss`, `aud` (and
   `azp` with several audiences), `exp` and `nonce`.

Linking, in one database transaction:

| The account is linked to… | This device | Result |
|---|---|---|
| this device's person | — | nothing changes |
| nobody | its person has another account | refused: sign out first |
| nobody | — | linked to this device's person |
| an admitted person | has no admission of its own | **recovered**: the device joins that person (up to 8 devices, never for a person the operator revoked) |
| an admitted person | admitted as someone else | refused: the account belongs to another identity |
| a person with no admission | — | the link moves to this device's person |

`account-status` answers whether this device's person is linked; `account-unlink` forgets the link (the identity
service's own session is the person's to end). With paid plans on, `account-keep-room` (`{ roomId }`) is the owner
picking a room to keep on the account's plan ([billing](bentokit-billing.md#who-owns-a-room)). `/api/account/logged-out` sends the browser back to `/rooms`.

## Account deletion

The identity service pushes a Security Event Token (RFC 8417, RFC 8935) to `POST /api/account/events`, with
`Content-Type: application/secevent+jwt`, from its server: no Origin, cookie or invite.

- Checked: `typ` `secevent+jwt` (an id_token can't pass for one), RS256 signature, `iss`, `aud` `meshrooms`,
  `sub_id` in `iss_sub` format from the same issuer, a `jti`, and an `iat` no more than five minutes ahead. A late
  event is honoured: the identity service retries a deletion for as long as it takes.
- Each event is acted on once: its `jti` is kept for 30 days (`account_events_seen`), and a replay answers 202 and
  changes nothing.
- `account-purged` deletes the account's link, its rooms' ownership and its statement (whether or not billing is on
  now). The beta admission stays with the devices: an invite gave it, not the account.
- With billing on, billing's change notices come to the same receiver, checked against billing's own keys
  ([billing](bentokit-billing.md#change-notices)). Each issuer is acted on only for its own event type.
- Answers: 202 once handled, including an unknown account or another event type; 400 with `{ err, description }` for
  a token that doesn't verify (not retried); 503 when the keys can't be fetched (the sender retries).
- Keys are cached for an hour. Only RSA keys meant for signing verify: one listed with another `use` or `alg` is
  skipped. A `kid` with no such key (a rotation) refetches them at most once a minute, whoever asks, so forged
  tokens can't be turned into requests to the identity service.

## Operating it

- `MESHROOMS_ACCOUNT_ISSUER`: the identity service origin; `MESHROOMS_ACCOUNT_CLIENT_ID`: default `meshrooms`.
  Health reports `"accountSignIn": true` when it is on, and Settings shows the section only then. A return from the identity service lands on the rooms page, which opens Settings to finish it.
- The identity service must list `<origin>/api/account/callback` and `<origin>/api/account/logged-out` for each
  origin the service answers on, and send its deletion events to `<origin>/api/account/events`.
- The links (`account_links`), open sign-ins (`account_logins`) and seen event ids (`account_events_seen`) live in
  the admission database, so its backups carry them. They are created when sign-in starts, with no schema version
  change: an older server opens the same database and ignores them. `account_logins.address` was added later, with a
  default, so the first release still writes to it.
- Nginx: `location ^~ /api/account` proxies like the lobby (`deploy/nginx/meshrooms.conf`).
- Local testing: run the identity service in development mode, which accepts `http://127.0.0.1:4320` and
  `http://localhost:4320` as redirects, and set `MESHROOMS_ACCOUNT_ISSUER` to its loopback origin.
