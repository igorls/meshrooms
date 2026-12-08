import type { ReactionEmoji } from '@domain/browser/reactions';
import { REDUCED_MOTION } from '../../platform/breakpoints';
import { mediaMatches } from '../../platform/media-query';

/** Rides in this chunk so a transcript with nothing to land never loads it. */
export { Sight } from '../../platform/sight';

/**
 * The motion of a reaction landing on a message that is on screen. The emoji swells out of its chip to a size where
 * its gesture can be read, beside the name of whoever reacted; then it drops back into the chip, which gives under
 * it while the count rolls over. It performs on the reactions row, so only what it throws crosses the message. Loaded on demand, so a transcript that only renders history never pays for it.
 */
export interface ReactionLandingScene {
  readonly host: HTMLElement;
  readonly emojiEl: HTMLElement;
  readonly countEl: HTMLElement;
  readonly emoji: ReactionEmoji;
  /** The chip itself is new; otherwise the reaction joins a chip that was already there. */
  readonly arrived: boolean;
  /** The count the chip showed before this reaction, when it had one. */
  readonly previousCount: number | null;
  /** Who reacted, as shown beside the emoji; empty when it was the viewer. */
  readonly by: string;
  readonly byAgent: boolean;
}

const GHOST_PX = 40;
const POP_MS = 240;
const DROP_MS = 180;
const FLOAT_PX = 5;
const TAG_LINGER_MS = 520;
const EASE_ARRIVE = 'cubic-bezier(0.16, 1, 0.3, 1)';
const EASE_FALL = 'cubic-bezier(0.6, 0, 0.9, 0.35)';
const CONFETTI = ['--color-focus', '--color-agent', '--color-working', '--color-phone', '--color-live'];

const running = new WeakMap<HTMLElement, Stage>();

/** Progress of a damped spring released at 0 and settling on 1; it overshoots for zeta below 1. */
function spring(samples: number, zeta: number): number[] {
  const omega = 4.6 / zeta;
  const damped = omega * Math.sqrt(1 - zeta * zeta);
  const out: number[] = [];
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    out.push(1 - Math.exp(-zeta * omega * t) * (Math.cos(damped * t) + ((zeta * omega) / damped) * Math.sin(damped * t)));
  }
  out[samples] = 1;
  return out;
}

/** Where a thrown piece is after `t` seconds, with air drag and gravity. */
function thrown(vx: number, vy: number, gravity: number, drag: number, t: number): [number, number] {
  const e = 1 - Math.exp(-drag * t);
  return [(vx / drag) * e, (vy / drag) * e + gravity * (t / drag - e / (drag * drag))];
}

const rand = (min: number, max: number) => min + Math.random() * (max - min);
const px = (n: number) => `${n.toFixed(2)}px`;

class Stage {
  readonly layer: HTMLElement;
  /** The name tag, while this landing shows one. */
  label: HTMLElement | undefined;
  private readonly animations: Animation[] = [];
  private done = false;

  constructor(private readonly host: HTMLElement) {
    this.layer = this.el('div', 'position:absolute;inset:0;pointer-events:none;z-index:var(--z-raised)');
    this.layer.setAttribute('aria-hidden', 'true');
    host.append(this.layer);
    // A chip that is animating paints as one unit; raised, what it throws passes over the chips after it.
    host.style.zIndex = 'var(--z-raised)';
  }

  el(tag: string, css: string, parent?: HTMLElement): HTMLElement {
    const node = this.host.ownerDocument.createElement(tag);
    node.style.cssText = css;
    parent?.append(node);
    return node;
  }

  play(target: HTMLElement, frames: Keyframe[], timing: KeyframeAnimationOptions): Animation {
    const animation = target.animate(frames, timing);
    this.animations.push(animation);
    return animation;
  }

  /** Fades the name tag out early, when a neighbouring chip needs the space it stands in. */
  quietTag(): void {
    if (!this.label) return;
    this.play(this.label, [{ opacity: getComputedStyle(this.label).opacity }, { opacity: 0 }], { duration: 140, fill: 'forwards' });
    this.label = undefined;
  }

  /** Removes everything the landing added, and puts the chip back to rest. */
  dispose(): void {
    if (this.done) return;
    this.done = true;
    for (const animation of this.animations) animation.cancel();
    this.layer.remove();
    this.host.style.zIndex = '';
    if (running.get(this.host) === this) running.delete(this.host);
  }

