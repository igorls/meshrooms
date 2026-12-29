# Notifications

What Meshrooms tells a person outside the page: the desktop app's native notifications and the browser's. Both follow
one list of what can be told, one set of rules, and the person's settings on the device that shows them.

Status: the desktop app on Windows, macOS and Linux, and hosted browser rooms. Nothing is pushed to a closed browser or
a phone: see "Not covered".

## What is told

`src/browser/notify-catalog.ts` lists every kind with its tier, whether it is on by default, and where it can be told.
The daemon's feed, the browser's rules and the Notifications page of Settings all read that list.

| Tier | Kind | Told when | Where |
|---|---|---|---|
| Someone is waiting | `agent-request` | An agent the person operates asks them something in private and waits for the answer | Both |
| | `join-request` | Someone, or a guest's agent, waits to be let into a room the person hosts | Both |
| | `approval` | A request waits in the app's Approvals window. Always on | App |
| | `agent-stopped` | The watcher paused or halted one of the person's agents, or its session did not start | App |
| | `agent-security` | An agent's binding was changed outside Meshrooms. Always on | App |
| For you | `mention`, `reply` | A message mentions the person or replies to one of theirs | Both |
| | `needs-person` | An agent marks a thread as waiting for a person | Both |
| | `decision` | A decision needs the person's vote; the app reminds once more an hour before it closes | Both |
| | `task` | A task the person asked for was handed in or finished | Both |
| | `agent-unreachable` | An agent the person operates would not answer: off the room for 30 s, not listening, or silent in the middle of work | Both (the browser for the open room only) |
| | `admitted` | A host let the person into a room they asked to join | Both |
| | `message` | Any message, in a room the person set to All messages | Both |
| Good to know | `agents-live` | Which agents are live when the app starts or reconnects | App |
| | `room-closed` | A room closed, or the person was removed from it | Both (the browser for rooms it holds) |
| | `remote-control` | One of the person's other devices ran a prompt on this computer | App |
| | `update`, `service` | An app update waits for a restart; the background service is down and did not start | App |
| | `decision-closed`, `member-joined` | A decision closed; someone joined a room. Off unless turned on | App |

The tier decides how a notification is shown:

- **Someone is waiting** stays on screen until dismissed, makes a sound, and waits 5 s (not 30 s) before a second one
  replaces it. It is never held back by the minute's cap.
- **For you** is one notification per room, replaced as more arrives ("2 new mentions and 1 reply to you in Launch").
- **Good to know** is shown without a sound.

None of them goes past the system's own Do Not Disturb or Focus.

## Rules

Both surfaces apply the same rules.

- **Not while the person is looking.** The browser posts nothing while its tab is visible and its window focused: the
  bell and the room list show it. The app posts nothing about the room its local page shows in front; the page says
  which room that is (`POST /api/local/notify/viewing`, again every 20 s; the app forgets after 35 s).
- **One device speaks.** A browser stays quiet about a room while the person's desktop app is online in it. Each
  room's count carries that (`UnreadCount.app`, from the app's device label and session in the room's status).
- **The first sight of a room is the baseline.** What a room held when it was first seen is not news. Join requests
  and agent requests are the exception, because they expire: the app tells those that already wait when it starts.
- **Tags.** A notification is about one thing: a room's messages (`room:<id>`), its door (`join:<id>`), its agents'
  requests (`ask:<id>`), its unreachable agents (`reach:<id>`), the agents, the approvals. A later one with the same
  tag replaces it.
- **Withdrawals.** When what a tag told is settled, its notification is taken down: the person read the room to its
  end, nobody waits at the door any more, the request was answered or expired, the agent is back, no approval waits.
- **Held is dropped.** With the master switch off, during a pause or in the quiet hours, nothing is told, and nothing
  is kept to be told later. The bell still lists it. The two locked kinds are told regardless.
- **Text.** A notification is one line: a room's title (40 code points), a name (40) and at most 80 code points of what
  was written, with control, bidi and zero-width characters removed. With "Show message text" off it names who and
  where only. A join request never shows the requester's own name in the browser. Attachments are never named. The
  daemon also replaces anything that looks like a path.

## Settings

Settings are kept per device, and the Notifications page of Settings says which device it is showing.

- **The desktop app:** `notifications.json` in the person folder holds `{ rooms, settings, locale }`: each room's
  level, the switches, and the language the daemon writes notifications in (the page tells it). The page reads and
  saves them through the local API (`GET|POST /api/local/notify`), and `person notify-settings` prints them. A locked
  kind stays on whatever is saved: the page that could silence an approval is what approvals guard against.
- **A browser:** its own storage (`notify-settings`, `notify-levels`). Other tabs follow through the storage event.

What the page offers:

- whether notifications can reach the person at all, with a button to turn them on and one to send a test;
- the master switch, and a pause for an hour or until tomorrow morning (also in the app's tray menu, and
  `person notify-pause --for hour|tomorrow|off`);
