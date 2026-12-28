// meshrooms.ai v3: the mark at work. Everything on the page reads without this file; it adds switching and motion.
// One grammar throughout: a cap is a room, a thread is a link between devices, a pulse is something shared. New in v3:
// the hero is the mark itself, and scrolling turns it from room to room.

document.documentElement.classList.add("js");

const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const NS = "http://www.w3.org/2000/svg";
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** Runs `start` the first time `el` is well inside the viewport, and tells `onChange` whenever it enters or leaves. */
function whenSeen(el, start, onChange) {
  if (!el) return;
  if (!("IntersectionObserver" in window)) return void start();
  let started = false;
  new IntersectionObserver(
    ([entry]) => {
      if (entry.isIntersecting && !started) {
        started = true;
        start();
      }
      onChange?.(entry.isIntersecting);
    },
    { threshold: 0.35 },
  ).observe(el);
}

// ---------- Threads and pulses ----------

/** Centre of `el` in the coordinates of `box`. */
function at(el, box) {
  const r = el.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  return { x: r.left - b.left + r.width / 2, y: r.top - b.top + r.height / 2, left: r.left - b.left, right: r.right - b.left, top: r.top - b.top, bottom: r.bottom - b.top };
}

/** The thread named `key` in `svg`, created on first use. */
function thread(svg, key, cap) {
  let path = svg.querySelector(`[data-thread="${key}"]`);
  if (!path) {
    path = document.createElementNS(NS, "path");
    path.setAttribute("class", `thread cap-${cap}`);
    path.dataset.thread = key;
    svg.append(path);
  }
  return path;
}

/** Sends one pulse along a thread, from its start to its end. */
function pulse(path, cap, { ms = 900 } = {}) {
  if (reduce || !path || !path.getTotalLength) return Promise.resolve();
  const length = path.getTotalLength();
  if (!length) return Promise.resolve();
  const dot = document.createElementNS(NS, "circle");
  dot.setAttribute("r", "3.4");
  dot.setAttribute("class", `pulse cap-${cap}`);
  path.ownerSVGElement.append(dot);
  const t0 = performance.now();
  return new Promise((done) => {
    const step = (now) => {
      const t = Math.min(1, (now - t0) / ms);
      const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      const p = path.getPointAtLength(length * eased);
      dot.setAttribute("cx", p.x);
      dot.setAttribute("cy", p.y);
      if (t < 1) requestAnimationFrame(step);
      else {
        dot.remove();
        done();
      }
    };
    requestAnimationFrame(step);
  });
}

function blip(capEl) {
  if (!capEl || reduce) return;
  capEl.classList.remove("is-blip");
  void capEl.getBoundingClientRect();
  capEl.classList.add("is-blip");
}

/** Keeps a scene's threads in place as its box changes size. */
function keepLaidOut(box, layout) {
  layout();
  if ("ResizeObserver" in window) new ResizeObserver(layout).observe(box);
  document.fonts?.ready.then(layout);
}

// ---------- Curated non-engineering bundle (1 of 3 on load) ----------
// Bundle 0 is the SSR default. Bundles 1 and 2 live in inert <template> tags so the hero's amber and teal rooms,
// the #board decision card, and #rooms "Needs you" stay in sync. This runs before the hero reads its rooms.

{
  const bundleIds = [0, ...new Set($$("template[data-bundle]").map((t) => Number(t.dataset.bundle)))];
  const raw = new URLSearchParams(location.search).get("bundle");
  const forced = raw !== null && /^\d+$/.test(raw) ? Number(raw) : -1;
  const picked = bundleIds.includes(forced) ? forced : bundleIds[Math.floor(Math.random() * bundleIds.length)];
  document.documentElement.dataset.bundle = String(picked);
  if (picked > 0) {
    for (const cap of ["amber", "teal"]) {
      const tpl = $(`template[data-bundle="${picked}"][data-slot="${cap}-room"]`);
      const room = $(`[data-shroom][data-cap="${cap}"]`);
      if (tpl && room) {
        room.replaceWith(tpl.content.cloneNode(true));
        for (const name of $$(`[data-name-of="${cap}"]`)) name.textContent = tpl.dataset.roomName;
      }
      const needTpl = $(`template[data-bundle="${picked}"][data-slot="need-${cap}"]`);
      const need = $(`[data-need="${cap}"]`);
      if (needTpl && need) $("span", need)?.replaceWith(needTpl.content.cloneNode(true));
    }
    const decTpl = $(`template[data-bundle="${picked}"][data-slot="decision"]`);
    const dec = $("[data-decision]");
    if (decTpl && dec) dec.replaceChildren(decTpl.content.cloneNode(true));
  }
}

// ---------- Nav ----------

const nav = $("[data-nav]");
const toggle = $(".nav-toggle");
const links = $("#nav-links");
addEventListener("scroll", () => nav?.classList.toggle("is-scrolled", scrollY > 8), { passive: true });
// Past the hero, a phone's nav trades "My rooms" (it moves into the menu) for "Open a room", so the way in is
// always one tap away. The hero keeps its own buttons, so the nav stays quiet until the hero has gone.
const heroSec = $("[data-hero]");
if (nav && heroSec && "IntersectionObserver" in window) {
  new IntersectionObserver(
    ([e]) => {
      const past = !e.isIntersecting && e.boundingClientRect.top < 0;
      if (past === nav.classList.contains("is-past")) return;
      nav.classList.toggle("is-past", past);
      nav.classList.toggle("is-back", !past);
    },
    { rootMargin: "-64px 0px 0px 0px" },
  ).observe(heroSec);
}
toggle?.addEventListener("click", () => {
  const open = toggle.getAttribute("aria-expanded") !== "true";
  toggle.setAttribute("aria-expanded", String(open));
  links?.classList.toggle("is-open", open);
});
links?.addEventListener("click", (e) => {
  if (e.target instanceof HTMLAnchorElement) {
    toggle?.setAttribute("aria-expanded", "false");
    links.classList.remove("is-open");
  }
});

// ---------- Hero: the mark is four rooms ----------
//
// The first screen is the mark, and each cap is a room. The caps stand in a ring seen a little from above (the logo's
// own angle), and each scroll turns the ring a whole quarter: the room in front fills with its colour from the stem
// up and plays its conversation, and the room leaving drains back to grey. Each room faces out of its cap, so it turns
// away with it. The others keep working: when a line lands in one, its cap hops and counts what you have not seen. At
// the start and the end the ring closes into the logo, in colour. The page reads without this (it then shows the mark
// whole, .hero-still). Writes are transforms, a few custom properties and classes: the site's Content-Security-Policy
// allows no inline styles in the markup.