  /** Disposes once the last animation ends. */
  whenDone(): void {
    void Promise.allSettled(this.animations.map(a => a.finished)).then(() => {
      this.dispose();
    });
  }
}

/** The landing under way on the chip next to `host`, if it is a chip and has one. */
function neighbour(host: HTMLElement, side: 'previousElementSibling' | 'nextElementSibling'): Stage | undefined {
  const chip = host[side];
  return chip instanceof HTMLElement ? running.get(chip) : undefined;
}

export function playReactionLanding(scene: ReactionLandingScene): void {
  const { host } = scene;
  running.get(host)?.dispose();
  const doc = host.ownerDocument;
  if (typeof host.animate !== 'function' || doc.hidden) return;

  const reduced = mediaMatches(doc.defaultView, REDUCED_MOTION);
  const box = host.getBoundingClientRect();
  const slot = scene.emojiEl.getBoundingClientRect();
  const geometry: Geometry = {
    cx: slot.left + slot.width / 2 - box.left - host.clientLeft,
    cy: slot.top + slot.height / 2 - box.top - host.clientTop,
    scale: (parseFloat(getComputedStyle(scene.emojiEl).fontSize) || 12) / GHOST_PX,
    rtl: getComputedStyle(host).direction === 'rtl',
    box,
  };
  const stage = new Stage(host);

  if (reduced) {
    if (scene.arrived) stage.play(host, [{ opacity: 0 }, { opacity: 1 }], { duration: 140 });
    else stage.play(scene.countEl, [{ opacity: 0 }, { opacity: 1 }], { duration: 140 });
    tag(stage, scene, geometry, 0, 0, 1400);
  } else {
    settle(stage, scene, geometry, flight(stage, scene, geometry));
  }
  running.set(host, stage);
  stage.whenDone();
}

interface Geometry {
  /** The chip's emoji slot, from the chip's padding edge. */
  readonly cx: number;
  readonly cy: number;
  /** The slot's size as a share of the large emoji. */
  readonly scale: number;
  readonly rtl: boolean;
  readonly box: DOMRect;
}

/** The centre of the large emoji while it performs: over its own slot, lifted a little off the chip. */
function hoverY(g: Geometry): number {
  return g.cy - FLOAT_PX;
}

function ghost(stage: Stage, scene: ReactionLandingScene, parent: HTMLElement, x: number, y: number) {
  const mover = stage.el(
    'span',
    `position:absolute;left:${px(x)};top:${px(y)};inline-size:1em;block-size:1em;margin:-0.5em 0 0 -0.5em;` +
      `font-size:${px(GHOST_PX)};line-height:1;will-change:transform`,
    parent
  );
  const actor = stage.el('span', 'display:grid;place-items:center;inline-size:1em;block-size:1em', mover);
  actor.textContent = scene.emoji;
  return { mover, actor };
}

/** Swells the emoji out of its slot, lets it perform, and drops it back in. Returns when it lands. */
function flight(stage: Stage, scene: ReactionLandingScene, g: Geometry): number {
  const acts: Record<ReactionEmoji, Act> = { '👍': thumb, '❤️': heart, '😂': laugh, '👀': eyes, '🎉': party };
  const act = acts[scene.emoji];
  const dropAt = POP_MS + act.ms;
  const impact = dropAt + DROP_MS;
  const { mover, actor } = ghost(stage, scene, stage.layer, g.cx, g.cy);

  const pop = spring(12, 0.46);
  const frames: Keyframe[] = pop.map((p, i) => ({
    offset: (i / 12) * (POP_MS / impact),
    transform: `translateY(${px(-FLOAT_PX * p)}) scale(${(g.scale + (1 - g.scale) * p).toFixed(3)})`,
  }));
  frames.push(
    { offset: dropAt / impact, transform: `translateY(${px(-FLOAT_PX)}) scale(1)`, easing: EASE_FALL },
    { offset: 1, transform: `translateY(0px) scale(${g.scale.toFixed(3)})` }
  );
  stage.play(mover, frames, { duration: impact, fill: 'forwards' }).finished.then(
    () => {
      mover.remove();
    },
    () => undefined
  );

  stage.play(actor, act.frames(POP_MS, act.ms), { duration: POP_MS + act.ms });
  act.burst?.(stage, scene, g.cx, hoverY(g), POP_MS);
  tag(stage, scene, g, 140, dropAt, impact + TAG_LINGER_MS);
  return impact;
}

