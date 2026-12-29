---
name: Meshrooms design system
description: Token-driven design system generated from web/src/styles/tokens.css for browser-hosted and local daemon rooms.
colors:
  accent: "#285de5"
  accent-hover: "#214fc8"
  accent-ink: "#234c99"
  accent-tint: "#eaf0fd"
  accent-soft: "#eef3fc"
  text: "#202b3b"
  text-muted: "#626d7d"
  text-subtle: "#475569"
  text-secondary: "#52657d"
  border: "#e2e7ee"
  border-field: "#b8c3d1"
  border-control: "#cdd5df"
  surface: "#ffffff"
  surface-2: "#f8fafc"
  surface-soft: "#f5f7fa"
  surface-switch: "#e7ebf0"
  page: "#eef1f5"
  rail: "#182634"
  rail-active: "#304458"
  rail-text: "#f2f6f9"
  rail-secondary: "#c4d1de"
  viewer: "#0a1017"
  focus: "#5b85f2"
  live: "#358573"
  online: "#3f8f6f"
  working: "#d49423"
  offline: "#a3adba"
  agent: "#1f6f5c"
  phone: "#5b3fa8"
  success-bg: "#e9f3ee"
  success-text: "#294f40"
  error-bg: "#fcefeb"
  error-text: "#8d352b"
  warn-bg: "#faf3e3"
  warn-text: "#6b4f1d"
typography:
  display:
    fontFamily: "Manrope Variable, Segoe UI, sans-serif"
    fontSize: "26px"
    fontWeight: 750
    lineHeight: 1.3
    letterSpacing: "-0.025em"
  heading:
    fontFamily: "Manrope Variable, Segoe UI, sans-serif"
    fontSize: "22px"
    fontWeight: 750
    lineHeight: 1.25
    letterSpacing: "-0.03em"
  title:
    fontFamily: "Manrope Variable, Segoe UI, sans-serif"
    fontSize: "17px"
    fontWeight: 700
    lineHeight: 1.5
  body:
    fontFamily: "Manrope Variable, Segoe UI, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.7
  ui:
    fontFamily: "Manrope Variable, Segoe UI, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Manrope Variable, Segoe UI, sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.5
  meta:
    fontFamily: "Manrope Variable, Segoe UI, sans-serif"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: 1.4
  micro:
    fontFamily: "Manrope Variable, Segoe UI, sans-serif"
    fontSize: "11px"
    fontWeight: 600
    lineHeight: 1.35
  code:
    fontFamily: "Cascadia Code, Consolas, monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.6
  mono-ui:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: 1.4
rounded:
  label: "4px"
  control: "8px"
  card: "10px"
  surface: "12px"
  dialog: "16px"
  sheet: "22px"
  pill: "999px"
  round: "50%"
spacing:
  space-1: "4px"
  space-2: "6px"
  space-3: "8px"
  space-4: "10px"
  space-5: "12px"
  space-6: "16px"
  space-7: "20px"
  space-8: "24px"
  space-9: "40px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "#ffffff"
    rounded: "{rounded.control}"
    minHeight: "44px"
    padding: "12px 16px"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    minHeight: "44px"
    padding: "12px 16px"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    minHeight: "44px"
    padding: "8px 12px"
  role-label:
    textColor: "{colors.text-muted}"
    typography: "{typography.micro}"
    rounded: "{rounded.label}"
    padding: "0 6px"
  composer:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.surface}"
---

# Design System: Meshrooms

## Overview

Cool paper, slate text, blue actions and a navy room rail support a conversation surface with multiple independent rooms grouped by project. Light and dark schemes are driven by `web/src/styles/tokens.css`, with system `prefers-color-scheme` defaults and explicit `[data-theme]` overrides. Dark has two palettes, chosen in Settings → General → Dark palette: Navy, the default, on the rail's navy hue with the brand blue as its accent, and Graphite (`[data-dark-palette='graphite']`), the same lightness ladder and contrast step for step on a near-neutral violet-grey with a violet accent. Graphite restates only the tokens that differ, for both system dark and an explicit `[data-theme='dark']`; anything that reads tokens into a frame or canvas re-reads them on `ThemeStore.appearance()`, not just on light/dark. The approved public brand is **Meshrooms by WormDB**.

