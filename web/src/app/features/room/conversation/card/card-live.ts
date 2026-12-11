/**
 * The cards running in this page, in the order they were shown (#407, #436).
 *
 * A card can move the page's history without a click in some browsers, and the page cannot tell which frame did it.
 * When the page is moved, one card is taken down: the one that has focus, else the one shown last. One listener serves
 * every card, so a single move never takes down them all, and one card cannot strip the reader's choices for the rest.
 *
 * When a misbehaving card is taken down after pushing entries onto the joint session history (e.g. via `location.hash`
 * in Chromium/WebKit, where removing the iframe does not prune its entries), `stop(true)` rewinds the history back to
 * the baseline captured when cards started running on this URL, without tripping `popstate` on sibling cards.
 */
import { scheduleTimeout } from '../../../../platform/timers';

export interface LiveCard {
  readonly frame: HTMLIFrameElement;
  /** Called when this card is the one taken down for a move of the page. */
  readonly moved: () => void;
}

interface Tracked {
  readonly cards: LiveCard[];
  readonly listener: () => void;
  baselineHref: string;
  baselineLength: number;
  rewinding: boolean;
  cancelRewindTimer: (() => void) | null;
}

const REWIND_SUPPRESS_MS = 250;
const tracked = new WeakMap<Window, Tracked>();

/** Starts watching the page's history for this card. Returns `stop(rewind?)` to unregister it. */
export function trackLiveCard(win: Window, card: LiveCard): (rewind?: boolean) => void {
  let entry = tracked.get(win);
  if (!entry) {
    const cards: LiveCard[] = [];
    const created: Tracked = {
      cards,
      baselineHref: win.location.href,
      baselineLength: win.history.length,
      rewinding: false,
      cancelRewindTimer: null,
      listener: () => {
        if (created.rewinding && win.location.href === created.baselineHref) {
          created.rewinding = false;
          created.cancelRewindTimer?.();
          created.cancelRewindTimer = null;
          return;
        }
        const focused = win.document.activeElement;
        const one = cards.find(live => live.frame === focused) ?? cards.at(-1);
        one?.moved();
      },
    };
    entry = created;
    tracked.set(win, entry);
    win.addEventListener('popstate', entry.listener);
  } else if (win.location.href !== entry.baselineHref) {
    entry.baselineHref = win.location.href;
    entry.baselineLength = win.history.length;
  }
  const active = entry;
  const { cards, listener } = active;
  cards.push(card);
  let stopped = false;
  return (rewind = false) => {
    if (stopped) return;
    stopped = true;
    const at = cards.indexOf(card);
    if (at >= 0) cards.splice(at, 1);
    if (rewind) {
      // Detach the iframe before reading history.length: Firefox prunes an iframe's entries on removal, so delta is 0
      // there, whereas Chromium and WebKit keep them until rewound.
      if (card.frame.isConnected) card.frame.remove();
      const delta = win.history.length - active.baselineLength;
      if (delta > 0 && win.location.href === active.baselineHref) {
        if (cards.length > 0) {
          active.rewinding = true;
          active.cancelRewindTimer?.();
          active.cancelRewindTimer = scheduleTimeout(() => {
            active.rewinding = false;
            active.cancelRewindTimer = null;
          }, REWIND_SUPPRESS_MS);
        }
        try {
          win.history.go(-delta);
        } catch {
          active.rewinding = false;
        }
      }
    }
    if (cards.length === 0 && tracked.get(win)?.cards === cards) {
      active.cancelRewindTimer?.();
      active.cancelRewindTimer = null;
      win.removeEventListener('popstate', listener);
      tracked.delete(win);
    }
  };
}