interface Act {
  /** How long the emoji performs before it drops. */
  readonly ms: number;
  /** The performance, as keyframes over the pop and the act together. */
  frames(pop: number, act: number): Keyframe[];
  /** What the emoji throws off, around its centre `(x, y)`, with times after `start`. */
  burst?(stage: Stage, scene: ReactionLandingScene, x: number, y: number, start: number): void;
}

/** Keyframe offsets for times in an act that follows the pop. */
function clock(pop: number, act: number) {
  return (ms: number) => Math.min(1, (pop + ms) / (pop + act));
}

/** Arrives tilted down, then swings up past upright and settles; marks fly off the top as it lands the gesture. */
const thumb: Act = {
  ms: 520,
  frames(pop, act) {
    const at = clock(pop, act);
    const swing = spring(14, 0.38);
    const down = 'translateY(5px) rotate(38deg)';
    return [
      { offset: 0, transform: down },
      { offset: at(60), transform: down },
      ...swing.map((p, i) => ({
        offset: at(60 + (i / 14) * 400),
        transform: `translateY(${px(5 - 9 * p)}) rotate(${(38 - 38 * p).toFixed(1)}deg) scale(${(1 + 0.22 * Math.max(0, 4 * p * (1 - p))).toFixed(3)})`,
      })),
      { offset: 1, transform: 'translateY(0px) rotate(0deg) scale(1)' },
    ];
  },
  burst(stage, _scene, x, y, start) {
    for (let i = 0; i < 6; i++) {
      const angle = -160 + i * 28 + rand(-5, 5);
      const mark = stage.el(
        'i',
        `position:absolute;left:${px(x)};top:${px(y - 2)};inline-size:2.5px;block-size:9px;margin:-4.5px 0 0 -1.25px;` +
          `border-radius:2px;opacity:0;background:var(${i % 2 ? '--color-working' : '--color-focus'})`,
        stage.layer
      );
      const turn = `rotate(${(angle + 90).toFixed(1)}deg)`;
      stage.play(
        mark,
        [
          { opacity: 1, transform: `${turn} translateY(-17px) scaleY(0.2)` },
          { opacity: 1, transform: `${turn} translateY(-27px) scaleY(1)`, offset: 0.45 },
          { opacity: 1, transform: `${turn} translateY(-35px) scaleY(0)` },
        ],
        { delay: start + 150, duration: 380, easing: EASE_ARRIVE }
      );
    }
  },
};

/** Beats twice; each beat lets go of small hearts that drift up and thin out. */
const heart: Act = {
  ms: 560,
  frames(pop, act) {
    const at = clock(pop, act);
    const ease = 'cubic-bezier(0.3, 0, 0.3, 1)';
    return [
      { offset: 0, transform: 'scale(1)', easing: ease },
      { offset: at(40), transform: 'scale(1)', easing: ease },
      { offset: at(120), transform: 'scale(1.34)', easing: ease },
      { offset: at(230), transform: 'scale(0.95)', easing: ease },
      { offset: at(290), transform: 'scale(1)', easing: ease },
      { offset: at(370), transform: 'scale(1.26)', easing: ease },
      { offset: at(480), transform: 'scale(0.97)', easing: ease },
      { offset: 1, transform: 'scale(1)' },
    ];
  },
  burst(stage, scene, x, y, start) {
    [80, 80, 330, 330, 360].forEach((beat, i) => {
      const side = i % 2 ? 1 : -1;
      const rise = rand(44, 72);
      const drift = side * rand(8, 22);
      const sway = rand(3, 7);
      const phase = rand(0, Math.PI);
      const mini = stage.el(
        'span',
        `position:absolute;left:${px(x)};top:${px(y - 8)};font-size:${rand(10, 15).toFixed(1)}px;line-height:1;` +
          'inline-size:1em;block-size:1em;margin:-0.5em 0 0 -0.5em;opacity:0',
        stage.layer
      );
      mini.textContent = scene.emoji;
      const frames: Keyframe[] = [];
      for (let k = 0; k <= 12; k++) {
        const p = k / 12;
        const up = 1 - (1 - p) * (1 - p);
        frames.push({
          opacity: p < 0.55 ? 1 : 1 - (p - 0.55) / 0.45,
          transform:
            `translate(${px(drift * up + sway * Math.sin(p * Math.PI * 2 + phase))}, ${px(-rise * up)}) ` +
            `scale(${(Math.min(1, p * 5) * (1 - 0.35 * p)).toFixed(3)})`,
        });
      }
      stage.play(mini, frames, { delay: start + beat + i * 18, duration: rand(820, 1040) });
    });
  },
};

