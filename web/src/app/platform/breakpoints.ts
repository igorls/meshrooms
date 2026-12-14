export const PANE_BESIDE = '(min-width: 1151px)';
/** Below the width where a side pane fits beside the conversation, the room header's panel switcher shows icons only. */
export const PANE_OVER = '(max-width: 1150px)';
/** A narrow window alone, whatever its height: what a dialog goes by to become a bottom sheet. */
export const NARROW_VIEWPORT = '(max-width: 760px)';
export const WIDE_VIEWPORT = '(min-width: 761px)';
/** The document editor also keeps large targets on wide touch screens. */
export const NARROW_OR_COARSE = '(max-width: 760px), (pointer: coarse)';
export const SHORT_VIEWPORT = '(max-height: 500px)';
/** A CSS query only (the agent strip's one-row form): a short and narrow window, which the phone layout already covers. */
export const SHORT_LANDSCAPE = '(max-height: 600px) and (max-width: 760px)';
export const SMALL = '(max-width: 360px)';
/** Once the 640px sheet fits with room on either side, give its exposed sides a border. */
export const SHEET_WITH_SIDE_BORDERS = '(min-width: 641px)';

export const COARSE_POINTER = '(pointer: coarse)';
/**
 * The phone layout: a narrow window, or a touch screen too short for the desktop layout (a phone held sideways, which
 * is wider than 760px but leaves no height for the rail's header rows). Every phone rule in the CSS uses this query,
 * written out there as '(max-width: 760px), (max-height: 500px) and (pointer: coarse)' (tools/breakpoint-check reads
 * that form from here); the value is put together from its parts so the first-load bundle carries each once.
 */
export const COMPACT_VIEWPORT = `${NARROW_VIEWPORT}, (max-height: 500px) and ${COARSE_POINTER}`;
export const HOVER_NONE = '(hover: none)';
export const MOTION_OK = '(prefers-reduced-motion: no-preference)';
export const ROOM_PANEL_ICONS = 'room-header (max-width: 1180px)';
export const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';
export const DARK_SCHEME = '(prefers-color-scheme: dark)';

export const PANE_NARROW_PX = 600;
export const MESH_STAGE_NARROW_PX = 520;
/** Editor actions switch to icons according to the space available in their own toolbar. */
export const DOCUMENT_ACTIONS_COMPACT = 'mr-doc-writer (max-width: 28rem)';
export const ARTIFACT_ACTIONS_COMPACT = 'mr-art (max-width: 34rem)';
/** A task board at least this wide lays its four stages out side by side (about 200px a column after the gaps). */
export const WIDE_BOARD_PX = 860;