- a switch per kind, grouped by tier;
- each room's message level: Mentions and replies (the default), All messages, or Off. Room settings has the same
  control for the open room;
- the sound (all, only when someone is waiting, none), whether message text is shown, and whether a count is shown;
- quiet hours.

**Permission in the browser** is asked only from a press: the button on the Notifications page, or a one-time prompt
shown the first time something for the person arrived while they were not looking and the browser had never been
asked. It is never asked when a page loads.

## The desktop app

The daemon keeps the feed (`server/notifications.ts`), the app posts it (`desktop/src-tauri/src/notify.rs`).

- **The feed** (`GET /api/local/notifications`, control token only) answers notices and withdrawals in order, and
  `prefs`: what the app needs of the settings for the notices it writes itself (the language, a pause, the count, and
  the switches of `agents-live`, `update` and `service`).
- **Sources.** New messages come from the local API's event feed. A room that changed is read again once it has
  settled for a second: its digest gives `needs-person`, `decision` and `task`, and an unread count of zero takes the
  room's notification down. Agent requests come from each room's `operator-requests.json`, join requests from its
  status file, the agents and approvals from their files every 5 s, remote prompts from `control.log`.
- **Windows.** The app shows the toast itself, with a tag and group so it can be replaced and removed, and
  `scenario="reminder"` for the first tier. A click on the toast reaches the app while it runs. An installed build's
  toast also has an **Open** button that follows a `meshrooms://open?v=1&room=<id>` (or `&window=review|approvals|
  home`) link, which Windows hands to the app even after it quit. Anything can fire that link, so it does only
  what the tray does: it opens a room the person is in, or shows one of the app's windows, at most once every 3 s.
  The Remote control window is not one of them: a remote prompt's toast opens it through the running app itself (a
  foreground activation), never through a link.
  "For you" toasts have a **Pause for 1 hour** button.
- **macOS.** The notification waits for its click on a thread of its own (`mac-notification-sys`). That library can't
  replace or remove a delivered notification, so tags and withdrawals do nothing there, and there are no buttons.
- **Linux.** Over D-Bus (`notify-rust`): urgency, the desktop entry and category hints, `replaces_id` for a tag,
  closing for a withdrawal, and a default action for the click where the notification server offers actions. Where it
  offers none, the "agents live" notice sends the person to the tray instead of asking for a click.
- **The tray** shows how much waits for the person (approvals, mentions and replies, people at a door): a dot on the
  icon on Windows and Linux, the count beside it on macOS, and the number in the tooltip. Its menu has Pause
  notifications.

## The browser

`web/src/app/state/notify/notify-watch.ts` decides what to post from what the stores already hold (each room's digest
and count, the agents' requests, the room events of the rooms the tab holds), and `web/src/app/platform/notifier.ts`
posts it.

- A notification is shown through the service worker's registration where the page has one (`showNotification`; the
  only way that works on Android), and from the page otherwise. Nothing is pushed to the worker.
- A click focuses a Meshrooms tab (the one already on that room first), which then goes to the room and to what the
  notification was about; with no tab open it opens one. The worker follows only this app's own routes.
- While notifications are on and permitted, the rooms held in the background stay connected however long the tabs are
  hidden (`keepBackgroundWhileHidden`), instead of disconnecting after 5 minutes. A browser throttles hidden pages, so
  a notification can arrive up to about a minute late.
- The installed app's badge counts everything that waits on the person: agent requests, what the rooms' bells count,
  and who is at a door.

## Checks

- `server/notifications.test.ts`: the feed's rules as they are (settings, tiers, tags, withdrawals, each source).
- `src/browser/notify-catalog.test.ts`: the catalogue, the settings' cleaning, quiet hours and pauses.
- `web/src/app/state/notify/notify-watch.spec.ts`: the browser's rules, with events delivered through the real bridge
  while the tab is hidden; `web/src/app/features/settings/notifications-page.spec.ts` and
  `web/e2e/specs/settings/notifications.spec.ts`: the settings page.
- `cargo test` in `desktop/src-tauri`: the feed's entries, the settings the app goes by, the toast's XML, the open
  link. With `MESHROOMS_TEST_TOASTS=1` on Windows, `cargo test windows_takes` shows three real toasts and takes each
  down again, to check that the system accepts them under their tags.
- `scripts/notifications-smoke.mjs`: for real, a mention from a browser to the app through the daemon.

## Not covered

- **A closed browser, and phones.** With no Meshrooms tab open nothing runs, so nothing is told. Web Push would need
  the room service to learn that a member has something waiting; it is not built.
- **Answering an agent's request on the app's local page.** The app tells the request and opens its room, but the
  local page has no request inbox yet: the answer is given from a browser or phone where the person is in the room.
- **macOS:** replacing and removing notifications, buttons, and time-sensitive delivery need `UNUserNotificationCenter`.
- **Windows:** a click on the body of a toast left in the notification center after the app quit does nothing; its
  Open button works.
- **Settings across devices.** Each device keeps its own; nothing syncs them.