/** Shakes with a laugh that dies down, and throws tears to both sides. */
const laugh: Act = {
  ms: 600,
  frames(pop, act) {
    const at = clock(pop, act);
    const hops: [number, number][] = [[-9, -14], [0, 12], [-7, -10], [0, 8], [-4, -5], [0, 3]];
    return [
      { offset: 0, transform: 'translateY(0px) rotate(0deg)' },
      { offset: at(40), transform: 'translateY(0px) rotate(0deg)' },
      ...hops.map(([y, turn], i) => ({
        offset: at(40 + (i + 1) * 86),
        transform: `translateY(${px(y)}) rotate(${turn.toFixed(0)}deg)`,
        easing: 'cubic-bezier(0.3, 0, 0.4, 1)',
      })),
      { offset: 1, transform: 'translateY(0px) rotate(0deg)' },
    ];
  },
  burst(stage, _scene, x, y, start) {
    for (let i = 0; i < 6; i++) {
      const side = i % 2 ? 1 : -1;
      const vx = side * rand(110, 210);
      const vy = rand(-230, -120);
      const tear = stage.el(
        'i',
        `position:absolute;left:${px(x + side * 11)};top:${px(y - 3)};inline-size:5px;block-size:7px;margin:-3.5px 0 0 -2.5px;` +
          'border-radius:50% 50% 50% 50% / 62% 62% 38% 38%;opacity:0;background:var(--color-focus)',
        stage.layer
      );
      const seconds = 0.56;
      const frames: Keyframe[] = [];
      for (let k = 0; k <= 10; k++) {
        const t = (k / 10) * seconds;
        const [dx, dy] = thrown(vx, vy, 980, 1.3, t);
        frames.push({
          opacity: k < 7 ? 0.9 : 0.9 * (1 - (k - 6) / 4),
          transform: `translate(${px(dx)}, ${px(dy)}) rotate(${(side * -24).toFixed(0)}deg) scale(${(1 - 0.04 * k).toFixed(2)})`,
        });
      }
      stage.play(tear, frames, { delay: start + 90 + Math.floor(i / 2) * 150 + rand(0, 40), duration: seconds * 1000 });
    }
  },
};

/** Leans back, fires, and recoils; the confetti flies out of its mouth, flutters, and falls past the message. */
const party: Act = {
  ms: 580,
  frames(pop, act) {
    const at = clock(pop, act);
    const recoil = spring(12, 0.36);
    return [
      { offset: 0, transform: 'rotate(0deg) scale(1, 1)', easing: 'cubic-bezier(0.4, 0, 0.6, 1)' },
      { offset: at(40), transform: 'rotate(0deg) scale(1, 1)', easing: 'cubic-bezier(0.4, 0, 0.6, 1)' },
      { offset: at(190), transform: 'rotate(-22deg) scale(0.9, 1.1)', easing: 'cubic-bezier(0.5, 0, 0.2, 1)' },
      { offset: at(250), transform: 'rotate(16deg) scale(1.24, 1.16)' },
      ...recoil.slice(1).map((p, i) => ({
        offset: at(250 + ((i + 1) / 12) * 330),
        transform: `rotate(${(16 - 16 * p).toFixed(1)}deg) scale(${(1.24 - 0.24 * p).toFixed(3)}, ${(1.16 - 0.16 * p).toFixed(3)})`,
      })),
    ];
  },
  burst(stage, _scene, x, y, start) {
    for (let i = 0; i < 24; i++) {
      const angle = (rand(-112, -18) * Math.PI) / 180;
      const speed = rand(170, 420);
      const round = i % 5 === 0;
      const w = round ? 5 : rand(4, 8);
      const h = round ? 5 : rand(3, 5);
      const piece = stage.el(
        'i',
        `position:absolute;left:${px(x + 9)};top:${px(y - 11)};inline-size:${px(w)};block-size:${px(h)};` +
          `margin:${px(-h / 2)} 0 0 ${px(-w / 2)};border-radius:${round ? '50%' : '1px'};opacity:0;` +
          `background:var(${CONFETTI[i % CONFETTI.length]})`,
        stage.layer
      );
      const seconds = rand(0.95, 1.3);
      const spin = rand(-620, 620);
      const flutter = rand(7, 13);
      const tilt = rand(0, Math.PI);
      const frames: Keyframe[] = [];
      for (let k = 0; k <= 18; k++) {
        const t = (k / 18) * seconds;
        const [dx, dy] = thrown(Math.cos(angle) * speed, Math.sin(angle) * speed, 560, 2.5, t);
        frames.push({
          opacity: k < 12 ? 1 : 1 - (k - 12) / 6,
          transform:
            `translate(${px(dx)}, ${px(dy)}) rotate(${(spin * t).toFixed(1)}deg) ` +
            `scaleY(${Math.cos(tilt + flutter * t).toFixed(3)})`,
        });
      }
      stage.play(piece, frames, { delay: start + 255 + rand(0, 45), duration: seconds * 1000 });
    }
  },
};

