// meshrooms.ai v2: the mark at work. Everything on the page reads without this file; it adds switching and motion.
// One grammar throughout: a cap is a room, a thread is a link between devices, a pulse is something shared.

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
// Bundle 0 is the SSR default. Bundles 1 and 2 live in inert <template> tags so hero rooms,
// the #board decision card, and #rooms "Needs you" stay 100% synced without duplicating templates.

{
  const bundleIds = [0, ...new Set($$("template[data-bundle]").map((t) => Number(t.dataset.bundle)))];
  const raw = new URLSearchParams(location.search).get("bundle");
  const forced = raw !== null && /^\d+$/.test(raw) ? Number(raw) : -1;
  const picked = bundleIds.includes(forced) ? forced : bundleIds[Math.floor(Math.random() * bundleIds.length)];
  document.documentElement.dataset.bundle = String(picked);
  if (picked > 0) {
    for (const cap of ["coral", "teal"]) {
      const tpl = $(`template[data-bundle="${picked}"][data-slot="${cap}-pane"]`);
      const tab = $(`[data-room-tab][data-cap="${cap}"]`);
      const pane = $(`[data-room-pane][data-cap="${cap}"]`);
      if (tpl && tab && pane) {
        tab.dataset.roomTab = tpl.dataset.roomId;
        tab.dataset.unread = tpl.dataset.unread;
        $(".rail-name", tab).textContent = tpl.dataset.roomName;
        $("[data-count]", tab).textContent = tpl.dataset.unread;
        pane.replaceWith(tpl.content.cloneNode(true));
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

// ---------- Hero: the mark switches rooms ----------
//
// One sequence, start to finish:
//   1. The caps come up in the logo's colours (CSS, so nothing waits for this file).
//   2. A thread runs from the stem to each room in the list. As it lands, that room shows what is waiting in it.
//   3. The first room opens and its messages arrive. Nothing moves on the threads for this.
//   4. A message lands in another room: its cap flashes, one pulse runs from the cap down its thread to the room, and
//      the room's count goes up when the pulse gets there. Pulses only ever run this way.
//   5. The view follows it there. Steps 3 to 5 repeat until someone picks a room themselves.

const stage = $("[data-stage]");
if (stage) {
  const tabs = $$("[data-room-tab]", stage);
  const panes = $$("[data-room-pane]", stage);
  const svg = $("[data-threads]", stage);
  const frame = $(".stage-frame", stage);
  const root = $(".mark-root", stage);
  const pill = $("[data-rail-pill]", stage);
  const capOf = (tab) => $(`.stage-mark .cap-${tab.dataset.cap}`, stage);
  const threadOf = (tab) => svg.querySelector(`[data-thread="${tab.dataset.roomTab}"]`);
  const countOf = (tab) => Number($("[data-count]", tab).textContent);

  const ASIDE = 1800; // into a room's turn, the room after the next one gets a message
  const KNOCK = 3300; // then the next room does
  const DWELL = 6500; // the shortest turn a room gets; a room stays until its conversation has played (see `show`)
  const READ = 1900; // between one message and the next
  const VOTE_FIRST = 850; // a vote in a message: to its first vote
  const VOTE_GAP = 650; // and between votes
  const EASE = "cubic-bezier(0.16, 1, 0.3, 1)";

  let current = tabs[0];
  let timers = [];

  // Four threads leave the stem, run down the rail's gutter and turn into their rooms. The first room's thread is the
  // innermost at every bend, so none of them cross.
  const layout = () => {
    const f = at(frame, stage);
    const stem = at(root, stage);
    const r = 6;
    tabs.forEach((tab, i) => {
      const glyph = at($(".capglyph", tab), stage);
      const inner = tabs.length - 1 - i;
      const sx = stem.x + (inner - 1.5) * 4;
      const gx = f.left + 12 + inner * 4;
      const by = f.top + 16 + inner * 4;
      const ty = glyph.y;
      const tx = glyph.left - 5;
      const d = `M${sx} ${f.top + 1}V${by - r}Q${sx} ${by} ${sx - r} ${by}H${gx + r}Q${gx} ${by} ${gx} ${by + r}V${ty - r}Q${gx} ${ty} ${gx + r} ${ty}H${tx}`;
      thread(svg, tab.dataset.roomTab, tab.dataset.cap).setAttribute("d", d);
    });
    markLive();
    movePill();
  };
  const markLive = () => {
    for (const tab of tabs) {
      const path = threadOf(tab);
      path?.classList.toggle("is-live", tab === current || tab.classList.contains("has-unread"));
      path?.classList.toggle("is-open", tab === current);
    }
  };
  // The open room's highlight is one piece that slides to the row (or, on a phone, along the strip).
  const movePill = () => {
    if (!pill) return;
    pill.style.transform = `translate(${current.offsetLeft}px, ${current.offsetTop}px)`;
    pill.style.width = `${current.offsetWidth}px`;
    pill.style.height = `${current.offsetHeight}px`;
  };

  const setUnread = (tab, n) => {
    $("[data-count]", tab).textContent = String(n);
    $(".rail-count", tab).hidden = n === 0;
    tab.classList.toggle("has-unread", n > 0);
    markLive();
  };

  function show(tab) {
    const from = current;
    current = tab;
    timers.forEach(clearTimeout);
    timers = [];
    stage.dataset.lit = tab.dataset.cap;
    capOf(tab).classList.remove("is-peek");
    for (const t of tabs) {
      const on = t === tab;
      t.classList.toggle("is-active", on);
      t.setAttribute("aria-pressed", String(on));
    }
    setUnread(tab, 0);
    movePill();
    // On a phone the rooms are a strip that scrolls sideways: keep the open one in sight.
    const strip = tab.closest("ul");
    if (strip.scrollWidth > strip.clientWidth) strip.scrollTo({ left: tab.offsetLeft - 12, behavior: reduce ? "auto" : "smooth" });
    for (const pane of panes) {
      const on = pane.dataset.roomPane === tab.dataset.roomTab;
      const msgs = $$(".msg", pane);
      const feed = $(".msgs", pane);
      const polls = $$("[data-votes]", pane).map((el) => (el.vote ??= makeVote(el)));
      pane.hidden = !on;
      pane.classList.remove("is-swap");
      for (const poll of polls) poll.stop();
      if (!on) continue;
      feed.scrollTop = 0;
      if (reduce) {
        for (const msg of msgs) msg.classList.add("is-in");
        continue;
      }
      for (const msg of msgs) msg.classList.remove("is-in");
      for (const poll of polls) poll.reset();
      void pane.offsetWidth;
      if (from !== tab) pane.classList.add("is-swap");
      // The open room's messages arrive quietly. A pulse on a thread means one thing only: something landed in a room
      // you are not looking at.
      // Each room plays one piece of work: each message gets time to be read, the feed follows it down, and a vote in a
      // message plays before the conversation goes on.
      let t = 300;
      for (const msg of msgs) {
        const el = $("[data-votes]", msg);
        timers.push(
          setTimeout(() => {
            msg.classList.add("is-in");
            follow(feed, msg);
            if (el) el.vote.play({ first: VOTE_FIRST, gap: VOTE_GAP, onDecided: () => follow(feed, msg) });
          }, t),
        );
        t += el ? VOTE_FIRST + el.dataset.order.split(",").length * VOTE_GAP + 200 + 1400 : READ;
      }
      tab.dwell = Math.max(DWELL, t + 3000);
    }
  }

  // Scrolls the feed just far enough to show the whole of a message that has arrived below the fold.
  const follow = (feed, msg) => {
    const bottom = msg.offsetTop + msg.offsetHeight + 18 - feed.clientHeight;
    if (bottom > feed.scrollTop) feed.scrollTo({ top: bottom, behavior: "smooth" });
  };

  // While you look at one room, a message lands in another: its cap flashes, the pulse runs down its thread, and its
  // count goes up when the pulse gets there.
  const knock = (tab) => {
    if (tab === current) return;
    blip(capOf(tab));
    pulse(threadOf(tab), tab.dataset.cap, { ms: 620 }).then(() => {
      if (tab === current) return;
      setUnread(tab, Math.min(9, countOf(tab) + 1));
      tab.classList.remove("is-pinged");
      void tab.offsetWidth;
      tab.classList.add("is-pinged");
    });
  };

  // The tour: rooms take turns. During a turn, messages land in the two rooms that come next, so the list always shows
  // work waiting somewhere else, and the view moves to the room that was called last. It waits while the pointer or
  // focus is on the stage, and while the stage is off screen.
  let touring = !reduce && tabs.length > 1;
  let opened = reduce; // the opening waits until the stage is in view (on a phone it is below the fold)
  let paused = false;
  let visible = true;
  let elapsed = -500; // the first turn starts when the opening has played
  const next = (by = 1) => tabs[(tabs.indexOf(current) + by) % tabs.length];
  const pick = (tab) => {
    touring = false;
    elapsed = 0;
    show(tab);
  };
  if (!reduce && tabs.length > 1) {
    setInterval(() => {
      if (!opened || document.hidden || paused || !visible) return;
      elapsed += 100;
      if (touring) {
        if (elapsed === ASIDE) knock(next(2));
        if (elapsed === KNOCK) knock(next());
        if (elapsed < (current.dwell ?? DWELL)) return;
        elapsed = 0;
        show(next());
        return;
      }
      // Someone picked a room. The others keep working: now and then one of them gets a message, up to a few each.
      if (elapsed < 3600) return;
      elapsed = 0;
      const quiet = tabs.filter((t) => t !== current && countOf(t) < 3);
      if (quiet.length) knock(quiet[Math.floor(Math.random() * quiet.length)]);
    }, 100);
    stage.addEventListener("mouseenter", () => (paused = touring));
    stage.addEventListener("mouseleave", () => (paused = touring && stage.contains(document.activeElement)));
    stage.addEventListener("focusin", () => (paused = touring));
    stage.addEventListener("focusout", (e) => (paused = touring && (stage.contains(e.relatedTarget) || stage.matches(":hover"))));
    if ("IntersectionObserver" in window) new IntersectionObserver(([entry]) => (visible = entry.isIntersecting), { threshold: 0.2 }).observe(stage);
  }

  for (const tab of tabs) {
    const cap = capOf(tab);
    tab.addEventListener("click", () => {
      paused = false;
      pick(tab);
    });
    cap.addEventListener("click", () => {
      paused = false;
      pick(tab);
    });
    // A room in the list and its cap in the mark point at each other.
    tab.addEventListener("mouseenter", () => tab !== current && cap.classList.add("is-peek"));
    tab.addEventListener("mouseleave", () => cap.classList.remove("is-peek"));
    cap.addEventListener("mouseenter", () => {
      if (tab === current) return;
      tab.classList.add("is-hot");
      cap.classList.add("is-peek");
    });
    cap.addEventListener("mouseleave", () => {
      tab.classList.remove("is-hot");
      cap.classList.remove("is-peek");
    });
  }

  keepLaidOut(stage, layout);
  requestAnimationFrame(() => pill?.classList.add("is-ready"));

  if (reduce) {
    for (const tab of tabs) setUnread(tab, tab === current ? 0 : Number(tab.dataset.unread));
    stage.classList.add("is-open");
    show(current);
  } else {
    // The opening, once the stage is in view: on a phone it sits below the headline, and nothing should play out
    // before anyone is looking. The caps wait on their first frame until then (styles.css, .stage:not(.is-seen)).
    // Threads leave the stem while the caps are still coming up, and each room's count appears as its thread
    // arrives. The first room opens as the last thread lands.
    // "In view" means the room's conversation has reached the middle of the screen: on a phone the mark and the room
    // strip peek above the fold at load, but the messages are still below it.
    const room = $(".room", stage);
    if (!("IntersectionObserver" in window)) opening();
    else {
      const io = new IntersectionObserver(
        ([entry]) => {
          if (!entry.isIntersecting) return;
          io.disconnect();
          opening();
        },
        { rootMargin: "0px 0px -50% 0px" },
      );
      io.observe(room);
    }
  }

  function opening() {
    opened = true;
    stage.classList.add("is-seen");
    tabs.forEach((tab, i) => {
      const path = threadOf(tab);
      const length = path.getTotalLength() + 40;
      const delay = 260 + i * 70;
      path.style.strokeDasharray = String(length);
      path.animate([{ strokeDashoffset: length }, { strokeDashoffset: 0 }], { duration: 480, delay, easing: EASE, fill: "backwards" }).finished.then(
        () => (path.style.strokeDasharray = ""),
        () => (path.style.strokeDasharray = ""),
      );
      setTimeout(() => tab !== current && setUnread(tab, Number(tab.dataset.unread)), delay + 400);
    });
    setTimeout(() => show(current), 560);
    setTimeout(() => stage.classList.add("is-open"), 1500);
  }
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

// One vote, played in place: the decision card in #board and the votes inside messages in the hero both use it.
// `reset` puts it back to an open vote with nobody voted; `play` casts the votes in turn and turns Open into Decided.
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
  return { reset, play, stop, at: (ms, fn) => timers.push(setTimeout(fn, ms)) };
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
      thread(svg, `plot-${i}`, "amber").setAttribute("d", `M${a.x} ${a.top - 3}C${a.x} ${mid} ${x2} ${mid} ${x2} ${y2}`);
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
          pulse(svg.querySelector(`[data-thread="plot-${side}"]`), "amber", { ms: 1100 }).then(() => {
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
