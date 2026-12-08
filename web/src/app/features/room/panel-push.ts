/**
 * When a side panel opens beside the conversation or closes, the conversation's edge travels with it instead of jumping
 * to its new width, the way the rail moves the room when it folds (styles/panel-motion.css carries the panel itself).
 *
 * The conversation's width is read before the room changes and again once it has rendered, before it is painted; the
 * change is then played back from where the edge was. Opening, the panel starts pushed out past the room's edge by
 * what the conversation lost and slides in; closing, the conversation keeps the width the panel took as a margin and
 * lets it go while the panel slides out over that space.
 *
 * The first time a panel opens its code is still loading: an empty place holds the panel's width and the panel takes
 * it over a moment later (the push carries on from the place to the panel where it was), or nothing shows until the
 * panel's words have loaded (the push starts then, from where the conversation's edge was).
 */

/** The panel (or the empty place a panel holds while its code loads) that stands beside the conversation. */
const OPEN_PANEL =
  ':scope > :is(mr-side-pane, mr-task-board, mr-decision-list, mr-documents-panel, mr-canvas-panel, .mr-room-workspace__panel-slot):not([hidden], :has(> aside[hidden]))';

/** How long a panel that is opening is waited for. */
const SETTLE_MS = 1500;

export interface PanelPush {
  /**
   * A panel is about to open or close beside the conversation: reads where the conversation's edge is now. Call the
   * function it returns once the room has rendered the change, before it is painted.
   */
  measure(): () => void;
  dispose(): void;
}

interface PushTiming {
  readonly duration: number;
  readonly easing: string;
}

interface Push {
  readonly animation: Animation;
  readonly target: HTMLElement;
  readonly delta: number;
  /** How far into the push it started. */
  readonly elapsed: number;
}

/** The layout motion tokens, read where they are set, so reduced motion holds. */
function pushTiming(el: Element): PushTiming {
  const style = getComputedStyle(el);
  const raw = style.getPropertyValue('--dur-layout').trim();
  // The token may come back as "340ms" or, minified, ".34s".
  const amount = Number.parseFloat(raw) || 0;
  const duration = raw.endsWith('ms') ? amount : raw.endsWith('s') ? amount * 1000 : amount;
  const easing = style.getPropertyValue('--ease-out').trim() || 'ease-out';
  return { duration, easing };
}

export function panelPush(workspace: HTMLElement): PanelPush {
  const view = workspace.ownerDocument.defaultView;
  let push: Push | undefined;
  let watcher: MutationObserver | undefined;

  const conversation = (): HTMLElement | null =>
    workspace.querySelector<HTMLElement>(':scope > .mr-room-workspace__conversation');

  const openPanel = (): HTMLElement | undefined => {
    const panels = workspace.querySelectorAll<HTMLElement>(OPEN_PANEL);
    return panels[panels.length - 1];
  };

  const unwatch = (): void => {
    watcher?.disconnect();
    watcher = undefined;
  };

  const stop = (): void => {
    unwatch();
    push?.animation.cancel();
    push = undefined;
  };

  /** Pushes `target` from `delta` px back to its place, `elapsed` ms in (a push carried over to the panel). */
  const start = (target: HTMLElement, delta: number, elapsed: number): void => {
    const timing = pushTiming(workspace);
    if (timing.duration <= 0 || typeof target.animate !== 'function') return;
    // Carried over, it starts part way through (a negative delay holds from the first frame; a current time set on an
    // animation that has not started yet can be drawn a frame late).
    const animation = target.animate([{ marginInlineEnd: `${String(delta)}px` }, { marginInlineEnd: '0px' }], {
      duration: timing.duration,
      easing: timing.easing,
      delay: -elapsed,
    });
    push = { animation, target, delta, elapsed };
    animation.addEventListener('finish', () => {
      if (push?.animation === animation) unwatch();
    });
  };

  /**
   * Opening: the panel starts out past the room's edge by all the conversation gave up, so the conversation keeps its
   * width for this frame, and slides in. Closing: the conversation holds the panel's width as a margin and gives it up
   * as the panel slides away.
   */
  const play = (delta: number): void => {
    const target = delta < 0 ? openPanel() : conversation();
    if (target) start(target, delta, 0);
  };

  /** Follows an opening panel until it is in: one that shows late, or one that takes over the place held for it. */
  const watch = (before: number): void => {
    if (!view || typeof view.MutationObserver !== 'function') return;
    const conv = conversation();
    const until = view.performance.now() + SETTLE_MS;
    watcher = new view.MutationObserver(records => {
      // The conversation changes all the time; only the panels beside it matter here.
      if (records.every(r => conv?.contains(r.target))) return;
      if (view.performance.now() > until) {
        unwatch();
        return;
      }
      if (!push) {
        const width = conv?.getBoundingClientRect().width ?? 0;
        const delta = width - before;
        if (delta <= -1 && width > 0) play(delta);
        return;
      }
      const next = openPanel();
      if (push.target === conv || !next || next === push.target) return;
      const { animation, delta } = push;
      const elapsed = push.elapsed + Number(animation.currentTime ?? 0);
      animation.cancel();
      push = undefined;
      start(next, delta, elapsed);
    });
    // Panels come and go as the room's children, or by the hidden attribute on them or on the aside they draw.
    watcher.observe(workspace, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  };

  return {
    measure: () => {
      // A push still under way is dropped where it is: the next one starts from the width on screen.
      const before = conversation()?.getBoundingClientRect().width ?? 0;
      stop();
      return () => {
        // A conversation that is not drawn (a maximized canvas covers it) has no edge to move.
        if (before <= 0) return;
        const width = conversation()?.getBoundingClientRect().width ?? 0;
        const delta = width - before;
        if (Math.abs(delta) >= 1 && width > 0) play(delta);
        // A closing panel is done here; an opening one may still be on its way in.
        if (delta < 1) watch(before);
      };
    },
    dispose: stop,
  };
}