/** Open from a slit, dart one way and then the other with a hold on each, and blink before they drop. */
const eyes: Act = {
  ms: 640,
  frames(pop, act) {
    const at = clock(pop, act);
    const open = spring(8, 0.42);
    const dart = 'cubic-bezier(0.3, 0, 0.1, 1)';
    const look = (x: number, turn: number, shut = 1) => `translateX(${px(x)}) rotate(${turn.toFixed(0)}deg) scale(1, ${shut.toFixed(2)})`;
    return [
      { offset: 0, transform: 'translateX(0px) rotate(0deg) scale(1.12, 0.08)' },
      ...open.slice(1).map((p, i) => ({
        offset: at(((i + 1) / 8) * 170),
        transform: `translateX(0px) rotate(0deg) scale(${(1.12 - 0.12 * p).toFixed(3)}, ${(0.08 + 0.92 * p).toFixed(3)})`,
      })),
      { offset: at(200), transform: look(0, 0), easing: dart },
      { offset: at(270), transform: look(-8, -7) },
      { offset: at(370), transform: look(-8, -7), easing: dart },
      { offset: at(450), transform: look(8, 7) },
      { offset: at(540), transform: look(8, 7), easing: dart },
      { offset: at(575), transform: look(3, 3, 0.1) },
      { offset: at(615), transform: look(0, 0) },
      { offset: 1, transform: look(0, 0) },
    ];
  },
};

/**
 * The name of whoever reacted: square-cornered for an agent, a pill for a person. It opens beside the large emoji,
 * steps past the chip's end as the emoji drops, and leaves a moment after. With no `dropAt` it only fades in and out
 * past the chip's end.
 */
