/**
 * The cards running in this page, in the order they were shown (#407).
 *
 * A card can move the page's history without a click in some browsers, and the page cannot tell which frame did it.
 * When the page is moved, one card is taken down: the one that has focus, else the one shown last. One listener serves
 * every card, so a single move never takes down them all, and one card cannot strip the reader's choices for the rest.
 */
export interface LiveCard {
  readonly frame: HTMLIFrameElement;
  /** Called when this card is the one taken down for a move of the page. */
  readonly moved: () => void;
}

interface Tracked {
  readonly cards: LiveCard[];
  readonly listener: () => void;
}

const tracked = new WeakMap<Window, Tracked>();

/** Starts watching the page's history for this card. Returns the call that stops it. */
export function trackLiveCard(win: Window, card: LiveCard): () => void {
  let entry = tracked.get(win);
  if (!entry) {
    const cards: LiveCard[] = [];
    entry = {
      cards,
      listener: () => {
        const focused = win.document.activeElement;
        const one = cards.find(live => live.frame === focused) ?? cards.at(-1);
        one?.moved();
      },
    };
    tracked.set(win, entry);
    win.addEventListener('popstate', entry.listener);
  }
  const { cards, listener } = entry;
  cards.push(card);
  return () => {
    const at = cards.indexOf(card);
    if (at >= 0) cards.splice(at, 1);
    if (cards.length === 0 && tracked.get(win)?.cards === cards) {
      win.removeEventListener('popstate', listener);
      tracked.delete(win);
    }
  };
}
