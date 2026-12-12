// meshrooms.ai: nav, reveal on scroll, the example rooms and the connect demo.
// Everything is readable without it; this only adds motion and switching.

document.documentElement.classList.add("js");

const nav = document.querySelector("[data-nav]");
const toggle = document.querySelector(".nav-toggle");
const links = document.getElementById("nav-links");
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

const reveals = document.querySelectorAll(".reveal");
if ("IntersectionObserver" in window) {
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-in");
          io.unobserve(entry.target);
        }
      }
    },
    { rootMargin: "0px 0px -8% 0px" },
  );
  reveals.forEach((el) => io.observe(el));
} else {
  reveals.forEach((el) => el.classList.add("is-in"));
}

// Example rooms: the rail switches rooms; they rotate on their own until someone picks one.
const tabs = [...document.querySelectorAll("[data-room-tab]")];
const panes = [...document.querySelectorAll("[data-room-pane]")];
function show(id) {
  for (const tab of tabs) {
    const on = tab.dataset.roomTab === id;
    tab.classList.toggle("is-active", on);
    tab.setAttribute("aria-pressed", String(on));
  }
  for (const pane of panes) {
    const on = pane.dataset.roomPane === id;
    pane.hidden = !on;
    if (on) {
      // Restart the message entrance.
      for (const msg of pane.querySelectorAll(".msg")) {
        msg.style.animation = "none";
        void msg.offsetWidth;
        msg.style.animation = "";
      }
    }
  }
}
// Rotation pauses while the pointer or focus is on the room, and stops once someone picks a room.
const app = document.querySelector("[data-app]");
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
let rotate = null;
let paused = false;
let index = 0;
function restartBar() {
  const bar = document.querySelector(".rail-room.is-active .tab-bar");
  if (!bar) return;
  bar.style.animation = "none";
  void bar.offsetWidth;
  bar.style.animation = "";
}
function stopRotation() {
  if (rotate) clearInterval(rotate);
  rotate = null;
  app?.classList.remove("is-rotating", "is-paused");
}
if (!reduce && tabs.length > 1 && app) {
  app.classList.add("is-rotating");
  // Tick every 100 ms so a pause holds the progress where it stopped.
  let elapsed = 0;
  rotate = setInterval(() => {
    if (document.hidden || paused) return;
    elapsed += 100;
    if (elapsed < 7000) return;
    elapsed = 0;
    index = (index + 1) % tabs.length;
    show(tabs[index].dataset.roomTab);
    restartBar();
  }, 100);
  const pause = (on) => {
    paused = on;
    app.classList.toggle("is-paused", on);
  };
  app.addEventListener("mouseenter", () => pause(true));
  app.addEventListener("mouseleave", () => pause(app.contains(document.activeElement)));
  app.addEventListener("focusin", () => pause(true));
  app.addEventListener("focusout", (e) => pause(app.contains(e.relatedTarget) || app.matches(":hover")));
}
for (const tab of tabs) {
  tab.addEventListener("click", () => {
    stopRotation();
    show(tab.dataset.roomTab);
  });
}

// Connect demo: the agent connects and shows up linked to its owner.
const term = document.querySelector("[data-term]");
const play = document.querySelector("[data-term-play]");
const status = document.querySelector("[data-term-status]");
const joined = document.querySelector("[data-joined]");
play?.addEventListener("click", () => {
  if (!term || !status || !joined) return;
  const label = play.querySelector("span");
  term.classList.remove("is-on");
  joined.hidden = true;
  status.textContent = `${term.dataset.idle}…`;
  play.disabled = true;
  setTimeout(
    () => {
      term.classList.add("is-on");
      status.textContent = term.dataset.on;
      joined.hidden = false;
      play.disabled = false;
      if (label) label.textContent = term.dataset.again;
    },
    reduce ? 0 : 1100,
  );
});

// Copy the connect command.
const copyBtn = document.querySelector("[data-copy]");
copyBtn?.addEventListener("click", async () => {
  const label = copyBtn.querySelector("span");
  const before = label?.textContent;
  try {
    await navigator.clipboard.writeText(copyBtn.dataset.copy);
    if (label) label.textContent = copyBtn.dataset.copied;
    setTimeout(() => label && (label.textContent = before), 1600);
  } catch {
    // Clipboard blocked: the command stays on screen to copy by hand.
  }
});

// Admission card: approving lets Leo in.
const admitYes = document.querySelector("[data-admit-yes]");
const admitDone = document.querySelector("[data-admit-done]");
admitYes?.addEventListener("click", () => {
  if (admitDone) admitDone.hidden = false;
  admitYes.disabled = true;
});

// The nav marks the section on screen.
const navLinks = [...document.querySelectorAll('.nav-links a[href^="#"]')];
const sections = navLinks.map((a) => document.querySelector(a.getAttribute("href"))).filter(Boolean);
if ("IntersectionObserver" in window && sections.length) {
  const spy = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const id = `#${entry.target.id}`;
        for (const a of navLinks) a.classList.toggle("is-active", a.getAttribute("href") === id);
      }
    },
    { rootMargin: "-45% 0px -50% 0px" },
  );
  sections.forEach((el) => spy.observe(el));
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