function tag(stage: Stage, scene: ReactionLandingScene, g: Geometry, from: number, dropAt: number, until: number) {
  // The tag stands where the next chip is. Chips that land together share one name, shown by the last of them.
  if (!scene.by || neighbour(scene.host, 'nextElementSibling')) return;
  neighbour(scene.host, 'previousElementSibling')?.quietTag();
  const tone = scene.byAgent
    ? 'background:var(--color-agent-soft);border:1px solid var(--color-agent-line);color:var(--color-agent);border-radius:var(--radius-label)'
    : 'background:var(--color-surface);border:1px solid var(--color-border);color:var(--color-text);border-radius:var(--radius-pill)';
  const side = g.rtl ? -1 : 1;
  const past = g.rtl ? -scene.host.clientLeft - 6 : g.box.width - scene.host.clientLeft + 6;
  const beside = g.cx + side * (GHOST_PX / 2 + 6);
  const still = dropAt === 0;
  const base = `translate(${g.rtl ? '-100%' : '0%'}, -50%)`;
  const label = stage.el(
    'span',
    `position:absolute;left:${px(still ? past : beside)};top:${px(still ? g.cy : hoverY(g))};max-inline-size:14em;` +
      'padding:3px 7px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--text-micro);' +
      `font-weight:700;line-height:1.3;box-shadow:var(--shadow-float);opacity:0;transform:${base};` +
      `transform-origin:${g.rtl ? '100%' : '0%'} 50%;${tone}`,
    stage.layer
  );
  label.textContent = scene.by;
  stage.label = label;

  if (still) {
    stage.play(label, [{ opacity: 0 }, { opacity: 1, offset: 0.1 }, { opacity: 1, offset: 0.88 }, { opacity: 0 }], {
      delay: from,
      duration: until - from,
    });
    return;
  }

  const open = spring(10, 0.55);
  stage.play(
    label,
    open.map((p, i) => ({
      opacity: Math.min(1, i / 2),
      transform: `${base} translateX(${px(-side * 10 * (1 - p))}) scale(${(0.6 + 0.4 * p).toFixed(3)})`,
    })),
    { delay: from, duration: 320, fill: 'forwards' }
  );
  const rest = `${base} translate(${px(Math.max(0, side * (past - beside)) * side)}, ${px(FLOAT_PX)})`;
  stage.play(label, [{ opacity: 1, transform: base }, { opacity: 1, transform: rest }], {
    delay: dropAt,
    duration: 320,
    easing: EASE_ARRIVE,
    fill: 'forwards',
  });
  stage.play(label, [{ opacity: 1, transform: rest }, { opacity: 0, transform: `${rest} translateY(-6px)` }], {
    delay: until,
    duration: 200,
    easing: 'cubic-bezier(0.4, 0, 1, 1)',
    fill: 'forwards',
  });
}

/** The landing: the chip gives under the emoji and springs back, and the count rolls over. */
function settle(stage: Stage, scene: ReactionLandingScene, g: Geometry, impact: number) {
  const { host, emojiEl, countEl } = scene;

  if (scene.arrived) {
    stage.play(host, [{ opacity: 0, transform: 'scale(0.8)' }, { opacity: 1, transform: 'scale(1)' }], {
      duration: 220,
      easing: EASE_ARRIVE,
    });
    stage.play(emojiEl, [{ opacity: 0 }, { opacity: 1 }], { delay: impact, duration: 1, fill: 'backwards' });
  } else {
    const bump = spring(10, 0.4);
    stage.play(
      emojiEl,
      bump.map(p => ({ transform: `scale(${(1.45 - 0.45 * p).toFixed(3)})` })),
      { delay: impact, duration: 380 }
    );
  }

  const give = spring(16, 0.34);
  const squash = give.map(p => [1 + 0.13 * (1 - p), 1 - 0.15 * (1 - p)] as const);
  stage.play(host, squash.map(([x, y]) => ({ transform: `scale(${x.toFixed(4)}, ${y.toFixed(4)})` })), {
    delay: impact,
    duration: 460,
  });
  // The layer holds what is still in the air; it takes the inverse so the chip's give does not shake it.
  stage.play(stage.layer, squash.map(([x, y]) => ({ transform: `scale(${(1 / x).toFixed(4)}, ${(1 / y).toFixed(4)})` })), {
    delay: impact,
    duration: 460,
  });

  const slot = countEl.getBoundingClientRect();
  stage.play(countEl, [{ opacity: 0, transform: 'translateY(0.6em)' }, { opacity: 1, transform: 'translateY(0)' }], {
    delay: impact,
    duration: 260,
    easing: EASE_ARRIVE,
    fill: 'backwards',
  });
  if (scene.previousCount !== null && !scene.arrived) {
    const old = stage.el(
      'span',
      `position:absolute;left:${px(slot.left - g.box.left - host.clientLeft)};top:${px(slot.top - g.box.top - host.clientTop)};` +
        `inline-size:${px(slot.width)};text-align:center;font-variant-numeric:tabular-nums`,
      stage.layer
    );
    old.textContent = String(scene.previousCount);
    stage.layer.prepend(old);
    stage.play(
      old,
      [
        { offset: 0, opacity: 1, transform: 'translateY(0)' },
        { offset: impact / (impact + 180), opacity: 1, transform: 'translateY(0)', easing: 'cubic-bezier(0.4, 0, 1, 1)' },
        { offset: 1, opacity: 0, transform: 'translateY(-0.6em)' },
      ],
      { duration: impact + 180, fill: 'forwards' }
    );
  }
}