The shared vocabulary is open transcript rows, compact sentence-case metadata labels, restrained borders and explicit share previews. There are no shipping raster assets; the wordmark and interface icons are inline SVG.

## Colors

### Primary

Blue (`--color-accent`) marks send, join, invite and primary actions, text links and carets. Focus uses its own lighter blue outline (`--color-focus`).

### Neutral

`--color-surface` holds the transcript and fields; `--color-surface-soft` and `--color-page` distinguish context from conversation. `--color-text` and `--color-text-muted` separate content from metadata. `--color-border` provides quiet surface boundaries. `--color-rail`, `--color-rail-active` and `--color-rail-text` form the navy navigation treatment. `--color-viewer` is the near-black behind an opened image, the same in both themes.

### Status

`--color-live` / `--color-online` green, `--color-working` amber and `--color-offline` slate accompany explicit text labels. Success, warning and error feedback pair their background and text tokens; a colored dot is never the sole state description. High-contrast Windows `@media (forced-colors: active)` rules map focus rings, selections, borders, active indicators and status dots to system colors.

## Typography

Manrope Variable with Segoe UI and sans-serif fallbacks serves the interface (`--font-ui`). Cascadia Code with Consolas (`--font-mono-code`) serves markdown code blocks, and `ui-monospace` (`--font-mono-ui`) serves pairing codes and fingerprints. The UI root size is 14px; message body uses 15px (`--text-body`) with line-height 1.65 (16px with line-height 1.55 in the phone layout, where it is read at arm's length) and a maximum measure of `72ch`.

Headings use 22px (`--text-heading`) and display headings use 26px (`--text-display`). All interface metadata respects an **11px (`--text-micro`) legibility floor** across desktop and mobile, with sentence-case labels and `tabular-nums` for counts and timers.

## Layout

The left rail holds a project-grouped room list and navigation links. The main column holds the room header, agent strip, Needs you bar, scrollable virtualized transcript, and composer, with one collapsible/covering side panel on the right, Activity (`work` in the code; `mr-side-pane` for its first page and one task or decision; the task board, decisions, files and canvas are its sections). Everything that is not the room's work (its name, color, members, notifications, rules, the person's own picture and devices) is in Room settings, a dialog (`mr-room-settings-dialog`); the side panel is for work only. The header has one way to each: the room's name opens Room settings, the Members button (faces, the word, the count) opens it on Members, and the Activity button opens the panel. Its first page never grows with the room: its four sections with a count each, then at most three lines of what needs the person and three of what is being worked on. A new kind of work is a row there, not a header button. Beside the conversation, the one line between the two is the resize handle along its whole height (`mr-resize-handle`): it takes no room of its own, lies almost wholly on the panel's side so the conversation's scrollbar stays free, and lights up in the accent while hovered, dragged or focused; the arrow keys move it and a double-click puts the first width back.

Desktop uses a persistent rail and scrollable conversation.

The phone layout applies to a narrow window (`<= 760px`) and to a touch screen too short for the desktop layout (`max-height: 500px` with a coarse pointer: a phone held sideways). It is one query, `COMPACT_VIEWPORT` in `web/src/app/platform/breakpoints.ts`, and every phone rule in the CSS uses it. There the rail gives way to three bars: a compact navy header on the app's pages (`--phone-header-height`, `52px`: the wordmark, Create a room, Settings), a tab bar along the bottom edge (`--tabbar-height`, `56px`: Your rooms, Needs you, Requests, Devices, and Agent apps on the desktop app's page), and, inside a room, the room header with a row of views under it. Bars pad themselves by the safe-area insets. Dialogs and every dropdown panel are bottom sheets, and fields are typed in at 16px on any touch screen (a global rule in `web/src/styles/base.css`), so iOS never zooms the page into one; the placeholder is the same size.

## Elevation & Depth