const hero = $("[data-hero]");
if (hero) {
  const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = (a, b, x) => {
    const t = clamp((x - a) / (b - a));
    return t * t * (3 - 2 * t);
  };
  const inOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
  const DEG = Math.PI / 180;

  const pin = $(".hero-pin", hero);
  const world = $("[data-world]", hero);
  const head = $(".hero-head", hero);
  const foot = $(".hero-foot", hero);
  const ground = $("[data-ground]", world);
  const index = $(".rooms-index", hero);
  const indexButtons = $$("[data-go]", index);
  const domeCta = $("[data-dome-cta]", hero);
  const heroCta = $(".hero-act .btn", hero);
  const heroFine = $(".hero-act .fine", hero);
  const signBox = $("[data-sign]", hero);
  const lede = $(".hero-foot .lede", hero);
  const coarse = matchMedia("(pointer: coarse)").matches;
  // With a mouse, the hint says scroll.
  const hint = $("[data-hint]", hero);
  if (hint && !coarse) $("span", hint).textContent = hint.dataset.mouse;

  // ---- The mark ----

  const SEQ = ["cobalt", "amber", "coral", "teal"]; // the order the rooms come to the front: front, left, back, right
  // The mark as drawn in website/assets/mark.svg: each cap's place (mark units), tilt, paint order and stem.
  const LOGO = {
    cobalt: { x: 100, y: 125, tilt: 2, order: 3, stem: 25 },
    amber: { x: 64, y: 95, tilt: -15, order: 1, stem: 14 },
    teal: { x: 136, y: 95, tilt: 15, order: 2, stem: 14 },
    coral: { x: 100, y: 61, tilt: 10, order: 0, stem: 14 },
  };
  const S = 1.7; // the mark draws each cap at 1.7 times its path
  // The cap with a stem of any length: copies of capPath and capShade in site/v3/mark.ts.
  const r2 = (n) => Math.round(n * 100) / 100;
  const capPath = (stem) => `M-29 0C-29 -35 29 -35 29 0Q29 5 10 3L10 ${r2(stem)}Q0 ${r2(stem + 5 - (25 - stem) / 11)} -10 ${r2(stem)}L-10 3Q-29 5 -29 0Z`;
  const capShade = (stem) => {
    const b = stem - 2 + (25 - stem) / 11;
    return `M-7 4Q0 6 7 4L7 ${r2(b)}Q0 ${r2(stem + 2)} -7 ${r2(b)}Z`;
  };

  const caps = $$("[data-shroom]", world).map((el) => {
    const cap = el.dataset.cap;
    return {
      el,
      cap,
      i: SEQ.indexOf(cap),
      grad: $(`#sh-fl-${cap}`, el),
      stops: $$(`#sh-fl-${cap} stop`, el),
      bodies: $$(".sh-body, .sh-halo", el),
      shades: $$(".sh-shade", el),
      glow: $(`[data-glow="${cap}"]`, world),
      num: $("[data-num]", el),
      bubbles: $$(".bubble", el),
      actors: $$(".actor", el),
      cast: $(".sc-cast", el),
      ties: $(".sc-ties", el),
      scene: $(".sh-scene", el),
      turn: $(".sc-turn", el),
      talk: $(".sc-talk", el),
      label: $(".sh-label", el),
      // What was last written, to skip repeats.
      w: { tf: "", z: -1, r: -1, inner: -1, outer: -1, stem: -1, on: null, glow: "", gop: -1, sop: -1, face: null, say: -1, tag: -1, nx: "", nop: -1 },
      last: null,
      shown: 0,
      clearing: 0,
      leftAt: -Infinity,
      unread: 0,
      timers: [],
    };
  });
  const bySeq = SEQ.map((cap) => caps.find((c) => c.cap === cap));

  // A phone's sign for the room in front, over the bottom bar: built from each cap's own stem label (the bundle may have
  // swapped two of them), one per room, crossfading as the ring turns.
  if (signBox) {
    foot.prepend(signBox);
    bySeq.forEach((c, n) => {
      const p = document.createElement("p");
      p.className = `sign sign-${c.cap}`;
      const tag = document.createElement("small");
      tag.textContent = (signBox.dataset.tag || "").replace("{n}", String(n + 1));
      const name = document.createElement("b");
      name.textContent = $("b", c.label)?.textContent || "";
      const who = document.createElement("span");
      who.textContent = $("span", c.label)?.textContent || "";
      const dot = document.createElement("i");
      const text = document.createElement("div");
      const line = document.createElement("div");
      line.className = "sign-line";
      line.append(name, who);
      text.append(tag, line);
      p.append(dot, text);
      signBox.append(p);
      c.sign = p;
    });
  }

  // ---- The story: five stops, one scroll each ----

  // The rooms come to the front one at a time, then the ring closes into the logo: stops 0 to 3 are the rooms, stop 4 is
  // the whole mark. Each scroll goes one stop and the ring turns the whole quarter by itself ("One scroll, one stop",
  // below); past the logo the page scrolls on. The hero keeps a short runway, half a screen a stop, so where the page
  // stands says which stop shows, whatever moved it there: a reload, the scrollbar, the Home key, a link.
  const STOPS = 4;
  hero.style.setProperty("--run", String(STOPS * 0.5));

  /** s (the stop: 0 to 4, fractions while turning) → T (which room is in front: 0 to 4) and f (1 while the rooms take
   *  turns, 0 when the mark is whole, as at the start and the end). Closing into the logo, the ring turns its last
   *  quarter, so the first room comes back round to the front, and it closes a little behind the turn (the inverse of
   *  inOut keeps the two in the step they had when scrolling drove them). */
  const unInOut = (y) => (y < 0.5 ? Math.cbrt(y / 4) : 1 - Math.cbrt(2 * (1 - y)) / 2);
  const pose = (s) => ({ T: s, f: s <= STOPS - 1 ? 1 : 1 - smooth(0.2, 0.95, unInOut(clamp(s - (STOPS - 1)))) });
  /** How much room i is in focus at T: 1 in front, 0 once it has turned away. The two rooms of a turn cross over:
   *  mid-turn, each is exactly half in focus. */
  const focusOf = (i, T) => {
    let d = (((T - i) % 4) + 4) % 4;
    d = Math.min(d, 4 - d);
    return 1 - smooth(0.12, 0.88, d);
  };
  const wrap180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;
  /** Whether a value written every frame has moved enough to write again; it always lands exactly on 0 and on 1. */
  const changed = (v, was) => Math.abs(v - was) > 0.004 || (v === 0) !== (was === 0) || (v === 1) !== (was === 1);

  // ---- Layout ----

  let W = 0;
  let H = 0;
  let k = 4; // px per mark unit while the rooms take turns
  let u0 = 9; // px per cap unit for the cap in front: the caps' boxes are laid out at this size
  let F = 0.35; // how much bigger the cap in front is
  let C = { x: 0, y: 0 }; // where the mark's (100, 100) lands
  let anchor = { x: 0, y: 0 }; // where the front cap's rim lands
  let logoK = 4; // px per mark unit for the whole mark
  let logoC = { x: 0, y: 0 };
  let du = 3; // px per cap unit for the blue cap in the whole mark
  let fineLift = 0; // on a phone, how far the small print under "Get a room" moves up into its place when it goes
  let phone = false; // a phone held upright: the room in the hand, a bar at the bottom for the thumb
  let heroY = 0; // where the hero starts on the page
  let run = 0; // how far the page scrolls while the hero is pinned

  function measure() {
    heroY = hero.getBoundingClientRect().top + scrollY;
    run = hero.offsetHeight - pin.offsetHeight;
    const pr = pin.getBoundingClientRect();
    W = pr.width;
    H = pr.height;
    // A phone held upright: the words sit under the mark. A short screen (a phone held sideways) is laid out as a wide
    // one, its words in the bottom corners, but its caps are small, so the one in front gets the bigger lift.
    const short = H < 561;
    const narrow = W < 761 && !short;
    phone = narrow;
    hero.classList.toggle("is-phone", phone);
    F = narrow ? 0.62 : short ? 0.5 : 0.35;
    // On a phone the headline's last line overlaps the grey cap at the back: the room in front gets the screen.
    let top = head.getBoundingClientRect().bottom - pr.top + (narrow ? -Math.min(44, 0.05 * H) : 10);
    if (getComputedStyle(index).position === "static") top = index.getBoundingClientRect().bottom - pr.top + 8;
    let footTop = foot.getBoundingClientRect().top - pr.top;
    // On a phone the front stem runs on behind the room's sign, which sits at the top of the bottom bar.
    if (narrow && signBox) footTop += signBox.offsetHeight * 0.55;
    // Wide: the words sit in the bottom corners, beside the stem, and the stem may run off the bottom edge.
    // Narrow: they sit under the mark, so the mark ends above them.
    const bottom = narrow ? footTop - 10 : H + 0.04 * H;
    // The ring at rest, in mark units: the front cap is bigger, the back one smaller.
    const front = { y: 94 + 38 - 1, s: 1 + F };
    const frameTop = 94 - 38 - 1 - 26.25 * S * 0.8 - 2; // the back cap's dome
    const frameBottom = front.y + 27.5 * S * front.s; // the front cap's stem
    const frameW = 2 * (44 + 29 * S * 0.9) + 4;
    // A phone's ring may run off the sides: only the room in front has to fit, at nearly the screen's width.
    k = Math.min((bottom - top) / (frameBottom - frameTop), (W * (narrow ? 1.42 : 0.98)) / frameW, narrow ? (W * 0.94) / (58 * S * (1 + F)) : Infinity);
    // Never so big that a cap stops reading as part of the mark.
    k = Math.min(k, 13.2 / (S * (1 + F)));
    u0 = k * S * (1 + F);
    C = { x: W / 2, y: top + (100 - frameTop) * k + Math.max(0, (bottom - top - (frameBottom - frameTop) * k) * (narrow ? 0.7 : 0.5)) };
    anchor = { x: C.x, y: C.y + (front.y - 100) * k };
    // The whole mark (start and end), stem and all: mark units 16.4 (the back dome) to 176 (the front stem).
    // At the end a phone's bar holds the lede over the small print instead of the button: the logo ends above it.
    let logoBottom = narrow ? footTop - 10 : H - Math.max(22, 0.035 * H);
    if (narrow && lede && heroFine) {
      const fr = heroFine.getBoundingClientRect();
      foot.style.setProperty("--lede-bottom", `${(foot.getBoundingClientRect().bottom - fr.top + 10).toFixed(0)}px`);
      logoBottom = fr.top - pr.top - 10 - lede.offsetHeight - 14;
    }
    const logoTop = narrow ? head.getBoundingClientRect().bottom - pr.top + 6 : top;
    logoK = Math.min((logoBottom - logoTop) / 160, (W * (narrow ? 0.96 : 0.92)) / 171, narrow ? Infinity : k * 1.25);
    logoC = { x: W / 2, y: logoTop + (96 - 16.4) * logoK + Math.max(0, (logoBottom - logoTop - 160 * logoK) * (narrow ? 0.7 : 0.5)) };
    world.style.setProperty("--u", `${u0.toFixed(3)}px`);
    world.style.setProperty("--foot-top", `${footTop.toFixed(0)}px`);
    du = logoK * S;
    domeCta?.style.setProperty("--du", `${du.toFixed(3)}px`);
    // A phone's blue cap is too small for the long label: it says what the nav says.
    domeCta?.classList.toggle("is-short", du < 4.6);
    // A phone stacks the words under the mark, the small print under the button; on a wide screen it stays in its
    // corner, level with the lede.
    fineLift = !phone && heroCta && heroFine && getComputedStyle(foot).flexDirection === "column" ? heroFine.offsetTop - heroCta.offsetTop : 0;
    ctaW.tf = "";
    ctaW.hop = -1;
    // The room inside a cap is laid out for the cap's size, not the screen's (styles.css: .is-small, .is-tiny).
    world.classList.toggle("is-small", u0 < 8.5);
    world.classList.toggle("is-tiny", u0 < 4.6);
    // Everything written in px goes stale with the size.
    for (const c of caps) Object.assign(c.w, { tf: "", face: null, glow: "", nx: "" });
    layoutScenes();
  }

  // ---- The turn ----

  const BASE_T = { cobalt: 0, amber: -90, coral: 180, teal: 90 };

  /** Per cap: where its rim's middle lands (x, y, px), its tilt (deg), its size (px per cap unit), a paint-order key,
   *  its stem (cap units), how much it is in focus, which way its room faces (deg, 0 is straight at you), and how far
   *  it is from the front (0 to 4, counting forward). f blends the ring (1) with the whole mark (0). */
  function turntable(T, f) {
    const fr = T - Math.floor(T);
    const bloom = Math.sin(Math.PI * fr) ** 2 * f; // the ring opens as it turns, so caps never pass through each other
    const R = 36 + 8 * f + 20 * bloom;
    const r = 32 + 6 * f + 9 * bloom;
    const kc = lerp(logoK, k, f);
    const cx = lerp(logoC.x, C.x, f);
    const cy = lerp(logoC.y + 4 * logoK, C.y, f);
    return bySeq.map((c) => {
      const th = (BASE_T[c.cap] + T * 90) * DEG;
      const z = Math.cos(th);
      const x = 100 + R * Math.sin(th);
      const y = 94 + r * Math.cos(th) - Math.cos(2 * th);
      // At rest the four places reproduce the logo's tilts: front 2, left -15, back 10, right 15.
      const tilt = 3 + 15 * Math.sin(th) - 4 * Math.cos(th) + 3 * Math.cos(2 * th);
      const foc = focusOf(c.i, T);
      const depth = lerp(1, lerp(0.8, 1, (z + 1) / 2), f);
      const s = depth * (1 + F * foc * f) * (1 - 0.12 * bloom);
      // The front stem is long, the side ones the logo's length; in the open ring the back one tucks right up into its
      // rim (a stub would show the gaps' rounded corners as knobs), so nothing hangs between the caps in front of it.
      const stem = 14 + 11 * smooth(0.15, 0.95, z) - 11 * f * smooth(-0.2, -0.9, z);
      const face = wrap180(BASE_T[c.cap] + T * 90);
      // How far the room is from the front, counting forward: between 0 and 1, it is the one coming round next.
      const ahead = (((c.i - T) % 4) + 4) % 4;
      return { x: cx + (x - 100) * kc, y: cy + (y - 100) * kc, rot: tilt, s: kc * S * s, z: z + 0.001 * LOGO[c.cap].order, stem, foc, face, ahead };
    });
  }

  // ---- State ----

  let goal = 0; // the stop the page stands at: the one the mark is turning to
  // The mark follows the stop through two springs in a row, so a turn starts at once, eases in and settles softly, and
  // a scroll in the middle of one carries it on without a jolt. `chase` is the first spring, `pos` what is drawn.
  let chase = 0;
  let chaseV = 0;
  let pos = 0;
  let posV = 0;
  let drag = 0; // a finger on a phone pulls the ring part of the way before it lets go (stops, -0.32 to 0.32)
  const SUB = 1 / 240; // the springs step at most this long (s), so a turn takes the same time at any frame rate
  let calm = 1; // 1 while the ring is slowing into a room or still, 0 while it is going past one
  let intro = reduce ? 1 : 0; // 0 → 1 once, at load: the whole mark becomes the first room
  let introStart = 0;
  let raf = 0;
  let last = 0;
  let visible = true;
  let focused = -2;
  let wasWhole = null;
  let reduceKey = null;
  let lastF = 1;
  const ctaW = { tf: "", op: -1, hop: -1 }; // what was last written to the button on the blue cap, and to "Get a room"

  function kick() {
    if (!raf) raf = requestAnimationFrame(frame);
  }

  function frame(now) {
    raf = 0;
    const dt = Math.min(1 / 30, Math.max(0, (now - (last || now)) / 1000));
    last = now;
    let busy = false;

    if (reduce) {
      chase = pos = goal;
      chaseV = posV = 0;
    } else {
      // A turn between rooms: under 0.3 s to cross over, settled by 0.85 s. Closing into the logo, or opening out of
      // it, is the bigger change and takes a little longer: 0.33 s and 1 s.
      const w = goal === STOPS || pos > STOPS - 1 ? 11 : 13;
      for (let left = dt; left > 1e-6; left -= SUB) {
        const h = Math.min(SUB, left);
        chaseV += (-w * w * (chase - goal - drag) - 2 * w * chaseV) * h;
        chase += chaseV * h;
        posV += (-w * w * (pos - chase) - 2 * w * posV) * h;
        pos += posV * h;
      }
      const to = goal + drag;
      if (Math.abs(pos - to) < 1e-4 && Math.abs(chase - to) < 1e-4 && Math.abs(posV) < 1e-3 && Math.abs(chaseV) < 1e-3) {
        chase = pos = to;
        chaseV = posV = 0;
      } else busy = true;
    }
    // Arriving, the ring is under 0.9 stops a second by the time a room's words would show; going past a room on the way
    // to the next one (two scrolls close together), it is over 1.9.
    calm = 1 - smooth(1, 1.7, Math.abs(posV));

    if (intro < 1) {
      if (!introStart) introStart = now;
      intro = clamp((now - introStart - 800) / 850);
      busy = true;
    }

    let { T, f } = pose(pos);
    // Reduced motion: nothing travels. Each room is a still (the ring at rest with that room in front), and the page
    // cuts from one still to the next with a short fade.
    if (reduce) {
      const whole = f < 0.5;
      const room = Math.round(T) % 4;
      const key = whole ? -1 : room;
      if (key !== reduceKey) {
        if (reduceKey !== null) world.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 380, easing: "ease-out" });
        reduceKey = key;
      }
      const fr = whole ? 0 : 1;
      lastF = fr;
      apply(turntable(whole ? 0 : room, fr), fr);
      setFocus(whole ? -1 : room);
      setWhole(whole);
      return;
    }
    f *= inOut(intro);
    lastF = f;

    const poses = turntable(T, f);
    apply(poses, f);

    // The room the ring is turning to, once it is in front: that one plays. A room it only goes past is not visited (its
    // count of unseen lines stays).
    // A finger holding the ring part-way keeps the room it holds in focus: letting go without a turn, it goes on talking.
    setFocus(f > 0.85 && goal < STOPS && (poses[goal].foc > 0.93 || (drag !== 0 && poses[goal].foc > 0.5)) ? goal : -1);
    setWhole(f < 0.3);
    progress();
    const end = pos > 3.74;
    if (end !== wasEnd) {
      hero.classList.toggle("is-end", end);
      wasEnd = end;
    }
    hero.classList.toggle("is-moving", busy);
    if (busy) kick();
  }

  /** The list of rooms is also the turn's progress: on a phone, four bars that fill in each room's colour as the ring
   *  comes round to it; at the logo all four are full. The first one fills as the mark opens into the first room. */
  let wasEnd = null;
  const fills = indexButtons.map(() => -1);
  function progress() {
    indexButtons.forEach((b, n) => {
      let v = clamp(pos - n + 1);
      if (n === 0) v = Math.min(v, inOut(intro));
      if (changed(v, fills[n])) {
        b.style.setProperty("--fill", v.toFixed(3));
        fills[n] = v;
      }
    });
  }

  /** The whole mark is the logo: every room in the list is in colour too. */
  function setWhole(whole) {
    if (whole === wasWhole) return;
    for (const b of indexButtons) b.classList.toggle("is-all", whole);
    wasWhole = whole;
  }

  /** Writes the poses. f: 1 while the rooms take turns, 0 for the whole mark. Everything that marks the room in front
   *  (its colour, its room, its words, its name, its light) follows how much it is in focus, frame by frame, so two
   *  rooms cross over in a turn instead of switching. */
  function apply(poses, f) {
    const order = poses.map((p, n) => ({ n, z: p.z })).sort((a, b) => a.z - b.z);
    order.forEach((o, rank) => {
      const c = bySeq[o.n];
      if (c.w.z !== rank) {
        c.el.style.zIndex = String(rank + 1);
        c.w.z = rank;
      }
    });
    // The rooms show inside the caps only while the ring is open; closing into the logo, they fade out with the counts.
    const vis = reduce ? (f > 0.5 ? 1 : 0) : smooth(0.45, 0.9, f);
    const rho = 26 * u0; // how far the room's face stands from the cap's axis
    poses.forEach((p, n) => {
      const c = bySeq[n];
      c.last = p;
      const tf = `translate3d(${(p.x - 32 * u0).toFixed(2)}px,${(p.y - 30 * u0).toFixed(2)}px,0) rotate(${p.rot.toFixed(3)}deg) scale(${(p.s / u0).toFixed(4)})`;
      if (tf !== c.w.tf) {
        c.el.style.transform = tf;
        c.w.tf = tf;
      }
      const stem = Math.round(p.stem * 10) / 10;
      if (stem !== c.w.stem) {
        const d = capPath(stem);
        const sd = capShade(stem);
        for (const b of c.bodies) b.setAttribute("d", d);
        for (const s of c.shades) s.setAttribute("d", sd);
        c.grad.setAttribute("cy", String(stem + 2));
        c.w.stem = stem;
      }
      // The colour has two sources. A room coming into focus floods up from its stem's foot into its cap and, going out
      // of focus, drains back down: the stem takes a share in proportion to its length (a fifth for the long front
      // stem), the dome the rest, so a room half in focus is half lit, and the last of it fades as it drains, so it
      // never lingers as a dot at a stem's foot. Only front and side caps, whose stems are long, ever do this. As the
      // ring closes into the whole mark, every cap also takes its colour evenly (W, the gradient's outer stop), so the
      // cap at the back, its stem tucked into its rim, never swells out of the rim as a half-disc. The room being left
      // keeps its colour, so no cap gives colour back on the way. The gradient's solid part ends at 0.72 of its radius.
      // With reduced motion a cap is all lit or all grey.
      const W = 1 - f;
      const fc = p.ahead > 3 ? lerp(1, p.foc, smooth(0.97, 1, f)) : p.foc;
      const s0 = (0.2 * (stem - 1)) / 24;
      const reach = fc < s0 ? (stem - 1) * (fc / s0) : stem - 1 + 29.5 * ((fc - s0) / (1 - s0));
      const radius = reduce ? 84 : fc <= 0.001 ? 0.01 : reach / 0.72;
      if (reduce) c.el.classList.toggle("is-off", lerp(1, p.foc, f) < 0.5);
      if (Math.abs(radius - c.w.r) > 0.05) {
        c.grad.setAttribute("r", radius.toFixed(2));
        c.w.r = radius;
      }
      const inner = reduce ? 1 : Math.max(smooth(0, 0.2, fc), W);
      if (changed(inner, c.w.inner)) {
        c.stops[0].setAttribute("stop-opacity", inner.toFixed(3));
        c.w.inner = inner;
      }
      const outer = reduce ? 0 : W;
      if (changed(outer, c.w.outer)) {
        c.stops[1].setAttribute("stop-opacity", outer.toFixed(3));
        c.w.outer = outer;
      }
      const isOn = p.foc > 0.5 && f > 0.6;
      if (isOn !== c.w.on) {
        c.el.classList.toggle("is-on", isOn);
        c.w.on = isOn;
      }
      // The room faces out of its cap and turns with it: in front you look straight in; as the cap goes round the side,
      // the room slides to its edge and out of sight, so a room at the side or the back shows only its grey cap. It
      // also comes and goes with the colour, as that climbs past the people, so a grey cap never shows its room.
      // Closing into the logo, the ring turns its last quarter and brings the first room back round to the front: that
      // room stays shut (the mark closes on the logo, not on a room), so only the room leaving fades out.
      const lead = p.ahead > 0 && p.ahead < 1 ? smooth(0.97, 1, f) : 1;
      const sop = vis * lead * smooth(0.15, 0.7, Math.cos(p.face * DEG)) * smooth(0.3, 0.6, p.foc);
      if (Math.abs(sop - c.w.sop) > 0.004 || (sop === 0) !== (c.w.sop === 0)) {
        c.scene.style.opacity = sop.toFixed(3);
        c.scene.style.visibility = sop === 0 ? "hidden" : "";
        c.w.sop = sop;
      }
      if (sop > 0) {
        const face = Math.abs(p.face) < 0.05 ? "" : `translateZ(${(-rho).toFixed(1)}px) rotateY(${p.face.toFixed(2)}deg) translateZ(${rho.toFixed(1)}px)`;
        if (face !== c.w.face) {
          c.turn.style.transform = face;
          c.talk.style.transform = face;
          c.w.face = face;
        }
      }
      // A grey cap carries its place in the turn (1 to 4) on its dome, on the side away from the cap in front, so it is
      // never covered: before any scroll the rooms read as a row to go through, and each cap as one to click. The number
      // goes as the room comes to the front, and with the rooms when the ring closes into the logo.
      const nx = `${(11 * Math.sin(p.face * DEG) * u0).toFixed(1)}px 0`;
      if (nx !== c.w.nx) {
        c.num.style.translate = nx;
        c.w.nx = nx;
      }
      const nop = vis * (1 - smooth(0.35, 0.7, p.foc));
      if (Math.abs(nop - c.w.nop) > 0.004 || (nop === 0) !== (c.w.nop === 0)) {
        c.num.style.opacity = nop.toFixed(3);
        c.w.nop = nop;
      }
      // Its words show only once it is in front and facing you, and the ring is coming to rest there; its name a little
      // before. A room the ring only goes past keeps its words to itself.
      const say = calm * smooth(0.75, 0.97, p.foc) * smooth(0.95, 0.985, Math.cos(p.face * DEG));
      if (Math.abs(say - c.w.say) > 0.004) {
        c.talk.style.opacity = say.toFixed(3);
        c.w.say = say;
      }
      const tag = vis * lead * smooth(0.55, 0.9, p.foc);
      if (Math.abs(tag - c.w.tag) > 0.004) {
        c.label.style.opacity = tag.toFixed(3);
        if (c.sign) {
          c.sign.style.opacity = tag.toFixed(3);
          c.sign.style.translate = `0 ${((1 - tag) * 6 * (p.ahead > 2 ? -1 : 1)).toFixed(1)}px`;
          c.sign.style.visibility = tag === 0 ? "hidden" : "";
        }
        c.w.tag = tag;
      }
      // The room's light pools on the page under its rim, where no other cap stands, so the rooms behind stay grey. It
      // is drawn at a fifth of its size and scaled up.
      const gop = reduce ? (isOn ? 1 : 0) : clamp(p.foc * lastF * lead);
      if (Math.abs(gop - c.w.gop) > 0.004) {
        c.glow.style.opacity = gop.toFixed(3);
        c.w.gop = gop;
      }
      if (gop > 0.004) {
        const a = p.rot * DEG;
        const gx = p.x - 16 * p.s * Math.sin(a);
        const gy = p.y + 16 * p.s * Math.cos(a);
        const g = `translate3d(${(gx - 65 * u0).toFixed(1)}px,${(gy - 18 * u0).toFixed(1)}px,0) scale(5)`;
        if (g !== c.w.glow) {
          c.glow.style.transform = g;
          c.w.glow = g;
        }
      }
    });
    // The spot the room in front stands on: the ring's front place.
    const sy = anchor.y + 28 * u0;
    const g = reduce ? 0 : clamp(lastF * Math.max(...poses.map((p) => p.foc)));
    ground.style.transform = `translate3d(${(anchor.x - 23 * u0).toFixed(1)}px,${(sy - 3 * u0).toFixed(1)}px,0)`;
    ground.style.opacity = g.toFixed(3);
    placeDomeCta(poses[0]);
  }

  /** Once the rooms have closed back into the logo, the blue cap holds the way in: after four sample rooms, your own. The
   *  button stands in the middle of the dome, tilted with the cap, and rises into place as the ring settles, so it
   *  belongs to the end of the turn: the logo the page opens on, before any scroll, has none. While it is hidden it is
   *  out of the tab order. It takes over from "Get a room" (same link), which goes just before it comes, so the screen
   *  never asks twice; scrolling back up, it goes first and "Get a room" comes back. */
  function placeDomeCta(p) {
    if (!domeCta) return;
    const hop = 1 - smooth(3.72, 3.86, pos);
    if (heroCta && changed(hop, ctaW.hop)) {
      heroCta.style.opacity = hop === 1 ? "" : hop.toFixed(3);
      heroCta.style.translate = hop === 1 ? "" : `0 ${((1 - hop) * 6).toFixed(1)}px`;
      heroCta.style.visibility = hop === 0 ? "hidden" : "";
      if (heroFine) heroFine.style.translate = fineLift && hop < 1 ? `0 ${(-fineLift * (1 - hop)).toFixed(1)}px` : "";
      ctaW.hop = hop;
    }
    const op = smooth(3.82, 3.99, pos);
    if (changed(op, ctaW.op)) {
      domeCta.style.opacity = op.toFixed(3);
      domeCta.style.visibility = op === 0 ? "hidden" : "visible";
      ctaW.op = op;
    }
    if (op === 0) return;
    const a = p.rot * DEG;
    // Halfway up the dome; the small button on a phone sits a little lower, where the dome is wider.
    const up = du < 4.6 ? 11.5 : 12.5;
    const x = p.x + up * p.s * Math.sin(a);
    const y = p.y - up * p.s * Math.cos(a);
    const rise = (1 - op) * 1.6 * du;
    const tf = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px) rotate(${p.rot.toFixed(2)}deg) translateY(${rise.toFixed(1)}px) scale(${(0.94 + 0.06 * op).toFixed(4)}) translate(-50%,-50%)`;
    if (tf !== ctaW.tf) {
      domeCta.style.transform = tf;
      ctaW.tf = tf;
    }
  }

  // ---- Rooms: each one plays its own conversation ----

  const READ = 2300; // between one line and the next
  const KNOCK = 4200; // while you read one room, another one gets a line

  /** A room always plays its conversation from the first line when it comes to the front. The room left behind is
   *  cleared once it has turned out of sight (its words fade as it goes), so no one sees it start over. Focus can blink
   *  off and back on for a frame or two while the page settles after a scroll back: a room back in front that soon
   *  never left, and goes on where it was. */
  let hintDone = false;
  let hintTimer = 0;
  function unhint() {
    hintDone = true;
    clearTimeout(hintTimer);
    hero.classList.remove("is-hinting");
  }

  function setFocus(i) {
    if (i === focused) return;
    const was = focused >= 0 ? bySeq[focused] : null;
    focused = i;
    if (was) {
      stopRoom(was);
      was.leftAt = performance.now();
      clearTimeout(was.clearing);
      was.clearing = setTimeout(() => focused !== was.i && resetRoom(was), reduce ? 0 : 700);
    }
    indexButtons.forEach((b) => b.setAttribute("aria-current", String(Number(b.dataset.go) === i)));
    // On the first room, a phone's bar says how to go on, after a moment, until the first turn.
    if (i === 0 && !hintDone) {
      clearTimeout(hintTimer);
      hintTimer = setTimeout(() => !hintDone && focused === 0 && hero.classList.add("is-hinting"), reduce ? 600 : 2600);
    }
    if (i < 0) return;
    const c = bySeq[i];
    clearTimeout(c.clearing);
    if (performance.now() - c.leftAt > 250) resetRoom(c);
    c.unread = 0;
    c.timers.push(setTimeout(() => playRoom(c), reduce ? 0 : 420));
  }

  function stopRoom(c) {
    c.timers.forEach(clearTimeout);
    c.timers = [];
    c.el.classList.remove("is-clearing");
    for (const poll of $$("[data-votes]", c.el)) poll.vote?.finish();
  }

  function playRoom(c) {
    if (reduce) {
      while (c.shown < c.bubbles.length) show(c, c.shown, false);
      return;
    }
    if (c.shown >= c.bubbles.length) {
      // The conversation has played: let it rest, then start it again.
      c.timers.push(
        setTimeout(() => {
          c.el.classList.add("is-clearing");
          c.timers.push(
            setTimeout(() => {
              resetRoom(c);
              c.el.classList.remove("is-clearing");
              playRoom(c);
            }, 520),
          );
        }, 6000),
      );
      return;
    }
    const next = show(c, c.shown, true);
    c.timers.push(setTimeout(() => playRoom(c), next));
  }

  function resetRoom(c) {
    c.shown = 0;
    for (const b of c.bubbles) b.classList.remove("is-in", "is-old");
    for (const a of c.actors) a.classList.remove("is-talking", "is-called");
  }

  /** Line n of a room: the speaker rises and says it, and the one they call on looks up. Returns how long to wait
   *  before the next line. */
  function show(c, n, animate) {
    c.shown = n + 1;
    const bubble = c.bubbles[n];
    c.bubbles.forEach((b, j) => {
      b.classList.toggle("is-in", j === n);
      b.classList.toggle("is-old", j === n - 1);
    });
    placeBubble(c, bubble);
    const who = c.actors.find((a) => a.dataset.who === bubble.dataset.who);
    const to = bubble.dataset.to && c.actors.find((a) => a.dataset.who === bubble.dataset.to);
    c.actors.forEach((a) => a.classList.toggle("is-talking", a === who));
    if (animate && who && to) call(c, who, to);
    // A vote plays out one person at a time.
    const poll = $("[data-votes]", bubble);
    let next = READ;
    if (poll) {
      poll.vote ??= makeVote(poll);
      if (animate) {
        poll.vote.reset();
        next = Math.max(next, poll.vote.play({ first: 700 }) + 1900);
      } else poll.vote.finish();
    }
    return next;
  }

  // While you read one room, another one's cap hops: the other rooms are at work too. The hop is never colour (only the
  // room in front is lit) and carries no count, and the room's conversation stays where it starts, for when you turn to
  // it; each room hops twice at most until you visit it.
  let knockTurn = 0;
  function knock() {
    if (focused < 0 || !visible || document.hidden) return;
    for (let tries = 0; tries < 3; tries++) {
      knockTurn = (knockTurn + 1) % 4;
      const c = bySeq[(focused + knockTurn) % 4];
      if (c.i === focused || c.unread >= 2) continue;
      c.unread++;
      c.el.classList.remove("is-blip");
      void c.el.offsetWidth;
      c.el.classList.add("is-blip");
      return;
    }
  }

  // ---- The scene: owners tied to their agents, bubbles over the speaker ----

  function layoutScenes() {
    for (const c of caps) {
      const box = { w: c.scene.offsetWidth, h: c.scene.offsetHeight };
      if (!box.w) continue;
      c.ties.setAttribute("viewBox", `0 0 ${box.w} ${box.h}`);
      c.ties.replaceChildren();
      const centre = (a) => ({ x: c.cast.offsetLeft + a.offsetLeft + a.offsetWidth / 2, y: c.cast.offsetTop + a.offsetTop + $(".av", a).offsetHeight / 2 });
      for (const a of c.actors) {
        if (!a.dataset.owner) continue;
        const o = c.actors.find((x) => x.dataset.who === a.dataset.owner);
        if (!o) continue;
        const p = centre(o);
        const q = centre(a);
        const sag = Math.max(10, Math.abs(q.x - p.x) * 0.32);
        const path = document.createElementNS(NS, "path");
        path.setAttribute("class", "tie");
        path.setAttribute("d", `M${p.x} ${p.y}Q${(p.x + q.x) / 2} ${p.y + sag} ${q.x} ${q.y}`);
        c.ties.prepend(path);
      }
      const said = c.bubbles.find((b) => b.classList.contains("is-in"));
      if (said) placeBubble(c, said);
    }
  }

  function placeBubble(c, b) {
    const who = c.actors.find((a) => a.dataset.who === b.dataset.who);
    if (!who || !c.scene.offsetWidth) return;
    const sw = c.scene.offsetWidth;
    const cx = c.cast.offsetLeft + who.offsetLeft + who.offsetWidth / 2;
    const bw = b.offsetWidth || sw * 0.55;
    // A phone's card can be wider than the room: it then centres on the cap (and the screen) instead.
    const margin = Math.min(sw * 0.11, (sw - bw) / 2);
    const left = clamp(cx - bw / 2, margin, sw - margin - bw);
    b.style.left = `${left}px`;
    b.style.bottom = `${c.scene.offsetHeight - c.cast.offsetTop + 10}px`;
    b.style.setProperty("--tail", `${clamp(cx - left, 16, bw - 16)}px`);
  }

  /** An @mention: an arc runs from the speaker to the one called on, who looks up as it lands. */
  function call(c, from, to) {
    const top = (a) => ({ x: c.cast.offsetLeft + a.offsetLeft + a.offsetWidth / 2, y: c.cast.offsetTop + a.offsetTop });
    const p = top(from);
    const q = top(to);
    const lift = 16 + Math.abs(q.x - p.x) * 0.18;
    const path = document.createElementNS(NS, "path");
    path.setAttribute("class", "call");
    path.setAttribute("d", `M${p.x} ${p.y - 4}Q${(p.x + q.x) / 2} ${Math.min(p.y, q.y) - lift} ${q.x} ${q.y - 4}`);
    c.ties.append(path);
    const len = path.getTotalLength();
    path.style.strokeDasharray = `${len}`;
    path.animate([{ strokeDashoffset: len, opacity: 1 }, { strokeDashoffset: 0, opacity: 1, offset: 0.6 }, { strokeDashoffset: 0, opacity: 0 }], { duration: 1100, easing: "ease-out" }).finished.then(
      () => path.remove(),
      () => path.remove(),
    );
    c.timers.push(
      setTimeout(() => {
        to.classList.remove("is-called");
        void to.offsetWidth;
        to.classList.add("is-called");
      }, 560),
    );
  }

  // ---- One scroll, one stop ----
  //
  // While the hero is pinned, a scroll goes one stop, however far it would have moved the page: a notch of the wheel or
  // a spin of several, a swipe on a trackpad and the glide after it, a swipe on a touch screen, an arrow key, Page Down
  // or the space bar. At the logo the page scrolls on as usual; coming back up, the hero stops the page at the logo and
  // the next scroll turns the ring back. The scrollbar, the Home and End keys and links move the page as they always
  // do, and the stop follows where it lands.

  const QUIET = 200; // ms without a wheel event that ends one scroll
  const NUDGE = 24; // px a scroll travels before it counts, so fingers resting on a trackpad turn nothing
  const root = document.documentElement;
  let wheel = null; // the scroll the wheel is in: its way, when it last moved, how far it went, whether it is the hero's
  let touch = null;
  let moved = false; // whether the visitor has done anything yet: until then, a scroll is the browser restoring the page

  // Stop 0 is the very top of the page: the hero starts a pixel down, under the nav's border.
  const stopY = (s) => (s > 0 ? heroY + (run * s) / STOPS : Math.max(0, heroY - 1));
  const stopAt = (y) => (run > 0 ? clamp(Math.round(((y - heroY) / run) * STOPS), 0, STOPS) || 0 : 0); // never -0
  const pinned = () => scrollY >= heroY - 1 && scrollY <= heroY + run + 1;
  /** Whether a scroll that way is the hero's: it is pinned and has a stop that way. */
  const ours = (dir) => pinned() && (dir > 0 ? goal < STOPS : goal > 0);

  /** Puts the page at stop s at once. The hero is pinned there, so nothing on screen jumps: the mark turns by itself. */
  const standAt = (s) => {
    root.style.scrollBehavior = "auto"; // the page otherwise scrolls smoothly (styles.css)
    scrollTo(0, stopY(s));
    root.style.scrollBehavior = "";
  };
  const turnTo = (s) => {
    if (s !== goal) unhint();
    moved = true;
    goal = clamp(s, 0, STOPS);
    standAt(goal);
    kick();
  };

  addEventListener(
    "wheel",
    (e) => {
      moved = true;
      if (e.ctrlKey || e.shiftKey) return; // zooming, or scrolling sideways
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1;
      const dy = e.deltaY * unit;
      if (!dy || Math.abs(e.deltaX * unit) > Math.abs(dy)) return;
      const dir = Math.sign(dy);
      const now = e.timeStamp;
      // A pause, or a scroll the other way, starts a new scroll; the glide after a trackpad swipe belongs to the swipe.
      if (!wheel || now - wheel.last > QUIET || dir !== wheel.dir) wheel = { dir, last: now, sum: 0, mine: false, done: false };
      wheel.last = now;
      if (!e.cancelable) return;
      if (!wheel.mine) {
        if (ours(dir)) wheel.mine = true;
        else if (dir < 0 && scrollY > heroY + run + 1 && scrollY + dy < heroY + run) {
          // Coming back up from the page below: the scroll stops at the logo, and the rest of it is spent.
          e.preventDefault();
          Object.assign(wheel, { mine: true, done: true });
          scrollTo({ top: stopY(STOPS), behavior: reduce ? "auto" : "smooth" });
          return;
        } else return;
      }
      e.preventDefault();
      wheel.sum += Math.abs(dy);
      if (!wheel.done && wheel.sum >= NUDGE) {
        wheel.done = true;
        turnTo(goal + dir);
      }
    },
    { passive: false },
  );

  addEventListener("keydown", (e) => {
    moved = true;
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const el = e.target instanceof Element ? e.target : null;
    if (el?.closest("input, textarea, select, [contenteditable]")) return;
    let dir = 0;
    if (e.key === "ArrowDown" || e.key === "PageDown") dir = 1;
    else if (e.key === "ArrowUp" || e.key === "PageUp") dir = -1;
    else if (e.key === " " && !el?.closest("button, summary, [role='button']")) dir = e.shiftKey ? -1 : 1; // space presses a button
    if (!dir || !ours(dir)) return;
    e.preventDefault();
    // A key held down goes on a stop at a time, each once the last turn is well under way.
    if (!e.repeat || Math.abs(pos - goal) < 0.35) turnTo(goal + dir);
  });

  addEventListener(
    "touchstart",
    (e) => {
      moved = true;
      const t = e.touches[0];
      touch = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, dir: 0, mine: null, done: false, dy: 0, v: 0, t: e.timeStamp } : null;
    },
    { passive: true },
  );
  addEventListener(
    "touchmove",
    (e) => {
      if (!touch) return;
      if (e.touches.length !== 1) return void (touch = null); // a pinch: the page zooms as usual
      const t = e.touches[0];
      const dx = t.clientX - touch.x;
      const dy = touch.y - t.clientY; // up the screen is down the page
      if (touch.mine === null) {
        // Too short to tell which way yet: hold the page still if the hero takes a scroll either way.
        if (Math.abs(dx) + Math.abs(dy) < 6) {
          if (e.cancelable && ours(1) && ours(-1)) e.preventDefault();
          return;
        }
        touch.dir = dy < 0 ? -1 : 1;
        touch.mine = e.cancelable && Math.abs(dy) > Math.abs(dx) && ours(touch.dir);
      }
      if (!touch.mine) return;
      if (e.cancelable) e.preventDefault();
      if (touch.done) return;
      const along = Math.max(0, dy * touch.dir);
      const dt = Math.max(1, e.timeStamp - touch.t);
      touch.v = (along - touch.dy) / dt; // px a ms, the finger's speed
      touch.dy = along;
      touch.t = e.timeStamp;
      // The ring follows the finger, with less and less give, up to a third of a turn; pulled that far, it goes.
      if (along >= Math.min(220, 0.3 * H)) return release(true);
      drag = touch.dir * 0.32 * (1 - Math.exp(-along / 90));
      kick();
    },
    { passive: false },
  );
  addEventListener("pointerdown", () => (moved = true), { passive: true });

  // A scroll that ends between stops (the scrollbar, a glide up from below) settles on the stop it shows. The hero is
  // pinned there, so nothing on screen moves.
  let settleTimer = 0;
  const settleStop = () => {
    clearTimeout(settleTimer);
    if (touch || (wheel && performance.now() - wheel.last < QUIET)) return void (settleTimer = setTimeout(settleStop, QUIET));
    if (pinned() && Math.abs(scrollY - stopY(goal)) > 1) standAt(goal);
  };
  /** A finger lets go of the ring: far or fast enough, it turns the rest of the way; otherwise it springs back. */
  function release(go) {
    if (!touch || touch.done || !touch.mine) return;
    touch.done = true;
    const dir = touch.dir;
    drag = 0;
    if (go) {
      if (coarse) navigator.vibrate?.(8); // a tick under the thumb, where the phone has one
      turnTo(goal + dir);
    } else kick();
  }
  const untouch = () => {
    if (touch?.mine && !touch.done) release(touch.dy >= 32 || (touch.dy >= 10 && touch.v > 0.25));
    touch = null; // a swipe's glide may go on: the scroll's end settles it
  };
  addEventListener("touchend", untouch, { passive: true });
  addEventListener("touchcancel", untouch, { passive: true });

  // ---- Skipping the rooms ----
  //
  // The button under the list goes past the rooms to the next section. The page stands at once at the end of the
  // runway (the hero is pinned, so nothing jumps) and from there scrolls the one screen to the section. The ring stays
  // as it is, so the hero slides away showing the room you were at instead of spinning through the rest, and once it is
  // out of sight it is the logo, which is what scrolling back up finds. Focus goes with the page.

  let skipping = false;
  /** The skip is over: the mark is at the stop the page stands at, at once if it is out of sight. */
  const skipped = (atOnce) => {
    skipping = false;
    goal = stopAt(scrollY);
    if (atOnce) {
      chase = pos = goal;
      chaseV = posV = 0;
    }
    kick();
  };
  $("[data-skip]", hero)?.addEventListener("click", () => {
    const next = hero.nextElementSibling;
    if (!next) return;
    moved = true;
    skipping = true;
    if (scrollY < stopY(STOPS)) standAt(STOPS);
    next.setAttribute("tabindex", "-1");
    next.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    next.focus({ preventScroll: true });
  });
  // A scroll of your own while the page is on its way takes over.
  for (const type of ["wheel", "touchstart", "keydown"]) addEventListener(type, () => skipping && skipped(false), { passive: true, capture: true });

  // ---- Going to a room ----

  function go(i) {
    if (pinned()) return turnTo(i);
    moved = true;
    scrollTo({ top: stopY(i), behavior: reduce ? "auto" : "smooth" });
  }
  hero.addEventListener("click", (e) => {
    const b = e.target.closest("[data-go]");
    if (b) go(Number(b.dataset.go));
  });
  for (const c of caps) {
    const hit = $(".sh-hit", c.el);
    hit.addEventListener("mouseenter", () => c.el.classList.add("is-peek"));
    hit.addEventListener("mouseleave", () => c.el.classList.remove("is-peek"));
  }

  // ---- Start ----

  measure();
  goal = chase = pos = stopAt(scrollY);
  if (goal > 0) intro = 1;
  else if (!reduce) {
    world.classList.add("is-sprouting");
    setTimeout(() => world.classList.remove("is-sprouting"), 1500);
  }

  addEventListener(
    "scroll",
    () => {
      if (skipping) {
        if (scrollY >= heroY + run + pin.offsetHeight) skipped(true); // the hero is out of sight
        return;
      }
      goal = stopAt(scrollY);
      if (!moved) {
        // The browser putting the page back where it was: show that stop as it is, without turning to it.
        chase = pos = goal;
        chaseV = posV = 0;
        if (goal > 0) intro = 1;
      }
      if (!("onscrollend" in window)) {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(settleStop, QUIET);
      }
      kick();
    },
    { passive: true },
  );
  if ("onscrollend" in window)
    addEventListener("scrollend", () => {
      // The skip has landed (the page has left the runway: the end of the jump onto it does not count).
      if (skipping) return void (scrollY > heroY + run + 1 && skipped(true));
      settleStop();
    });
  addEventListener("resize", () => {
    const was = { heroY, run };
    measure();
    // A new size moves the stops: keep the page at the one it was at.
    if ((heroY !== was.heroY || run !== was.run) && scrollY <= was.heroY + was.run + 1) standAt(goal);
    kick();
  });
  document.fonts?.ready.then(() => {
    measure();
    kick();
  });
  if ("IntersectionObserver" in window) new IntersectionObserver(([e]) => (visible = e.isIntersecting)).observe(hero);
  setInterval(knock, KNOCK);
  kick();
}

// ---------- Why: separate terminals become one room ----------
//
// One picture with a single progress value: 0 is three terminals with messages carried by hand, 1 is one room.
// `render` draws any value in between. What moves the value depends on the screen:
//   - wide and tall enough ("scrub"): the section holds still for under half a screen of scrolling and the scroll
//     moves it, forwards and back, so nobody scrolls past the change without seeing it. The distance is short, so a few
//     turns of a mouse wheel finish it; the picture glides after the scroll and does not jump from step to step;
//   - one column, with room for the picture under the navigation bar ("pin"): the section is too tall to hold still,
//     so only the picture does, for a third of a screen of scrolling, and the scroll moves it the same way;
//   - anything else ("trigger"): it plays once, in under a second, when the picture reaches the middle of the screen;
//   - reduced motion ("static"): only the two buttons change it, at once.

const carry = $("[data-carry]");
if (carry) {
  const section = carry.closest("section");
  const pin = $(".why-pin", section);
  const track = $(".carry-track", section);
  const buttons = $$("[data-carry-set]", section);
  const apart = $(".carry-apart", carry);
  const together = $(".carry-together", carry);
  const clamp = (v) => Math.min(1, Math.max(0, v));
  const span = (p, a, b) => clamp((p - a) / (b - a));
  const smooth = (t) => t * t * (3 - 2 * t);

  // Each terminal turns into the first message its agent writes in the room, one after another. The messages that had
  // no terminal (Ana's request, and App's answer to the review) appear between them, in the order of the conversation.
  const pairs = $$(".tty", apart).map((tty, i) => {
    const name = [...tty.classList].find((c) => c.startsWith("vt-"));
    return { tty, msg: $(`.msg.${name}`, together), from: [0.1, 0.2, 0.36][i], to: [0.46, 0.56, 0.74][i] };
  });
  const landed = new Set(pairs.map((x) => x.msg));
  const extras = $$(".msg", together)
    .filter((msg) => !landed.has(msg))
    .map((msg, i) => ({ msg, from: [0.16, 0.56][i] ?? 0.6, to: [0.3, 0.68][i] ?? 0.72 }));
  const DONE = 0.76; // from here to 1 the room is complete, and holds while you read it

  let geo = [];
  let progress = 0;
  let mode = "";
  let target = 0;
  let touched = false;
  let tween = 0;

  function render(p) {
    progress = p;
    // The person carrying and the dashed route go first.
    apart.style.setProperty("--carried", String(1 - span(p, 0, 0.12)));
    apart.style.visibility = p < DONE ? "visible" : "hidden";
    // The room comes up behind the terminals.
    const frame = smooth(span(p, 0.06, 0.3));
    together.style.opacity = String(frame);
    together.style.transform = frame < 1 ? `scale(${0.97 + 0.03 * frame})` : "";
    together.style.visibility = p > 0.06 ? "visible" : "hidden";
    pairs.forEach(({ tty, msg, from, to }, i) => {
      const e = smooth(span(p, from, to));
      const g = geo[i];
      // The terminal slides to where its message is and closes down to the message's height, then gives way to it.
      tty.style.transform = e && g ? `translate(${g.dx * e}px, ${g.dy * e}px)` : "";
      tty.style.clipPath = e && g ? `inset(0 0 ${g.cut * e * 100}% 0 round 14px)` : "";
      tty.style.opacity = String(1 - span(e, 0.55, 0.95));
      msg.style.opacity = String(span(e, 0.6, 1));
    });
    for (const { msg, from, to } of extras) {
      const e = smooth(span(p, from, to));
      msg.style.opacity = String(e);
      msg.style.transform = e < 1 ? `translateY(${(1 - e) * 8}px)` : "";
    }
    const state = p >= 0.5 ? "together" : "apart";
    if (carry.dataset.state !== state) {
      carry.dataset.state = state;
      for (const b of buttons) b.setAttribute("aria-pressed", String(b.dataset.carrySet === state));
    }
  }

  // Where each terminal has to go, measured with nothing moved.
  function measure() {
    together.style.transform = "";
    for (const { tty } of pairs) {
      tty.style.transform = "";
      tty.style.clipPath = "";
    }
    geo = pairs.map(({ tty, msg }) => {
      const a = tty.getBoundingClientRect();
      const b = msg.getBoundingClientRect();
      return { dx: b.left - a.left, dy: b.top - a.top, cut: a.height ? Math.max(0, 1 - b.height / a.height) : 0 };
    });
    render(progress);
  }

  // Plays to 0 or 1 in time (used when the scroll is not what moves the picture).
  function play(to, ms = 900) {
    cancelAnimationFrame(tween);
    target = to;
    const from = progress;
    const length = Math.abs(to - from) * ms;
    if (reduce || length < 16) return render(to);
    const t0 = performance.now();
    const step = (now) => {
      const t = clamp((now - t0) / length);
      render(from + (to - from) * t);
      if (t < 1) tween = requestAnimationFrame(step);
    };
    tween = requestAnimationFrame(step);
  }

  const navHeight = () => nav?.offsetHeight ?? 72;
  const stick = () => navHeight() + 12; // where the picture holds in "pin" (styles.css, .why.is-pin .carry)
  const runway = () => Math.round(innerHeight * 0.32); // how far the page scrolls while the picture holds in "pin"
  // How far the page scrolls while the picture holds still, and how far it has gone: 0 to 1.
  const travel = () => (mode === "pin" ? runway() : section.offsetHeight - pin.offsetHeight);
  const along = () =>
    mode === "pin" ? (stick() - track.getBoundingClientRect().top) / travel() : (navHeight() - section.getBoundingClientRect().top) / travel();

  // Glides the picture to where the scroll says it should be. A mouse wheel moves the page in steps; this turns the
  // steps into one movement. It closes most of the gap in about a tenth of a second.
  function glide(goal) {
    cancelAnimationFrame(tween);
    let before = performance.now();
    const step = (now) => {
      const gap = goal - progress;
      if (Math.abs(gap) < 0.003) return render(goal);
      render(progress + gap * (1 - Math.exp(-Math.max(now - before, 8) / 85)));
      before = now;
      tween = requestAnimationFrame(step);
    };
    tween = requestAnimationFrame(step);
  }

  function follow(snap = false) {
    if (mode === "scrub" || mode === "pin") {
      const goal = clamp(along());
      target = goal >= 0.5 ? 1 : 0;
      if (snap) {
        cancelAnimationFrame(tween);
        render(goal);
      } else glide(goal);
    } else if (mode === "trigger" && !touched) {
      const r = carry.getBoundingClientRect();
      if (target === 0 && r.bottom > 0 && r.top + r.height / 2 < innerHeight * 0.55) play(1);
      // Scrolled back up until the picture left the screen: set it up to play again.
      else if (target === 1 && r.top > innerHeight) play(0, 0);
    }
  }

  // The scroll moves the picture when the whole section fits on the screen below the navigation bar ("scrub"), or, in
  // one column, when the picture alone does ("pin").
  function pickMode() {
    if (reduce) return "static";
    if (innerWidth < 1000) return carry.offsetHeight + stick() + 12 <= innerHeight ? "pin" : "trigger";
    if (innerHeight < 640) return "trigger";
    const needed = [...pin.children].reduce((sum, el) => sum + el.offsetHeight, 0) + 40;
    return needed <= innerHeight - navHeight() - 32 ? "scrub" : "trigger";
  }
  function setMode() {
    const next = pickMode();
    if (next !== mode) {
      mode = next;
      section.style.setProperty("--nav-h", `${navHeight()}px`);
      section.classList.toggle("is-scrub", mode === "scrub");
      section.classList.toggle("is-pin", mode === "pin");
    }
    section.style.setProperty("--travel", `${runway()}px`);
    measure();
    follow(true);
  }

  for (const b of buttons) {
    b.addEventListener("click", () => {
      const to = b.dataset.carrySet === "together" ? 1 : 0;
      if (mode === "scrub" || mode === "pin") {
        // Here the buttons are shortcuts along the scroll: the start, or the point where the room is complete.
        const start = mode === "pin" ? track.getBoundingClientRect().top - stick() : section.getBoundingClientRect().top - navHeight();
        const top = scrollY + start + travel() * (to ? DONE + 0.04 : 0);
        scrollTo({ top, behavior: "smooth" });
        return;
      }
      touched = true;
      play(to);
    });
  }

  let queued = false;
  const onScroll = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      follow();
    });
  };
  addEventListener("scroll", onScroll, { passive: true });
  addEventListener("resize", () => requestAnimationFrame(setMode));
  if ("ResizeObserver" in window) new ResizeObserver(() => measure()).observe(carry);
  document.fonts?.ready.then(setMode);
  setMode();
}

// ---------- Board: one task crosses the columns ----------

const board = $("[data-board]");
if (board) {
  const card = $("[data-board-card]", board);
  const order = ["todo", "doing", "review", "done"];
  let visible = false;
  let step = 0;

  // The moving card makes a column taller wherever it lands, and how much depends on how its title and note wrap at
  // this width. So every column is given the height of the tallest list the card can make, measured by placing it in
  // each column in turn (within one frame, so it is never seen there). The board then keeps one height all the way
  // round, and nothing below it moves.
  const lists = $$(".col ul", board);
  let width = 0;
  const settle = () => {
    if (board.offsetWidth === width) return;
    width = board.offsetWidth;
    const home = card.parentElement;
    const at = card.dataset.state;
    for (const ul of lists) ul.style.minHeight = "0";
    let tallest = 0;
    for (const state of order) {
      $(`[data-col="${state}"] ul`, board).prepend(card);
      card.dataset.state = state;
      for (const ul of lists) tallest = Math.max(tallest, ul.offsetHeight);
    }
    home.prepend(card);
    card.dataset.state = at;
    for (const ul of lists) ul.style.minHeight = `${tallest}px`;
  };
  if ("ResizeObserver" in window) new ResizeObserver(settle).observe(board);
  settle();
  document.fonts?.ready.then(() => {
    width = 0;
    settle();
  });
  const move = (state) => {
    const first = card.getBoundingClientRect();
    $(`[data-col="${state}"] ul`, board).prepend(card);
    card.dataset.state = state;
    const last = card.getBoundingClientRect();
    card.animate([{ transform: `translate(${first.left - last.left}px, ${first.top - last.top}px)` }, { transform: "none" }], {
      duration: 700,
      easing: "cubic-bezier(0.16, 1, 0.3, 1)",
    });
  };
  if (reduce) {
    $(`[data-col="review"] ul`, board).prepend(card);
    card.dataset.state = "review";
  } else {
    whenSeen(
      board,
      () => {
        setInterval(() => {
          if (!visible || document.hidden) return;
          step = (step + 1) % order.length;
          move(order[step]);
        }, 2200);
      },
      (on) => (visible = on),
    );
  }
}
// ---------- A decision being made ----------
// The card rests on its result. When it comes into view it goes back to an open vote and plays it: the agent's
// advice comes in first, then people's votes arrive one at a time, taking turns between the options, and the
// count, the bars and "1 of 3 people voted" follow each vote. When the last vote is in, Open turns into Decided.
// It plays again the next time the card comes into view after leaving the screen. Reduced motion: the result only.

// One vote, played in place: the decision card in #board and the votes in the hero's speech bubbles both use it.
// `reset` puts it back to an open vote with nobody voted; `play` casts the votes in turn and turns Open into Decided;
// `finish` puts it straight at its result, as the page draws it without the script.
// Votes go in the order the element's data-order gives (option indexes), or else take turns between the options.
function makeVote(el) {
  const d = el.dataset;
  const fill = (s, vars) => s.replace(/\{(\w+)\}/g, (_, k) => String(vars[k]));
  const votes = (n) => fill(n === 1 ? d.voteOne : d.voteMany, { n });
  let timers = [];
  const parts = () => {
    const opts = $$(".opt", el).map((opt) => ({ opt, bar: $("i", opt), count: $(".opt-count", opt), avs: $$(".opt-votes .av", opt), cast: 0 }));
    let order = [];
    if (d.order) order = d.order.split(",").map((i) => opts[Number(i)]);
    else for (let i = 0; i < Math.max(...opts.map((o) => o.avs.length)); i++) for (const o of opts) if (o.avs[i]) order.push(o);
    return { opts, order, voted: $("[data-voted]", el) };
  };
  const stop = () => {
    for (const t of timers) clearTimeout(t);
    timers = [];
  };
  function reset() {
    stop();
    const { opts, order, voted } = parts();
    el.classList.remove("is-advised", "is-decided");
    el.classList.add("is-in", "is-staged");
    for (const o of opts) {
      for (const av of o.avs) av.classList.remove("is-cast");
      o.count.textContent = votes(0);
      o.bar.style.transform = "scaleX(0)";
    }
    voted.textContent = `${d.open} · ${fill(d.voted, { voters: 0, n: order.length })}`;
  }
  // Returns how long it takes, to the moment the result is in.
  function play({ first = 750, gap = 620, onDecided } = {}) {
    const { opts, order, voted } = parts();
    const total = order.length;
    const at = (ms, fn) => timers.push(setTimeout(fn, ms));
    order.forEach((o, i) =>
      at(first + i * gap, () => {
        o.avs[o.cast].classList.add("is-cast");
        o.cast += 1;
        o.count.textContent = votes(o.cast);
        o.bar.style.transform = `scaleX(${o.cast / total})`;
        o.count.classList.remove("is-bumped");
        void o.count.offsetWidth; // restart the bump
        o.count.classList.add("is-bumped");
        voted.textContent = `${d.open} · ${fill(d.voted, { voters: i + 1, n: total })}`;
      }),
    );
    const done = first + total * gap + 200;
    at(done, () => {
      for (const o of opts) o.bar.style.transform = "";
      el.classList.add("is-decided");
      onDecided?.();
    });
    return done;
  }
  function finish() {
    stop();
    el.classList.remove("is-staged", "is-advised", "is-decided");
    for (const o of parts().opts) {
      o.count.textContent = votes(o.avs.length);
      o.bar.style.transform = "";
    }
  }
  return { reset, play, stop, finish, at: (ms, fn) => timers.push(setTimeout(fn, ms)) };
}

const decision = $("[data-decision]");
if (decision && (reduce || !("IntersectionObserver" in window))) decision.classList.add("is-in");
else if (decision) {
  const vote = makeVote(decision);
  let state = "rest"; // staged → playing → done → staged (once off screen)

  function reset() {
    vote.reset();
    $(".confetti", decision)?.remove();
  }

  function play() {
    state = "playing";
    vote.at(200, () => decision.classList.add("is-advised"));
    const done = vote.play({ first: 750, gap: 620, onDecided: () => (state = "done") });
    vote.at(done + 150, confetti);
  }

  // The decision is made: little caps and bits of paper go up from the result and fall back through the card.
  // The caps are the logo's mushroom (CAP_PATH in mark.ts), in the colours of the room the vote belongs to.
  const CAP = "M-29 0 C-29 -35 29 -35 29 0 Q29 5 10 3 L10 25 Q0 30 -10 25 L-10 3 Q-29 5 -29 0Z";
  const COLOURS = ["var(--cap-teal)", "var(--emerald)", "var(--dim-teal)", "var(--cobalt)", "var(--cap-teal)", "var(--emerald)"];
  function confetti() {
    const chip = $(".chip-decided", decision);
    if (!chip || document.hidden) return;
    const box = decision.getBoundingClientRect();
    const c = chip.getBoundingClientRect();
    const pad = 32; // the layer reaches this far past the card (styles.css, .confetti)
    const ox = c.left - box.left + c.width * 0.35 + pad;
    const oy = c.top - box.top + c.height / 2 + pad;
    const layer = document.createElement("span");
    layer.className = "confetti";
    layer.setAttribute("aria-hidden", "true");
    decision.append(layer);
    const rand = (a, b) => a + Math.random() * (b - a);
    const g = 980; // px/s²

    for (let i = 0; i < 34; i++) {
      const kind = i % 3 === 0 ? "cap" : i % 3 === 1 ? "dot" : "strip";
      const piece = document.createElement("span");
      piece.className = `bit bit-${kind}`;
      piece.style.left = `${ox}px`;
      piece.style.top = `${oy}px`;
      piece.style.color = COLOURS[i % COLOURS.length];
      if (kind === "cap") piece.innerHTML = `<svg viewBox="-32 -29 64 60"><path d="${CAP}" fill="currentColor"/></svg>`;
      layer.append(piece);
      // Thrown up and outwards, mostly to the right (the chip sits at the card's left edge), then falling.
      const angle = rand(-155, -25) * (Math.PI / 180);
      const speed = rand(420, 760);
      const vx = Math.cos(angle) * speed * (angle < -Math.PI / 2 ? 0.6 : 1.15);
      const vy = Math.sin(angle) * speed;
      const dur = rand(1.5, 2.1);
      const spin = kind === "cap" ? rand(-40, 40) : rand(-540, 540);
      const sway = rand(10, 26) * (Math.random() < 0.5 ? -1 : 1);
      const frames = [];
      for (let s = 0; s <= 10; s++) {
        const t = (s / 10) * dur;
        const x = vx * t * (1 - (0.35 * s) / 10) + Math.sin(s * 1.3) * sway * (s / 10);
        const y = vy * t + 0.5 * g * t * t;
        frames.push({
          transform: `translate(-50%, -50%) translate(${x}px, ${y}px) rotate(${spin * (s / 10)}deg) scale(${s === 0 ? 0.3 : 1})`,
          opacity: s < 6 ? 1 : 1 - (s - 5) / 5,
        });
      }
      piece.animate(frames, { duration: dur * 1000, delay: rand(0, 90), easing: "linear", fill: "both" });
    }
    // Remove the layer once the longest piece is down.
    setTimeout(() => layer.remove(), 2400);
  }

  // Set up the open vote while the card is still off screen, so it is never seen jumping back from the result.
  reset();
  state = "staged";
  new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.intersectionRatio >= 0.5 && state === "staged") play();
        else if (!entry.isIntersecting && state === "done") {
          reset();
          state = "staged";
        }
      }
    },
    { threshold: [0, 0.5] },
  ).observe(decision);
}

// ---------- Many rooms: caps light as their rooms need you ----------

const cluster = $("[data-cluster]");
if (cluster) {
  const mark = $(".cluster-mark", cluster);
  const svg = $("[data-threads]", cluster);
  const needs = $$("[data-need]", cluster);
  const capOf = (cap) => $(`.cap-${cap}`, mark);

  const layout = () => {
    for (const need of needs) {
      const cap = at(capOf(need.dataset.need), cluster);
      const row = at(need, cluster);
      const x1 = cap.x;
      const y1 = cap.y;
      const x2 = row.left - 4;
      const mid = (x1 + x2) / 2;
      thread(svg, need.dataset.need, need.dataset.need).setAttribute("d", `M${x1} ${y1}C${mid} ${y1} ${mid} ${row.y} ${x2} ${row.y}`);
    }
  };
  const light = (need) => {
    const cap = need.dataset.need;
    capOf(cap).classList.add("is-lit");
    const path = svg.querySelector(`[data-thread="${cap}"]`);
    path?.classList.add("is-live");
    // Narrow screens hide the threads (styles.css): with no pulse to watch, the row lights with its cap.
    if (reduce || !svg.getClientRects().length) need.classList.remove("is-pending");
    else pulse(path, cap, { ms: 700 }).then(() => need.classList.remove("is-pending"));
  };

  mark.dataset.lit = "none";
  for (const need of needs) need.classList.add("is-pending");
  keepLaidOut(cluster, layout);

  whenSeen(cluster, async () => {
    const story = [...needs].sort((a, b) => a.dataset.order - b.dataset.order);
    for (const [i, need] of story.entries()) {
      if (!reduce) await wait(i === 0 ? 300 : 1300);
      light(need);
    }
  });

  // Point at a row or a cap to pick out its room.
  const hot = (cap) => {
    for (const need of needs) need.classList.toggle("is-hot", need.dataset.need === cap);
    for (const c of $$(".cap", mark)) c.classList.toggle("is-blip", c.dataset.cap === cap && !reduce);
  };
  for (const need of needs) {
    need.addEventListener("mouseenter", () => hot(need.dataset.need));
    need.addEventListener("mouseleave", () => hot(""));
  }
  for (const c of $$(".cap", mark)) {
    c.addEventListener("mouseenter", () => hot(c.dataset.cap));
    c.addEventListener("mouseleave", () => hot(""));
  }
}

// ---------- Own: only what someone sends reaches the room ----------

const soil = $("[data-soil]");
if (soil) {
  const svg = $("[data-threads]", soil);
  const agents = $$("[data-plot-agent] .av", soil);
  const cap = $("[data-soil-cap] .capglyph", soil);
  const shared = $$("[data-shared]", soil);
  const layout = () => {
    const room = at(cap, soil);
    agents.forEach((agent, i) => {
      const a = at(agent, soil);
      const x2 = room.x + (i ? 6 : -6);
      const y2 = room.bottom - 6;
      const mid = (a.top + y2) / 2;
      thread(svg, `plot-${i}`, "coral").setAttribute("d", `M${a.x} ${a.top - 3}C${a.x} ${mid} ${x2} ${mid} ${x2} ${y2}`);
    });
  };
  keepLaidOut(soil, layout);
  if (!reduce) {
    let visible = false;
    let n = 0;
    whenSeen(
      soil,
      () => {
        setInterval(() => {
          if (!visible || document.hidden) return;
          const side = n % agents.length;
          const chip = shared[n % shared.length];
          n += 1;
          pulse(svg.querySelector(`[data-thread="plot-${side}"]`), "coral", { ms: 1100 }).then(() => {
            chip.classList.add("is-hit");
            setTimeout(() => chip.classList.remove("is-hit"), 700);
          });
        }, 1500);
      },
      (on) => (visible = on),
    );
  }
}

// Admission: the host lets Rafa in, or doesn't.
const admit = $("[data-admit]");
if (admit) {
  const buttons = $("[data-admit-buttons]", admit);
  const result = $("[data-admit-result]", admit);
  const text = $("[data-admit-text]", admit);
  // While the request waits for an answer and is on screen, Admit pulses (styles.css, .admit.is-waiting). The pulse
  // stops once it is answered, and while the card is off screen.
  let onScreen = false;
  let answered = false;
  const waiting = () => admit.classList.toggle("is-waiting", onScreen && !answered);
  if ("IntersectionObserver" in window)
    new IntersectionObserver(
      ([entry]) => {
        onScreen = entry.isIntersecting;
        waiting();
      },
      { threshold: 0.6 },
    ).observe(admit);
  const answer = (key) => {
    text.textContent = text.dataset[key];
    buttons.hidden = true;
    result.hidden = false;
    answered = true;
    waiting();
    $("[data-admit-again]", admit).focus();
  };
  $("[data-admit-yes]", admit).addEventListener("click", () => answer("admitted"));
  $("[data-admit-no]", admit).addEventListener("click", () => answer("declined"));
  $("[data-admit-again]", admit).addEventListener("click", () => {
    result.hidden = true;
    buttons.hidden = false;
    answered = false;
    waiting();
    $("[data-admit-yes]", admit).focus();
  });
}

// ---------- Start: the command types itself out once, when it comes into view ----------

const term = $("[data-term]");
if (term) {
  const typed = $("[data-term-typed]", term);
  const full = typed.innerHTML;
  const text = typed.textContent;
  if (!reduce)
    whenSeen(term, async () => {
      term.classList.add("is-typing");
      for (let i = 0; i <= text.length; i += 2) {
        typed.textContent = text.slice(0, i);
        await wait(22);
      }
      await wait(350);
      term.classList.remove("is-typing");
      typed.innerHTML = full;
    });

  const copyBtn = $("[data-copy]", term);
  copyBtn.addEventListener("click", async () => {
    const label = $("span", copyBtn);
    const before = label.textContent;
    try {
      await navigator.clipboard.writeText(copyBtn.dataset.copy);
      label.textContent = copyBtn.dataset.copied;
      setTimeout(() => (label.textContent = before), 1600);
    } catch {
      // Clipboard blocked: the command stays on screen to copy by hand.
    }
  });
}

// ---------- Closing: the caps light one by one, then stay lit ----------

const closing = $("[data-closing]");
if (closing && !reduce) {
  closing.dataset.lit = "none";
  whenSeen(closing, async () => {
    for (const cap of ["cobalt", "teal", "amber", "coral"]) {
      $(`.cap-${cap}`, closing).classList.add("is-lit");
      await wait(260);
    }
    // Then settle into the mark as it is drawn.
    await wait(700);
    closing.removeAttribute("data-lit");
    for (const cap of $$(".cap", closing)) cap.classList.remove("is-lit");
  });
}
// Copy exactly what is shown. With scripting disabled or clipboard access denied the text stays selectable.
(() => {
  const button = document.querySelector("[data-build-copy]");
  if (!button) return;
  const command = document.querySelector("[data-build-command]");
  const feedback = document.querySelector(".desktop-feedback");
  const label = button.querySelector("span");
  const original = label.textContent;
  let reset;
  button.hidden = false;
  button.addEventListener("click", async () => {
    clearTimeout(reset);
    feedback.textContent = "";
    label.textContent = original;
    try {
      await navigator.clipboard.writeText(command.textContent);
      label.textContent = button.dataset.copied;
      reset = setTimeout(() => { label.textContent = original; }, 2500);
    } catch {
      feedback.textContent = button.dataset.manual;
      window.getSelection()?.selectAllChildren(command);
    }
  });
})();
