import { ADD_TRIES_KEY, PAIRED_FLAG, SYNC_KEY } from '@domain/browser/desktop-join';
import {
  ANNOUNCED_KEY,
  BOARD_DONE_KEY,
  INVITE_HARNESS_KEY,
  LOCALE_KEY,
  RAIL_KEY,
  SIDE_PANEL_KEY,
  THEME_KEY,
  TIMELINE_ZOOM_KEY,
} from '@domain/browser/prefs';
import { ROOM_TONES_KEY } from '@domain/browser/room-tone';

const P = 'meshrooms' + ':';

export const CONTROL_DB_NAME = 'meshrooms-control-v1';
export const CANVAS_LOCAL_DB_NAME = 'meshrooms-canvas-local-v1';

export const STORAGE_KEYS = {
  locale: LOCALE_KEY,
  theme: THEME_KEY,
  rail: RAIL_KEY,
  boardWidth: `${P}board-width`,
  boardDone: BOARD_DONE_KEY,
  inviteHarness: INVITE_HARNESS_KEY,
  paired: PAIRED_FLAG,
  desktopSync: SYNC_KEY,
  desktopAddTries: ADD_TRIES_KEY,
  sidePanel: SIDE_PANEL_KEY,
  timelineZoom: TIMELINE_ZOOM_KEY,
  announced: ANNOUNCED_KEY,
  roomTones: ROOM_TONES_KEY,
  localSession: `${P}local-session`,
  accountPending: `${P}account-pending`,
  roomLink: `${P}room-link`,
  pwaInstallDismissed: `${P}pwa-install-dismissed`,
} as const;

export const STORAGE_PREFIXES = {
  pref: `${P}pref:`,
  unread: `${P}unread:`,
  attentionSeen: `${P}attention-seen:`,
  draft: `${P}draft:`,
  reactionsSeen: `${P}reactions-seen:`,
  operatorAudit: `${P}operator-audit:`,
} as const;
