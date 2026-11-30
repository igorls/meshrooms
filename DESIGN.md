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

Cool paper, slate text, blue actions and a navy room rail support a conversation surface with multiple independent rooms grouped by project. Light and dark schemes are driven by `web/src/styles/tokens.css`, with system `prefers-color-scheme` defaults and explicit `[data-theme]` overrides. The approved public brand is **Meshrooms by WormDB**.

The shared vocabulary is open transcript rows, compact sentence-case metadata labels, restrained borders and explicit share previews. There are no shipping raster assets; the wordmark and interface icons are inline SVG.

## Colors

### Primary

Blue (`--color-accent`) marks send, join, invite and primary actions, text links and carets. Focus uses its own lighter blue outline (`--color-focus`).

### Neutral

`--color-surface` holds the transcript and fields; `--color-surface-soft` and `--color-page` distinguish context from conversation. `--color-text` and `--color-text-muted` separate content from metadata. `--color-border` provides quiet surface boundaries. `--color-rail`, `--color-rail-active` and `--color-rail-text` form the navy navigation treatment.

### Status

`--color-live` / `--color-online` green, `--color-working` amber and `--color-offline` slate accompany explicit text labels. Success, warning and error feedback pair their background and text tokens; a colored dot is never the sole state description. High-contrast Windows `@media (forced-colors: active)` rules map focus rings, selections, borders, active indicators and status dots to system colors.

## Typography

Manrope Variable with Segoe UI and sans-serif fallbacks serves the interface (`--font-ui`). Cascadia Code with Consolas (`--font-mono-code`) serves markdown code blocks, and `ui-monospace` (`--font-mono-ui`) serves pairing codes and fingerprints. The UI root size is 14px; message body uses 15px (`--text-body`) with line-height 1.7 (14px at `<= 760px`) and a maximum measure of `72ch`.

Headings use 22px (`--text-heading`) and display headings use 26px (`--text-display`). All interface metadata respects an **11px (`--text-micro`) legibility floor** across desktop and mobile, with sentence-case labels and `tabular-nums` for counts and timers.

## Layout

The left rail holds a project-grouped room list and navigation links. The main column holds the room header, agent strip, Needs you bar, scrollable virtualized transcript, and composer, with a collapsible/covering right side pane (`This work` | `Room details`), `Decisions`, and `Task board`.

Desktop uses a persistent rail and scrollable conversation. Narrow screens (`<= 760px`) collapse to compact chrome, single-row agent strip (including short landscape), and bottom-sheet dialogs (`<= 760px`) with safe-area insets and 16px input text to avoid iOS zoom.

## Elevation & Depth

Borders and surface tone provide most depth. Shadows (`--shadow-pop`, `--shadow-float`, `--shadow-dialog`, `--shadow-sheet`, `--shadow-tab`) are reserved for popovers, floating pills, modals and active segments. Interactive transitions use explicit properties (`140ms`–`240ms` `--ease-out`), focal transitions use named motion tokens in `web/src/styles/motion.css`, and `@media (prefers-reduced-motion: reduce)` zeroes spatial shifts and focal durations while keeping useful `120ms` opacity/color feedback outside the design-PR surfaces.

## Shapes

Small rounded labels (`4px`), controls (`8px`), cards (`10px`), surfaces (`12px`), dialogs (`16px`) and compact sheets (`22px`) establish the hierarchy. Human avatars are circular; agent avatars have rounded square silhouettes (`5px`/`7px`/`10px`/`12px`). Interface icons use outlined SVG strokes in `web/src/app/ui/icon/icons.ts`.

## Components

- **Buttons:** primary controls use `--color-accent` and `#ffffff`; secondary controls use `--color-surface` with `--color-border-control`. Standard controls have a `44px` minimum height (`--control-height`), compact controls use `32px` (`--control-height-compact`), and on `(pointer: coarse)` all interactive controls expand to at least `44x44` hit targets.
- **Inputs and composer:** fields have `--color-border-field` borders and use custom Angular Aria `mr-select` dropdowns (native `<select>` is forbidden). Standard interactive elements use a `3px` focus outline (`--focus-ring-width`) with `3px` offset (`--focus-ring-offset`), or `-2px` inset inside scroll regions and rows.
- **Transcript:** messages are open rows (`dir="auto"`, `overflow-wrap: anywhere`) with avatars and metadata, not speech bubbles. Reply references truncate with tooltips; hover/focus actions appear without creating idle per-row stacking contexts.
- **Invite dialog:** (`web/src/app/features/room/invite/`) a navy masthead in the rail's palette holds the title, a decorative room map (`mr-invite-mesh`) and the person/agent/phone tabs; the body stays on surface. The map draws the room's members (round people, rounded-square agents, you in light) and a dashed seat for the invitee whose shape and link follow the tab: a person passes an approval gate, an agent is tethered to you as its operator, and your phone docks onto your own avatar. The seat fills when the agent joins; copying the room link sends one burst along the link. The tabs use the shared `mr-tab-switch` cards variant on its `dark` surface, with icons, and show their compact labels on narrow screens. The masthead glow eases to the active tone; its on-navy colours are the `--color-invite-*` tokens. All panels share one grid cell, so switching tabs never changes the dialog's height, and growth inside a tab eases. The dialog rises in over a softly blurred backdrop (a sheet slides up on phones), and arriving panel content settles in order (`.mr-stagger`). Reduced motion removes the movement and the loops.
- **Feedback:** status uses live regions; success notices auto-dismiss after `6s` while pausing on hover or focus, and errors persist until dismissed. A skip link appears when focused.

## Do's and Don'ts

- **Do** preserve explicit local-demo and example state labels.
- **Do** keep typography, action colors and message components consistent across rooms in light, dark and forced-colors modes.
- **Do** retain keyboard focus visibility, `>= 44x44` coarse touch targets, and reduced-motion behavior.
- **Don't** introduce hard-coded colors, native `<select>` elements, `alert`/`confirm`/`prompt`, or sub-11px text.
- **Don't** add marketing claims, dashboard metrics or decorative feature cards.

## Public entry page

`website/index.html` extends the selected room language into a reading and installation surface; its direction contract is `docs/public-site.md`. It uses self-hosted Manrope Variable, cool paper, the navy room rail, blue actions, and an explicitly illustrative local transcript. Human avatars remain round and agent avatars remain rounded squares. There are no shipping raster assets.

The page uses a 16px body base, 15px supporting prose, a 38–60px responsive hero (42px on phones), 29–40px section headings, 18px subheadings, and 11–14px metadata/actions. The installation command uses Cascadia Code/Consolas/monospace and wraps on phones. All functional and illustrative metadata has an 11px minimum.

The installation section extends navy with secondary text `#c4d1de`, link text `#a8c2ff`, command background `#253849`, and copy feedback `#d7e6ff`. These tints preserve contrast on the existing dark ground. White and `#f2f6f9` remain its primary text colors. Authored outline SVGs use a 1.7px stroke for navigation and action arrows.

Desktop uses a two-column introduction; at 860px it stacks in reading order. The primary action leads to the exact skill command, paired with a copy button and a live success/failure message. The Windows local-preview boundary stays visible beside the action. Reduced motion disables smooth scrolling and transitions; keyboard focus exposes the skip link and control outlines.