Borders and surface tone provide most depth. Shadows (`--shadow-pop`, `--shadow-float`, `--shadow-dialog`, `--shadow-sheet`, `--shadow-tab`) are reserved for popovers, floating pills, modals and active segments. Interactive transitions use explicit properties (`140ms`–`240ms` `--ease-out`), focal transitions use named motion tokens in `web/src/styles/motion.css`, and `@media (prefers-reduced-motion: reduce)` zeroes spatial shifts and focal durations while keeping useful `120ms` opacity/color feedback outside the design-PR surfaces.

## Shapes

Small rounded labels (`4px`), controls (`8px`), cards (`10px`), surfaces (`12px`), dialogs (`16px`) and compact sheets (`22px`) establish the hierarchy. Human avatars are circular; agent avatars have rounded square silhouettes (`5px`/`7px`/`10px`/`12px`). Interface icons use outlined SVG strokes in `web/src/app/ui/icon/icons.ts`.

## Components

- **Buttons:** primary controls use `--color-accent` and `#ffffff`; secondary controls use `--color-surface` with `--color-border-control`. Standard controls have a `44px` minimum height (`--control-height`), compact controls use `32px` (`--control-height-compact`), and on `(pointer: coarse)` all interactive controls expand to at least `44x44` hit targets.
- **Inputs and composer:** fields have `--color-border-field` borders and use custom Angular Aria `mr-select` dropdowns (native `<select>` is forbidden). Standard interactive elements (buttons, links, rows) use a `3px` focus outline (`--focus-ring-width`) with `3px` offset (`--focus-ring-offset`), or `-2px` inset inside scroll regions and rows. Anything a person types into never wears that detached outline: its own border turns `--color-accent` and a soft `3px` halo (`--field-halo`, `--field-halo-invalid` when invalid) hugs it, through `.mr-field-control`, or `.mr-field-focus` for a field that keeps its own size and padding (`web/src/styles/shared.css`). A field drawn inside a larger shape (the welcome band's name pill) puts the accent edge and halo on that shape and draws none of its own. The composer never grows past the conversation column: the conversation gives way to it, and the decision form above the message box is the one part that shrinks. The form's fields scroll while its last row (Ask agents, Closes, Cancel and the submit button) stays in view; when fewer than `9rem` would be left for the fields, the whole form scrolls instead. On the compact layout the open form takes the composer's place: the message box and a reply in progress are hidden, drafts kept, until the form closes.
- **Checkboxes:** every ticked choice wears one box, `span[mrCheck]` (`web/src/app/ui/check/`), styled once in `web/src/styles/checkbox.css`: settings rows (`label[mrCheckboxRow]`, where a real, invisible `input.mr-check-input` sits over the box and drives it with `:checked`), multi-select votes and markdown checklists (driven by `checked`). It is an `18px` rounded square (`5px` corners; a markdown checklist sizes it to its text) with a `1.5px` `--color-border-field` edge. A multi-select vote option, in the conversation and in the decisions panel, wears the round one (`.mr-check--round`): the same box and motion as a `20px` circle (`--space-7`, `--radius-round`), so a question to answer reads apart from a setting. checked, the `--color-accent` fill covers the edge and a white tick is drawn as one stroke. Checking springs the fill out from the centre (`--dur-glide`, a soft `linear()` spring), sends one ring rippling `9px` outward as it fades (`--dur-arrival`, `--ease-arrive`), and draws the tick just after (`--dur-emphasis`). Unchecking takes the tick back and closes the fill, faster than it came (`--dur-feedback`, `--ease-exit`). The box gives to `0.88` under a press and springs back on release. Whatever holds the box and takes the click carries `.mr-check-host`, which darkens the edge, or the fill to `--color-accent-hover`, on hover. Keyboard focus rings the box itself, `2px` out. Every change, the ripple included, is a transition, so a list that renders already checked replays nothing. Reduced motion fades the fill and tick in place, with no spring, ripple, drawing or give; forced colors draw it in `CanvasText`, `Highlight` and `HighlightText`. Never a bare native checkbox or `accent-color`.
- **Dropdown panels:** every menu, `mr-select` list, picker and small settings panel opens through the `mrPopover` directive (`web/src/app/ui/popover/`) and is drawn by `.mr-popover-surface`. On a phone the same panel is a bottom sheet (the directive marks its pane `mr-popover-pane--sheet`): full width, `22px` top corners, a grabber mark, risen from the bottom edge over a dimmed page that closes it when pressed, above the on-screen keyboard. Otherwise a panel sits `6px` from its trigger at the asked-for corner: under or over it (`below-start`, `below-end`, `above-start`, `above-end`) or beside it, as from a vertical toolbar (`end-top`, `end-bottom`, `start-top`, `start-bottom`). It turns to the other side or edge when there is no room and stays `8px` inside the window. When no side has room for the whole panel it takes the side with more room (at least `120px`), is cut to that room and scrolls inside, so it never covers its own trigger. Once open it keeps its side while its content changes (a list being filtered never jumps over its trigger) and is placed again as it grows or shrinks and when the window changes. There are no hand-placed panels: a panel toggled with `@if` and positioned with `position: absolute` has no flip, no exit and no sheet. A panel grows out of the corner it hangs from, coming `--pop-shift` from its trigger's side (`--pop-scale`, `--dur-pop-in`, `--ease-arrive`; the pane carries `mr-popover-pane--below`, `--above`, `--end` or `--start`). It goes back toward the trigger faster (`--dur-pop-out`, `--ease-exit`). The icons on its rows (a menu's, a sheet's actions, a select's tick, anything marked `.mr-popover-icon`) arrive just behind it, one row after another (`--pop-icon-step`), and shrink away with it. The trigger's own icon answers on its `aria-expanded`: a chevron turns over (`.mr-chevron`), the dots of "more" stand up (`.mr-trigger-icon--turn`), a plus turns into a cross (`--cross`), the sort mark flips (`--flip`) on a soft spring (`--ease-spring`), the bell swings (`--ring`), and a picker's icon gives a small bounce (`--pop`). An autocomplete over the message box (mentions, tasks) stays in place over it and rises out of it the same way. Reduced motion keeps the fade and drops the scaling, the travel, the icons' entrance, the turn, the swing and the bounce.
- **Find in room:** (`web/src/app/features/room/conversation/find-bar.*`) a popover through `mrPopover`, never a band of its own: the bands over the conversation stay as they are. It hangs `below-end` from what opened it: the header's search button on a wide layout, the Find pill over the transcript where the header has none, and on a phone (where Find is in the room actions menu) the header's buttons. Ctrl/Cmd+F opens it from anywhere. The card is the field (`.mr-find-pop`, `440px` at most): the search icon, the words typed straight onto it, how many matches, up and down behind a hairline, and close; while the words are typed in it the card takes the accent edge and `--field-halo`. The opener says it is open (`aria-expanded`, a small bounce of its icon) and pressing it again closes Find. With words in it, a press elsewhere leaves Find open so the matches stay lit, as a browser's find does; empty, it closes. Escape and close always close it, and the focus goes back to the opener. On a phone it stays a dropdown (`[sheet]="false"`), not a sheet, so the matches behind it are not dimmed.
- **Tooltips:** a short plain-text hint is the `mrTooltip` directive (`web/src/app/ui/tooltip/`), never the native `title` on a control. Two kinds of native `title` remain on purpose: one that only reveals text the layout truncated (a name, a path, a link's address), and the hints on rows of the virtualized transcript (message, outcome, task and decision rows), where a directive per row would cost every scroll. It opens after the pointer rests `500ms` on its trigger, at once on keyboard focus, and without the wait within `300ms` of another tooltip closing; it closes when the pointer or focus leaves, on Escape (which then goes no further), on a press and when its trigger scrolls, and the pointer may move onto it. It sits `6px` from its trigger on the asked-for side (`top` by default, `bottom`, `start`, `end`), turns to the opposite side and then the other axis when there is no room, and stays `8px` inside the window, in the top layer so it shows above dialogs. The surface is the `--color-tooltip-*` tokens (dark in both themes, edged so it reads on the rail), `--text-meta`, `260px` at most, with an optional shortcut (`mrTooltipKeys`); it fades in over `--dur-feedback` with a `3px` approach from its trigger, and reduced motion keeps only the fade. It never opens for touch and never holds controls, so nothing a person needs may live only in a tooltip. `mrTooltipAria` says what it is to assistive technology: a description (default), the label of an icon-only control, or `none` when the trigger already says it.
- **Room bands:** rows between the room header and the conversation. The welcome band (`web/src/app/features/room/notices/welcome-banner.*`) fades from `--color-accent-tint`; its names are dashed pills that turn, in place, into the same pill with a solid accent edge and `--field-halo`, a save tick and a cancel cross where the pencil was; Invite people is a pill in `--color-accent-ink`. On a phone it keeps to two rows (the title with Invite, labelled just Invite, and Done at its end; then the two names) and drops the sentence under the title. Join requests (`join-requests.*`) are the room asking the host to decide: a band fading from `--color-working-soft` with an amber signal that rings three times when it opens and again when someone new knocks, then rests; an amber count. The heading stands in its own column beside the requests, and each request is one line: the newcomer's avatar ringed in amber, then name, kind, device and key; Decline & block as quiet error-coloured text, Decline, then Admit (primary, with a tick) at the end, the actions on the same right edge as the bands around it. On a phone the heading sits above the requests and the actions take their own full-width line.
- **Needs-you bell:** (`mr-inbox`, `web/src/app/features/shell/inbox.*`) a bell button with a count badge (`99+` at most) sits in the room header before Invite, in the corner of the rooms page's masthead once there is a room, and in the phone's rooms bar; its `rail` surface is for navy. It opens a `380px` panel through `mrPopover` (`below-end`) titled Needs you, grouped by room and, inside the open room, by topic. The open room's rows are listed one by one (a mention, a reply, an agent that needs input, a decision awaiting a vote, a finished task to review) with who, an excerpt and the time; pressing one shows it, marks it seen and closes the panel, and Clear marks the whole room seen. Every other room that needs the person is listed the same way, from its digest (`src/browser/attention-digest.ts`): whoever holds a room (the tab showing it, the tab keeping it in the background, or the person device on this computer) works out what needs the person there and keeps that list beside the room's messages, never in `localStorage`. Pressing one of those rows opens its room at what the row named and marks it seen; Clear marks that room's list seen; join requests are listed by name. A room with no digest yet says only how many messages are for the person. The room list's `N for you`, the bell and the room's own Needs you strip read the same list with the same windows and seen marks, so they show the same number. Arrow keys, Home and End walk the rows; Escape closes and returns focus to the bell. With nothing waiting it says so.
- **Phone tab bar:** (`mr-mobile-rooms-bar`, `web/src/app/features/shell/`) the app's pages on a phone: an icon on a pill over its name, the pill filled with `--color-accent-tint` for the page shown and pressed in under a finger. The bell is one of the tabs (`mr-inbox` on its `tab` surface) and opens its list as a sheet. The shell draws the bar under the rooms page; Devices and Agent apps, which stand outside the shell, draw their own (`standalone`), so the bar is on every app page and never inside a room.
- **Room views:** (`mr-room-views`, `web/src/app/features/room/header/`) on a phone a panel covers the conversation, so the conversation and the panels are views of one place: Chat, Activity, Decisions, Tasks, Files and Canvas, in the Activity panel's own order, as a `tablist` of `44px` tabs that scrolls sideways with a `2px` accent mark under the view shown. A sideways flick across the room (`view-swipe.ts`) shows the view beside it; it never starts in a field, in something that scrolls sideways itself, or in a part marked `data-view-swipe="off"` (the canvas). Under the row a panel has no header of its own: its name stays for assistive technology, its close button is not drawn, and the header's menu keeps only the actions (Find, Invite, Members, Room settings, Mesh, the desktop app). The room's name and the line under it, who is here, are one press of `44px` that opens Room settings. In short landscape the row rides the header's own row. The phone rules for the parts of a room that are always on screen (its header, the agent strip, Needs you) are in `web/src/styles/phone-room.css`, keyed on the `is-phone` class the room page sets, not in those components' own styles: the components load in the room's first chunk, which has a size limit.
- **Message gestures:** (`message-gestures.ts`) on a touch screen a message is dragged toward the end of its line to answer it (the row follows the finger, a round answer mark comes in from the edge and fills with `--color-accent` past `56px`, where letting go answers) and held for `450ms` to open its actions as a sheet: the reactions in one row of `52px` keys, then Reply, Thread, Copy text and Delete as `.mr-sheet-action` rows. The hover bar of actions is not drawn on a touch screen, and a held press selects no text, which is what Copy text is for. Neither gesture starts on a control.
- **Typing on a phone:** while the on-screen keyboard is up in the phone layout, the rows between the room header and the conversation (the views, the agent strip, topics, notices, the Needs you pill) are not drawn (the welcome band stays while one of its own names is being typed), so the conversation keeps the height the keyboard leaves. The shell knows the keyboard is up from the visible viewport (`web/src/app/platform/keyboard-watch.ts` sets `data-keyboard` on it when the viewport loses more than `150px` of height at the same width), which holds on Android, where the page is resized, and on iOS, where it is only covered; focus alone never hides anything. Needs you is otherwise one floating pill over the foot of the conversation, and the line under the message box shows only when it has something to say (a draft or connection problem, files a reload would lose, nobody else here yet).
- **Transcript:** messages are open rows (`dir="auto"`, `overflow-wrap: anywhere`) with avatars and metadata, not speech bubbles. Reply references truncate with tooltips; hover/focus actions appear without creating idle per-row stacking contexts.
- **Dialogs and sheets:** every modal is the one shell, `dialog[mrDialog]`, opened through `DialogService` (`web/src/app/ui/dialog/`): a native `<dialog>` in the top layer, so the page behind is inert, focus stays inside, and Escape, a press on the backdrop (one that also began there) or the close button closes it; focus then returns to what opened it. Each dialog names itself by its title (`labelledBy`), and a confirmation is an `alertdialog`. Widths are the `--dialog-*` sizes (`confirm` 420px, `form` 480px, `invite` 624px, `mesh` 780px); `viewer` is the whole window at every size (see Image viewer). A dialog rises `12px` out of `0.96` scale as it fades in over a softly blurred backdrop (`--dur-dialog-in`, `--ease-arrive`) and leaves faster than it came (`--dur-dialog-out`, `--ease-exit`); it is removed, and `afterClosed` settles, only once the exit has finished. At `<= 760px` a `sheet-compact` dialog (the default) is a bottom sheet: full width, `22px` top corners, safe-area padding, a grabber, sliding up its own height (`--dur-sheet-in`, `--ease-sheet`) and back down (`--dur-sheet-out`); it sits above the on-screen keyboard, and dragging the grabber down past 30% of its height, or flicking it, closes it while the backdrop clears with the finger. Content uses `.mr-dialog-header` (title and close button), `.mr-dialog-body` (the part that scrolls) and `.mr-dialog-footer` (actions at the end, primary last). Reduced motion keeps a `120ms` fade and drops the rise, the scale and the slide.
- **Image viewer:** (`mr-image-viewer`, `web/src/app/ui/image-viewer/`) an image opens over the whole window on `--color-viewer`, in the rail's inks, light and dark theme alike. A room opens it through `RoomImages` (`web/src/app/features/room/room-images.ts`), never a component on its own. The bar holds the name, who shared it, when, its pixels and its size, then zoom, Reply, Show in chat, Download and Close; the foot holds up to seven thumbnails and "2 of 3", and nothing for a single image. At `<= 760px` the actions stand in a row at the foot, each an icon over its word. From the conversation, left and right go through that message's images, and up and down through the messages with images before and after it; from Activity's Files, left and right go through every image of the room and there is no up or down. Both ends stop. An image opens whole, never enlarged; a click zooms at that very point to its real size (a long page to the width it reads at) and the next click shows it whole; the wheel with Ctrl, a pinch, `+`, `-`, `0` and the buttons go up to 400%. While zoomed, a drag, the wheel and the arrow keys move the picture instead of changing it. A finger swipes sideways to change image, pulls down to close, taps to clear the controls away and taps twice to zoom; each has a button too. The picture grows out of its thumbnail (`--dur-viewer-in`) and goes back into it (`--dur-viewer-out`), and only fades when that thumbnail is out of view or motion is reduced. Transparent images lie on a light checkerboard. One that cannot be drawn says so and keeps Download. An image that leaves the room gives way to its neighbour, and the last one closes the viewer.
- **Create a room:** (`web/src/app/features/create-room/`) the rail's Create a room, and the plus at the end of the phone's rooms bar, open the form in a `form` dialog (a bottom sheet on a phone) from any page, with the caret in the first field still to fill; Cancel and Create room sit at its end and share the sheet's width. The rooms page keeps the same form in its dashed row once there is a room. Before there is one, the same component asks one question at a time (`surface="steps"`): your name, the room's name, then the beta invite where the room service asks for one. The masthead shows the row of steps under the title (a numbered mark for the step in hand, a check on the ones answered, which are buttons back to them); nothing else of the flow is drawn on navy. The question stands in a surface panel under the masthead: the question as the field's label at `--text-heading`, the field with its primary button beside it (stacked on a phone), one line of help, and Back. Enter or the button checks the answer on screen and moves on; the last step's button is Create room. An answer is called wrong only after the person tried to move on from it, never for leaving the field. A name already known starts the flow at the room's name. On a fine pointer the caret waits in the question's field. Where the room service offers the BentoKit Account, the invite step ends with "Had access before? Sign in with BentoKit"; a refused code keeps that step, with what the service said under the field. Creating a person's first room opens the room's invite dialog once, by itself (`RoomsStore.requestOpen` with `kind: 'invite'`, held in memory, so a reload does not repeat it).
- **Settings:** (`web/src/app/features/settings/`) one `form` dialog (a bottom sheet on a phone) titled Settings, opened from the foot of the rail on every page: the sliders button on the self card, or a Settings row of its own before there is a self card. A phone has no rail, so the rooms page ends with a Settings button there. It holds Language and Appearance side by side and, on the hosted site, the Desktop app (which closes Settings and opens the desktop app's own dialog; hidden on coarse pointers) and the BentoKit Account when the room service offers it. None of these is on the rooms page: that page is for opening and starting rooms. Its groups are headed by plain `h3`s, not labelled regions (`aria-labelledby` on a `section`): Firefox crashed when a dialog holding one was closed after its accessibility tree had been read. After the first room exists, the hosted rooms page offers the desktop app once, as one tinted row under the list (`#desktop-app`) with a secondary button and a Dismiss that is remembered on this browser. Connect this phone with a code shows on the rooms page only on a coarse pointer or at `<= 760px`.
- **Invite dialog:** (`web/src/app/features/room/invite/`) a navy masthead in the rail's palette holds the title, a decorative room map (`mr-invite-mesh`) and the person/agent/phone tabs; the body stays on surface. The map draws the room's members (round people, rounded-square agents, you in light) and a dashed seat for the invitee whose shape and link follow the tab: a person passes an approval gate, an agent is tethered to you as its operator, and your phone docks onto your own avatar. The seat fills when the agent joins; copying the room link sends one burst along the link. The tabs use the shared `mr-tab-switch` cards variant on its `dark` surface, with icons, and show their compact labels on narrow screens. The masthead glow eases to the active tone; its on-navy colours are the `--color-invite-*` tokens. All panels share one grid cell, so switching tabs never changes the dialog's height, and growth inside a tab eases. The dialog rises in over a softly blurred backdrop (a sheet slides up on phones), and arriving panel content settles in order (`.mr-stagger`). Reduced motion removes the movement and the loops.
- **Rooms home:** (`web/src/app/features/rooms-home/`) a navy masthead in the rail's palette holds the page title and a decorative map of the person's rooms (`mr-home-mesh`): they are the round seat (their initial, or the devices icon when unnamed), each room a rounded square in its rail tone, linked to them; up to six are drawn, then `+N`. A room with unread messages sends a signal in along its link, a room that needs the person rings in amber, and the room under the pointer or focus in the list steps forward while the masthead glow eases to its tone. With no room yet the title is Start a room and the row of steps takes the subtitle's place (see Create a room). While the create form is on the page a dashed seat waits and takes the letters of the room name as they are typed, in the rail tone the room will keep (its id is drawn before it exists), and the masthead glow eases to that tone; it goes grey when the rooms cannot be reached. In the first-run flow the person's seat takes the initial of the name as it is typed, and while the beta invite is the question a shield gate stands on the seat's link, as on the invite dialog's map; a code the service turns down turns the gate amber and shakes it once. While the room is being made the dashed link goes solid and a signal runs out along it to the seat. A room's seat opens the room on a click and lights its row; the map itself holds still, and stays out of the tab order because the list carries the same links. Below it, rooms are rows (`mr-recent-rooms`) grouped as in the rail (Needs you, Rooms): the room's cap, title, status line, badges and a way-in arrow, lit in the room's tone where the pointer is (the cap leans toward the hand). Create a room is a dashed row that opens into its form. Room tones come from the shared `.mr-room-tone[data-tone]` rule. Below 600px of column the map sits above the title. Reduced motion removes the movement, the signals and the rings.
- **Room sign:** (`mr-room-glyph`, `web/src/app/ui/room-glyph/`) a room is one cap of the logo in the room's tone, wherever its name is beside it: the rail, the rooms page's rows, the quick switcher, the bell's groups and the room header. There are six tones: sky, teal, violet, amber, coral and cobalt, the last four being the logo's own caps (`--color-rail-cap-0` to `-5` on navy, `--color-room-cap-0` to `-5` on a surface). A room's tone comes from its id, so nothing is stored and the room starts the same color on every device; a person can choose another, which only they see and which is kept on that browser (`meshrooms:room-tones`, `RoomTones` in `web/src/app/state/prefs/`; choosing the room's own tone again forgets the choice, and nothing is written on boot). The six (`mr-room-tone-picker`, a radio group) are in Room settings, General, which the header's cap and name open. In the rail a cap rests at reduced strength and is lit for the open room, a room with unread messages or one that needs the person, and under the pointer or the keyboard. Where only the sign shows (the folded rail) it is the tile with the room's initials instead, in the same tone, because initials tell rooms apart better than color alone; folding the rail changes each cap into its tile over `--dur-layout`: the two are one path with the same commands (CSS `d`), so the brim squares off and comes down over the stem. A browser that cannot style a path swaps the two with a fade of the initials. Reduced motion makes the change at once. The map on the rooms page keeps its tiles.
- **Feedback:** status uses live regions; success notices auto-dismiss after `6s` while pausing on hover or focus, and errors persist until dismissed. A skip link appears when focused.

## Do's and Don'ts

- **Do** preserve explicit local-demo and example state labels.
- **Do** keep typography, action colors and message components consistent across rooms in light, dark and forced-colors modes.
- **Do** retain keyboard focus visibility, `>= 44x44` coarse touch targets, and reduced-motion behavior.
- **Do** give every touch gesture a visible control that does the same thing, and write phone rules with the one phone query.
- **Don't** introduce hard-coded colors, native `<select>` elements, `alert`/`confirm`/`prompt`, or sub-11px text.
- **Don't** add marketing claims, dashboard metrics or decorative feature cards.
- **Don't** put `.mr-focus-ring` (or any offset outline) on a text input, textarea or search field: fields focus with the accent border and `--field-halo`.

## Public entry page

`website/index.html` extends the selected room language into a reading and installation surface; its direction contract is `docs/public-site.md`. It uses self-hosted Manrope Variable, cool paper, the navy room rail, blue actions, and an explicitly illustrative local transcript. Human avatars remain round and agent avatars remain rounded squares. There are no shipping raster assets.

The page uses a 16px body base, 15px supporting prose, a 38–60px responsive hero (42px on phones), 29–40px section headings, 18px subheadings, and 11–14px metadata/actions. The installation command uses Cascadia Code/Consolas/monospace and wraps on phones. All functional and illustrative metadata has an 11px minimum.

The installation section extends navy with secondary text `#c4d1de`, link text `#a8c2ff`, command background `#253849`, and copy feedback `#d7e6ff`. These tints preserve contrast on the existing dark ground. White and `#f2f6f9` remain its primary text colors. Authored outline SVGs use a 1.7px stroke for navigation and action arrows.

Desktop uses a two-column introduction; at 860px it stacks in reading order. The primary action leads to the exact skill command, paired with a copy button and a live success/failure message. The Windows local-preview boundary stays visible beside the action. Reduced motion disables smooth scrolling and transitions; keyboard focus exposes the skip link and control outlines.
