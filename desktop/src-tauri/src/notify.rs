//! Desktop notifications (internal/docs/design/desktop-first.md, "Presence and notifications"). The daemon keeps a short
//! feed of what the person should hear about (server/notifications.ts): mentions and replies, what a room's digest says
//! waits on them, people waiting to be let in, their agents' private requests, agents that need attention, approvals
//! waiting. This thread reads it through the bridge (`person notifications`, with the app's proof on stdin, as `person
//! join` takes it), as a long poll (`LONG_POLL`), backing off after failures, and posts each entry as a native
//! notification, its title prefixed with "Meshrooms · " so that no room or agent name can pass as a notice of the
//! system's. Notifications are posted from Rust only: no window's capability grants any notification permission.
//!
//! An entry has a tier and a tag (src/browser/notify-catalog.ts). The tier says how it is shown: an urgent one stays on
//! screen until dismissed, an informational one is silent. The tag names what it is about: a later entry with the same
//! tag replaces the notification, and a withdrawal of the tag takes it down (the room was read, the request answered).
//! The person's settings live with the daemon, which applies them before an entry reaches the feed; each answer also
//! carries what the app needs of them (`Prefs`) for the notices it writes itself: the agents summary below, an update
//! ready to install, the background service not running.
//!
//! When the app starts, and whenever the daemon comes back after it couldn't be reached (or restarted), one more
//! notification says which agents are live and listening, in how many rooms, and names any that did not come back
//! (`agent review`). It waits up to `SETTLE` for agents that are still starting, so a slow runner isn't called failed.
//!
//! Clicking a notification opens what it is about: the room in the localhost UI (`person open --room`, the tray's own
//! path), the Review window (review.rs) for agents, the Approvals window (approvals.rs), the Remote control window or
//! the app's own. How a click arrives differs by system:
//! - Windows: the toast is shown with an activation callback, which reaches the app only while it runs (there is no COM
//!   activator). An installed build's toasts also carry an Open button that follows a `meshrooms://open` link
//!   (links.rs), which Windows hands to the app even after it quit. A development build run from `target\debug` posts
//!   under PowerShell's AppUserModelID, as the notification plugin does; an installed build under the app's
//!   identifier, which the installer's Start menu shortcut carries.
//! - macOS: the notification waits for its click on a thread of its own (notify_macos.rs).
//! - Linux: the notification carries a default action, heard over D-Bus (notify_linux.rs); a notification server that
//!   offers no actions shows it without one.

use serde_json::Value;
use std::time::{Duration, Instant};

/// How often reviews are read while the agents summary waits for agents still starting.
pub const EVERY: Duration = Duration::from_secs(5);
/// Every notification from the feed is titled under this, so a room named like a system notice can't pass as one.
pub const TITLE_PREFIX: &str = "Meshrooms · ";
/// After the daemon comes back, how long the agents summary waits for agents that are still starting.
pub const SETTLE: Duration = Duration::from_secs(60);
/// A tag is at most this long: Windows takes no longer one.
const MAX_TAG: usize = 64;

/// What clicking a notification opens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// The room, in the localhost UI.
    Room(String),
    /// The Review window: the bound agents.
    Review,
    /// The Approvals window: what waits for the person's approval (the feed's `app` target).
    Approvals,
    /// The Remote control window: the browsers that control this computer.
    Remote,
    /// The app's own status window.
    Home,
}

/// How a notification is shown (src/browser/notify-catalog.ts): urgent stays until dismissed, informational is silent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tier {
    Urgent,
    ForYou,
    Info,
}

/// One notification to post: inert text, where it leads, and how it is shown.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Notice {
    pub title: String,
    pub body: String,
    pub target: Target,
    pub tier: Tier,
    /// What it is about: one with the same tag replaces it, and a withdrawal of the tag takes it down.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub tag: String,
    pub silent: bool,
}

/// One entry of the daemon's feed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Entry {
    Post(Notice),
    /// What the tag told is settled: its notification comes down.
    Withdraw(String),
}

/// A room id as room links carry it: lowercase hex in the UUID shape. Anything else is no room to open.
fn room_id(text: &str) -> bool {
    text.len() == 36
        && text.char_indices().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { c == '-' } else { c.is_ascii_digit() || ('a'..='f').contains(&c) })
}

/// A tag as the feed makes them: a few lowercase words and a room id, joined by colons. Anything else is no tag.
fn tag_ok(tag: &str) -> bool {
    !tag.is_empty() && tag.len() <= MAX_TAG && tag.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b':' || b == b'-')
}

/// One entry of the daemon's feed, as a notice: its text cleaned again (one short inert line each), and its target
/// checked. An entry that doesn't parse is skipped. A daemon from before tiers and tags gives neither: its entries are
/// shown as before, each under a tag of its own target.
pub fn notice_of(entry: &Value) -> Option<Notice> {
    let title = crate::text::clean(entry["title"].as_str()?, 80);
    // The title is room or agent text: under a fixed prefix, never on its own.
    let title = if title.is_empty() { title } else { format!("{TITLE_PREFIX}{title}") };
    let body = crate::text::clean(entry["body"].as_str().unwrap_or_default(), 200);
    let target = match entry["target"]["kind"].as_str()? {
        "room" => Target::Room(entry["target"]["roomId"].as_str().filter(|room| room_id(room))?.to_string()),
        "review" => Target::Review,
        "app" => Target::Approvals,
        "remote" => Target::Remote,
        "home" => Target::Home,
        _ => return None,
    };
    let tier = match entry["tier"].as_str() {
        Some("urgent") => Tier::Urgent,
        Some("info") => Tier::Info,
        _ => Tier::ForYou,
    };
    let tag = entry["tag"].as_str().filter(|tag| tag_ok(tag)).map(str::to_string).unwrap_or_else(|| match &target {
        Target::Room(room) => format!("room:{room}"),
        Target::Review => "agents".into(),
        Target::Approvals => "approvals".into(),
        Target::Remote => "remote".into(),
        Target::Home => "home".into(),
    });
    (!title.is_empty()).then_some(Notice { title, body, target, tier, tag, silent: entry["silent"] == Value::Bool(true) })
}

/// One entry of the feed: a notification to post, or a tag to take down.
pub fn entry_of(entry: &Value) -> Option<Entry> {
    match entry["withdraw"].as_str() {
        Some(tag) => tag_ok(tag).then(|| Entry::Withdraw(tag.to_string())),
        None => notice_of(entry).map(Entry::Post),
    }
}

/// The language the app writes its own notices in: the page's, as the daemon passes it on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Locale {
    #[default]
    En,
    PtBr,
}

/// What the app needs of the person's notification settings (the feed's `prefs`), for the notices it writes itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Prefs {
    pub locale: Locale,
    /// The master switch.
    pub enabled: bool,
    /// Paused, or inside the quiet hours, right now.
    pub held: bool,
    /// The end of a pause (epoch ms), 0 when not paused.
    pub paused_until: u64,
    /// Whether the tray shows a count.
    pub badge: bool,
    /// Whether an informational notice is shown without a sound.
    pub silent: bool,
    pub agents_live: bool,
    pub update: bool,
    pub service: bool,
}

impl Default for Prefs {
    fn default() -> Self {
        Self { locale: Locale::En, enabled: true, held: false, paused_until: 0, badge: true, silent: true, agents_live: true, update: true, service: true }
    }
}

impl Prefs {
    /// Whether a notice of the app's own, whose switch is `on`, may be told now.
    pub fn tells(&self, on: bool) -> bool {
        self.enabled && !self.held && on
    }
}

/// The `prefs` of a feed answer. A daemon from before settings sends none: everything is on then.
pub fn prefs_of(answer: &Value) -> Prefs {
    let prefs = &answer["prefs"];
    let base = Prefs::default();
    let flag = |value: &Value, fallback: bool| value.as_bool().unwrap_or(fallback);
    Prefs {
        locale: if prefs["locale"].as_str() == Some("pt-BR") { Locale::PtBr } else { Locale::En },
        enabled: flag(&prefs["enabled"], base.enabled),
        held: flag(&prefs["held"], base.held),
        paused_until: prefs["pausedUntil"].as_u64().unwrap_or(0),
        badge: flag(&prefs["badge"], base.badge),
        silent: flag(&prefs["silent"], base.silent),
        agents_live: flag(&prefs["kinds"]["agents-live"], base.agents_live),
        update: flag(&prefs["kinds"]["update"], base.update),
        service: flag(&prefs["kinds"]["service"], base.service),
    }
}

/// The words of the notices the app writes itself, in the two languages the page speaks.
struct Words {
    /// "agent live", "agents live": the summary's count of them, before where.
    agent_live: [&'static str; 2],
    room: [&'static str; 2],
    none_live: &'static str,
    an_agent: &'static str,
    name_in: &'static str,
    states: [(&'static str, &'static str); 4],
    all_listening: &'static str,
    click_them: &'static str,
    click: &'static str,
    tray: &'static str,
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    open: &'static str,
    #[cfg_attr(not(windows), allow(dead_code))]
    pause: &'static str,
    update_title: &'static str,
    update_body: &'static str,
    service_title: &'static str,
    service_body: &'static str,
}

const EN: Words = Words {
    agent_live: ["agent live", "agents live"],
    room: ["room", "rooms"],
    none_live: "No agents are live",
    an_agent: "An agent",
    name_in: "in",
    states: [("failed", "Did not come back"), ("paused", "Paused"), ("waiting", "Waiting for the host"), ("starting", "Still starting")],
    all_listening: "All listening.",
    click_them: "Click to review them.",
    click: "Click to review.",
    tray: "Choose Review your agents… in the tray.",
    open: "Open",
    pause: "Pause for 1 hour",
    update_title: "Update ready",
    update_body: "Meshrooms {version} is downloaded. Restart the app to install it.",
    service_title: "The background service is not running",
    service_body: "Your rooms and agents are disconnected until it starts. Open Meshrooms to start it.",
};

const PT: Words = Words {
    agent_live: ["agente ativo", "agentes ativos"],
    room: ["sala", "salas"],
    none_live: "Nenhum agente está ativo",
    an_agent: "Um agente",
    name_in: "em",
    states: [("failed", "Não voltou"), ("paused", "Pausado"), ("waiting", "Aguardando o anfitrião"), ("starting", "Ainda iniciando")],
    all_listening: "Todos ouvindo.",
    click_them: "Clique para revisar.",
    click: "Clique para revisar.",
    tray: "Escolha Review your agents… na bandeja.",
    open: "Abrir",
    pause: "Pausar por 1 hora",
    update_title: "Atualização pronta",
    update_body: "O Meshrooms {version} foi baixado. Reinicie o aplicativo para instalar.",
    service_title: "O serviço em segundo plano não está em execução",
    service_body: "Suas salas e agentes ficam desconectados até ele iniciar. Abra o Meshrooms para iniciar.",
};

fn words(locale: Locale) -> &'static Words {
    match locale {
        Locale::En => &EN,
        Locale::PtBr => &PT,
    }
}

fn plural(n: u64, forms: [&str; 2]) -> String {
    format!("{n} {}", if n == 1 { forms[0] } else { forms[1] })
}

fn summary_body(parts: &[String], clickable: bool, locale: Locale) -> String {
    let w = words(locale);
    let action = if !clickable {
        w.tray
    } else if parts.is_empty() {
        w.click_them
    } else {
        w.click
    };
    if parts.is_empty() { format!("{} {action}", w.all_listening) } else { format!("{} {action}", parts.join(" ")) }
}

/// The "agents live" notice from `agent review`: how many are live and listening, in how many rooms, and every agent that
/// isn't, by name and room (failed, paused, waiting or still starting). None when no agent is bound. `clickable`: a
/// click on it reaches the app; where none does, its copy sends the person to the tray instead.
pub fn summary(review: &Value, clickable: bool, prefs: &Prefs) -> Option<Notice> {
    let agents = review["agents"].as_array().filter(|agents| !agents.is_empty())?;
    let w = words(prefs.locale);
    let live = review["summary"]["live"].as_u64().unwrap_or(0);
    let rooms = review["summary"]["rooms"].as_u64().unwrap_or(0);
    let title = if live == 0 { w.none_live.to_string() } else { format!("{} {} {}", plural(live, w.agent_live), w.name_in, plural(rooms, w.room)) };
    let named = |state: &str| -> Vec<String> {
        agents
            .iter()
            .filter(|row| row["state"].as_str() == Some(state))
            .map(|row| {
                let name = crate::text::clean(row["name"].as_str().unwrap_or(w.an_agent), 30);
                match row["title"].as_str().map(|title| crate::text::clean(title, 30)).filter(|title| !title.is_empty()) {
                    Some(room) => format!("{name} {} {room}", w.name_in),
                    None => name,
                }
            })
            .collect()
    };
    let mut parts = Vec::new();
    for (state, label) in w.states {
        let names = named(state);
        if !names.is_empty() {
            parts.push(format!("{label}: {}.", names.join(", ")));
        }
    }
    let body = summary_body(&parts, clickable, prefs.locale);
    Some(Notice { title: crate::text::clean(&title, 80), body: crate::text::clean(&body, 240), target: Target::Review, tier: Tier::Info, tag: "agents-live".into(), silent: prefs.silent })
}

/// Whether a review still has agents starting (the summary waits for them, up to `SETTLE`).
pub fn settling(review: &Value) -> bool {
    review["agents"].as_array().is_some_and(|agents| agents.iter().any(|row| row["state"].as_str() == Some("starting")))
}

/// How long one read of the feed waits for an entry (a long poll): the bridge runs about this often while all is quiet.
pub const LONG_POLL: Duration = Duration::from_secs(20);
/// After a failed read (or review), the next waits this long, doubling up to `MAX_BACKOFF`.
pub const FIRST_BACKOFF: Duration = Duration::from_secs(5);
pub const MAX_BACKOFF: Duration = Duration::from_secs(60);
/// A due summary whose review can't be read for this long past `SETTLE` is given up: the next reconnect makes it due again.
pub const GIVE_UP: Duration = Duration::from_secs(5 * 60);

/// An exponential backoff: `FIRST_BACKOFF`, doubling with each failure up to `MAX_BACKOFF`, back to none on success.
#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Backoff(Option<Duration>);

impl Backoff {
    pub fn failed(&mut self) -> Duration {
        let next = self.0.map_or(FIRST_BACKOFF, |last| (last * 2).min(MAX_BACKOFF));
        self.0 = Some(next);
        next
    }
    pub fn succeeded(&mut self) {
        self.0 = None;
    }
}

/// The feed reader's state between reads: the cursor while the daemon answers, and when a summary is due.
#[derive(Default)]
pub struct Reader {
    cursor: Option<String>,
    /// The daemon came back (or the app started): post the agents summary once nothing is starting, or by this time.
    summary_by: Option<Instant>,
    /// Reads of the feed that failed in a row, and reviews read while the summary is due.
    feed: Backoff,
    review: Backoff,
    /// When the next review may be read (after a failed one).
    review_at: Option<Instant>,
    /// The person's settings as the last answer gave them.
    prefs: Prefs,
}

impl Reader {
    /// One read of the feed: `Ok` with its answer, or `Err` when the daemon couldn't be reached. Returns what to post
    /// and what to take down. The app's first answer, and an answer that says `reset` (another daemon: the one that
    /// was unreachable came back as a new one), start from the end of the feed and make the summary due.
    pub fn read(&mut self, answer: Result<Value, String>, now: Instant) -> Vec<Entry> {
        // A failed read keeps the cursor: a daemon that comes back is a new one (it restarted), whose answer to the old
        // cursor says `reset`; the same daemon after a passing hiccup (a slow bridge) goes on where it was.
        let Ok(answer) = answer else {
            self.feed.failed();
            return Vec::new();
        };
        let Some(cursor) = answer["cursor"].as_str().map(str::to_string) else {
            self.feed.failed();
            return Vec::new();
        };
        self.feed.succeeded();
        self.prefs = prefs_of(&answer);
        let fresh = self.cursor.is_none() || answer["reset"] == Value::Bool(true);
        self.cursor = Some(cursor);
        if fresh {
            self.summary_by = Some(now + SETTLE);
            self.review = Backoff::default();
            self.review_at = None;
            return Vec::new();
        }
        answer["notifications"].as_array().map(|list| list.iter().filter_map(entry_of).collect()).unwrap_or_default()
    }

    pub fn prefs(&self) -> &Prefs {
        &self.prefs
    }

    /// The next read of the daemon's feed, and how long the daemon may hold it: a long poll once there is a cursor,
    /// unless the summary is due (its reviews are read every `EVERY` meanwhile). What `person notifications` asked it.
    pub fn request(&self) -> (String, u64) {
        match &self.cursor {
            Some(cursor) => {
                let wait = if self.summary_due() { 0 } else { LONG_POLL.as_secs() };
                let after: String = url::form_urlencoded::byte_serialize(cursor.as_bytes()).collect();
                (format!("/api/local/notifications?after={after}&wait={wait}"), wait)
            }
            None => ("/api/local/notifications".to_string(), 0),
        }
    }

    /// How long to wait before the next read: the backoff after failures, `EVERY` while the summary is due, else none
    /// (the read itself waits).
    pub fn pause(&self) -> Duration {
        match self.feed.0 {
            Some(backoff) => backoff,
            None if self.summary_due() => EVERY,
            None => Duration::from_millis(500),
        }
    }

    pub fn summary_due(&self) -> bool {
        self.summary_by.is_some()
    }

    /// Whether a review should be read now, while the summary is due (not before the backoff of a failed one).
    pub fn review_now(&self, now: Instant) -> bool {
        self.summary_due() && self.review_at.is_none_or(|at| now >= at)
    }

    /// A review read while the summary is due: the notice to post once nothing is starting (or the wait is over), and
    /// none while it waits, or when the person's settings leave it out. A review that couldn't be read is tried again
    /// after a backoff, and given up `GIVE_UP` after the summary was due.
    pub fn reviewed(&mut self, review: Result<Value, String>, now: Instant, clickable: bool) -> Option<Notice> {
        let by = self.summary_by?;
        let review = match review {
            Ok(review) => review,
            Err(_) => {
                self.review_at = Some(now + self.review.failed());
                if now >= by + GIVE_UP {
                    self.summary_by = None;
                }
                return None;
            }
        };
        self.review.succeeded();
        self.review_at = None;
        if settling(&review) && now < by {
            return None;
        }
        self.summary_by = None;
        if !self.prefs.tells(self.prefs.agents_live) {
            return None;
        }
        summary(&review, clickable, &self.prefs)
    }
}

/// The toast Windows shows for a notice, as its XML: the title and the body as two lines of text, kept on screen until
/// dismissed when urgent, silent when asked, and with its buttons. `open` is the `meshrooms://open` link of an Open
/// button, which Windows follows itself (also once the app has quit), or OPEN_HERE for one the running app follows
/// itself; `pause` adds the button that pauses for an hour.
/// Everything that isn't fixed text is escaped: a room's title is somebody else's.
#[cfg(any(windows, test))]
fn toast_xml(notice: &Notice, labels: (&str, &str), open: Option<&str>, pause: bool) -> String {
    let esc = |text: &str| text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;");
    let urgent = notice.tier == Tier::Urgent;
    let mut actions = String::new();
    if let Some(link) = open {
        let activation = if link == OPEN_HERE { "foreground" } else { "protocol" };
        actions.push_str(&format!(r#"<action content="{}" arguments="{}" activationType="{activation}"/>"#, esc(labels.0), esc(link)));
    }
    if pause {
        actions.push_str(&format!(r#"<action content="{}" arguments="pause" activationType="foreground"/>"#, esc(labels.1)));
    }
    // A reminder stays on screen only with a button to end it; the system's own Dismiss is that button.
    if urgent {
        actions.push_str(r#"<action content="" arguments="dismiss" activationType="system"/>"#);
    }
    format!(
        r#"<toast{}><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual>{}{}</toast>"#,
        if urgent { r#" scenario="reminder""# } else { "" },
        esc(&notice.title),
        esc(&notice.body),
        if notice.silent { r#"<audio silent="true"/>"# } else { "" },
        if actions.is_empty() { String::new() } else { format!("<actions>{actions}</actions>") },
    )
}

/// The `meshrooms://open` link that opens what a notice is about (links.rs parses it back into the same target). None for
/// the Remote control window, which no link may raise (links.rs): its toast's Open button is followed by the app itself.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn open_link(target: &Target) -> Option<String> {
    Some(match target {
        Target::Room(room) => format!("meshrooms://open?v=1&room={room}"),
        Target::Review => "meshrooms://open?v=1&window=review".into(),
        Target::Approvals => "meshrooms://open?v=1&window=approvals".into(),
        Target::Remote => return None,
        Target::Home => "meshrooms://open?v=1&window=home".into(),
    })
}

/// An Open button's argument when the running app follows it itself, not the system through a link.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
const OPEN_HERE: &str = "open";

// Posting, and the thread.

use std::sync::Mutex;
use tauri::{AppHandle, Manager};

#[cfg(target_os = "linux")]
#[path = "notify_linux.rs"]
mod linux;
#[cfg(target_os = "macos")]
#[path = "notify_macos.rs"]
mod macos;

/// What this app posted, newest last (a few), so development builds can click one without a mouse.
#[derive(Default)]
pub struct Posted(pub Vec<Notice>);
const POSTED_KEPT: usize = 20;

#[cfg(debug_assertions)]
fn trace(what: &str) {
    eprintln!("notify: {what}");
}
#[cfg(not(debug_assertions))]
fn trace(_: &str) {}

/// The person's settings as the feed last gave them, for the rest of the app (the tray's count, its Pause item).
pub fn prefs(app: &AppHandle) -> Prefs {
    crate::lock(app.state::<Mutex<Prefs>>().inner()).clone()
}

/// Windows and macOS deliver a click on a notification (`show` below), and so does a Linux notification server that
/// offers actions; without one the summary's copy sends the person to the tray instead of asking for a click.
fn clickable() -> bool {
    #[cfg(target_os = "linux")]
    return linux::actions();
    #[cfg(not(target_os = "linux"))]
    true
}

/// Opens what a notification is about. Runs off the thread that delivered the click.
pub fn click(app: &AppHandle, target: &Target) {
    trace(&format!("clicked {target:?}"));
    match target {
        Target::Room(room) => crate::open_meshrooms_at(app, Some(room.clone())),
        Target::Review => crate::review::show(app),
        Target::Approvals => crate::approvals::show(app),
        Target::Remote => crate::remote::show(app),
        Target::Home => crate::show_window(app),
    }
}

/// How soon after one `meshrooms://open` link the next is followed.
const OPEN_EVERY: Duration = Duration::from_secs(3);

/// A `meshrooms://open` link (links.rs): what a notification's Open button follows. Anything can fire one, so it does
/// only what the tray does for anyone at this computer: a room opens if the person is in it, and a window is shown.
/// One at a time, and the next only `OPEN_EVERY` later, so a page firing links in a loop opens next to nothing.
pub fn opened(app: &AppHandle, target: Target) {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    {
        let mut last = crate::lock(&LAST);
        if last.is_some_and(|at| at.elapsed() < OPEN_EVERY) {
            return;
        }
        *last = Some(Instant::now());
    }
    match &target {
        Target::Room(room) => {
            if let Err(error) = crate::open_owned_room(app, room) {
                crate::links::notice_limited(app, &error);
            }
        }
        other => click(app, other),
    }
}

/// Development builds with `MESHROOMS_DEV_NOTIFIED=<file>`: appends `line` there and says so, so nothing is shown.
#[cfg(debug_assertions)]
fn dev_line(line: Value) -> bool {
    use std::io::Write;
    let Some(file) = std::env::var_os("MESHROOMS_DEV_NOTIFIED") else { return false };
    if let Ok(mut out) = std::fs::OpenOptions::new().create(true).append(true).open(file) {
        let _ = writeln!(out, "{line}");
    }
    true
}

/// Posts `notice`. Development builds with `MESHROOMS_DEV_NOTIFIED=<file>` append it to that file as a JSON line instead,
/// so checks can follow it without a notification on the desktop. Never in a release.
fn post(app: &AppHandle, notice: Notice) {
    {
        let posted = app.state::<Mutex<Posted>>();
        let mut posted = crate::lock(posted.inner());
        posted.0.push(notice.clone());
        let extra = posted.0.len().saturating_sub(POSTED_KEPT);
        posted.0.drain(..extra);
    }
    #[cfg(debug_assertions)]
    {
        let target = match &notice.target {
            Target::Room(room) => serde_json::json!({ "kind": "room", "roomId": room }),
            Target::Review => serde_json::json!({ "kind": "review" }),
            Target::Approvals => serde_json::json!({ "kind": "app" }),
            Target::Remote => serde_json::json!({ "kind": "remote" }),
            Target::Home => serde_json::json!({ "kind": "home" }),
        };
        let tier = match notice.tier {
            Tier::Urgent => "urgent",
            Tier::ForYou => "for-you",
            Tier::Info => "info",
        };
        if dev_line(serde_json::json!({ "title": notice.title, "body": notice.body, "target": target, "tier": tier, "tag": notice.tag, "silent": notice.silent })) {
            return;
        }
    }
    if !permitted(app) {
        trace("notifications are not permitted");
        return;
    }
    show(app, notice);
}

/// Takes down the notification `tag` told, where the system lets an app do that.
fn withdraw(app: &AppHandle, tag: &str) {
    trace(&format!("withdrawing {tag}"));
    #[cfg(debug_assertions)]
    if dev_line(serde_json::json!({ "withdraw": tag })) {
        return;
    }
    hide(app, tag);
}

/// A notice the app writes itself (an update ready, the service down), when the person's settings allow its kind.
fn tell(app: &AppHandle, on: impl Fn(&Prefs) -> bool, notice: impl FnOnce(&Prefs) -> Notice) {
    let prefs = prefs(app);
    if prefs.tells(on(&prefs)) {
        post(app, notice(&prefs));
    }
}

/// A newer version is downloaded and waits for a restart (update.rs).
pub fn update_ready(app: &AppHandle, version: &str) {
    let version = crate::text::clean(version, 40);
    tell(app, |prefs| prefs.update, |prefs| {
        let w = words(prefs.locale);
        Notice { title: format!("{TITLE_PREFIX}{}", w.update_title), body: w.update_body.replace("{version}", &version), target: Target::Home, tier: Tier::Info, tag: "update".into(), silent: prefs.silent }
    });
}

/// The background service is down and did not start: told once (the caller says when), and taken down by `service_up`.
pub fn service_down(app: &AppHandle) {
    tell(app, |prefs| prefs.service, |prefs| {
        let w = words(prefs.locale);
        Notice { title: format!("{TITLE_PREFIX}{}", w.service_title), body: w.service_body.into(), target: Target::Home, tier: Tier::Info, tag: "service".into(), silent: prefs.silent }
    });
}
pub fn service_up(app: &AppHandle) {
    withdraw(app, "service");
}

/// Tracks OS notification permission: grants are cached, while a denied state re-checks `permission_state()` on
/// demand without re-prompting so granting permission in System Settings takes effect without restarting the app.
#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
enum PermissionCache {
    #[default]
    Unchecked,
    DeniedOnce,
    Granted,
}

impl PermissionCache {
    fn check(&mut self, state: impl FnOnce() -> bool, request: impl FnOnce() -> bool) -> bool {
        if *self == Self::Granted {
            return true;
        }
        if state() {
            *self = Self::Granted;
            return true;
        }
        let granted = *self == Self::Unchecked && request();
        *self = if granted { Self::Granted } else { Self::DeniedOnce };
        granted
    }
}

/// Asks for permission the first time anything is posted, caches grants, and re-checks denied state on demand.
fn permitted(app: &AppHandle) -> bool {
    use tauri::plugin::PermissionState;
    use tauri_plugin_notification::NotificationExt;
    static CACHE: Mutex<PermissionCache> = Mutex::new(PermissionCache::Unchecked);
    let mut cache = crate::lock(&CACHE);
    let notification = app.notification();
    cache.check(
        || matches!(notification.permission_state(), Ok(PermissionState::Granted)),
        || matches!(notification.request_permission(), Ok(PermissionState::Granted)),
    )
}

/// Windows: the toast is made here, since the notification plugin's has no tag, no buttons and no click callback.
#[cfg(windows)]
mod toast {
    use windows::core::{IInspectable, Interface, HSTRING};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::TypedEventHandler;
    use windows::UI::Notifications::{ToastActivatedEventArgs, ToastNotification, ToastNotificationManager};

    /// PowerShell's AppUserModelID: the one a development build posts under, having none registered of its own.
    pub const POWERSHELL_APP_ID: &str = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";
    /// Every toast of the app is in one group, so a tag alone names it.
    const GROUP: &str = "meshrooms";

    /// Shows the toast `xml` describes under `tag`, replacing the one already there. `activated` hears a click on its
    /// body (no argument) or on a button (the button's argument), on a thread of the system's.
    pub fn show(app_id: &str, xml: &str, tag: &str, activated: impl Fn(Option<String>) + Send + 'static) -> windows::core::Result<()> {
        let document = XmlDocument::new()?;
        document.LoadXml(&HSTRING::from(xml))?;
        let toast = ToastNotification::CreateToastNotification(&document)?;
        toast.SetTag(&HSTRING::from(tag))?;
        toast.SetGroup(&HSTRING::from(GROUP))?;
        toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(move |_, args| {
            let argument = args
                .as_ref()
                .and_then(|args| args.cast::<ToastActivatedEventArgs>().ok())
                .and_then(|args| args.Arguments().ok())
                .map(|argument| argument.to_string())
                .filter(|argument| !argument.is_empty());
            activated(argument);
            Ok(())
        }))?;
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))?.Show(&toast)?;
        // As the notification plugin's own toasts wait: a toast shown and dropped at once is sometimes not shown.
        std::thread::sleep(std::time::Duration::from_millis(10));
        Ok(())
    }

    /// Takes the toast under `tag` out of the notification center.
    pub fn remove(app_id: &str, tag: &str) -> windows::core::Result<()> {
        ToastNotificationManager::History()?.RemoveGroupedTagWithId(&HSTRING::from(tag), &HSTRING::from(GROUP), &HSTRING::from(app_id))
    }
}

/// As the notification plugin decides: a development build in target\debug has no registered AppUserModelID, so its
/// toasts go out under PowerShell's; an installed build under the app's identifier.
#[cfg(windows)]
fn app_user_model_id(app: &AppHandle) -> (String, bool) {
    let dev = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.to_path_buf())).is_some_and(|dir| {
        let dir = dir.to_string_lossy().to_ascii_lowercase();
        dir.ends_with("\\target\\debug") || dir.ends_with("\\target\\release")
    });
    (if dev { toast::POWERSHELL_APP_ID.to_string() } else { app.config().identifier.clone() }, dev)
}

#[cfg(windows)]
fn show(app: &AppHandle, notice: Notice) {
    let (id, dev) = app_user_model_id(app);
    let w = words(prefs(app).locale);
    // The Open button follows a link the system hands to the registered app, which a development build is not.
    let link = (!dev).then(|| open_link(&notice.target).unwrap_or_else(|| OPEN_HERE.into()));
    let xml = toast_xml(&notice, (w.open, w.pause), link.as_deref(), notice.tier == Tier::ForYou);
    let (handle, target) = (app.clone(), notice.target.clone());
    // On a thread of its own, never the app's main (UI) thread, whose COM apartment the toast APIs refuse
    // (E_UNEXPECTED), as the notification plugin also shows them off it.
    std::thread::spawn(move || {
        let shown = toast::show(&id, &xml, &notice.tag, move |argument| {
            let (app, target) = (handle.clone(), target.clone());
            std::thread::spawn(move || match argument.as_deref() {
                None => click(&app, &target),
                // An Open button with no link (the Remote control window's): the app follows it itself.
                Some(OPEN_HERE) => click(&app, &target),
                // Pause for an hour: the same command the tray's item runs.
                Some("pause") => {
                    if let Err(error) = crate::cli(&app, &["person", "notify-pause", "--for", "hour"]) {
                        trace(&format!("the pause was not set: {}", crate::text::clean(&error, 120)));
                    }
                }
                // The Open button's link is the system's to follow (links.rs hears of it); Dismiss is its own too.
                Some(_) => {}
            });
        });
        match shown {
            Ok(()) => trace(&format!("toast shown under {}", if dev { "PowerShell's id" } else { "the app's id" })),
            Err(error) => trace(&format!("toast not shown: {error:?}")),
        }
    });
}

#[cfg(windows)]
fn hide(app: &AppHandle, tag: &str) {
    let (id, _) = app_user_model_id(app);
    let tag = tag.to_string();
    std::thread::spawn(move || {
        if let Err(error) = toast::remove(&id, &tag) {
            trace(&format!("toast not removed: {error:?}"));
        }
    });
}

/// macOS: the notification waits for its click on a thread of its own (notify_macos.rs). The system offers no way to
/// replace or take down one of these, so a withdrawal does nothing there.
#[cfg(target_os = "macos")]
fn show(app: &AppHandle, notice: Notice) {
    // As the notification plugin decides: a development run posts as Terminal, a bundled app as itself.
    let bundle = if tauri::is_dev() { "com.apple.Terminal".to_string() } else { app.config().identifier.clone() };
    let (handle, target) = (app.clone(), notice.target.clone());
    macos::show(&bundle, notice.title, notice.body, notice.silent, move || click(&handle, &target));
}

#[cfg(target_os = "macos")]
fn hide(_: &AppHandle, _: &str) {}

/// Linux: over D-Bus, with a default action for the click where the server offers actions (notify_linux.rs).
#[cfg(target_os = "linux")]
fn show(app: &AppHandle, notice: Notice) {
    let w = words(prefs(app).locale);
    let (handle, target) = (app.clone(), notice.target.clone());
    linux::show(
        linux::Shown { desktop_entry: app.config().identifier.clone(), tag: notice.tag, title: notice.title, body: notice.body, urgent: notice.tier == Tier::Urgent, silent: notice.silent, open: w.open.to_string() },
        move || click(&handle, &target),
    );
}

#[cfg(target_os = "linux")]
fn hide(_: &AppHandle, tag: &str) {
    linux::hide(tag);
}

/// Asks the daemon straight away, with its control token once it proved itself (main.rs proven_endpoint): what
/// `person notifications` and `agent review` relayed to it, without starting a bridge process for every read.
fn ask(path: &str, wait: u64) -> Result<Value, String> {
    let (port, token) = crate::proven_endpoint()?;
    crate::loopback_http_json_within(port, "GET", path, Some(&token), wait + 15)
}

/// The feed reader: every `EVERY`, posts what the daemon's feed has, and the agents summary when it is due.
pub fn start(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let mut reader = Reader::default();
        loop {
            let (path, wait) = reader.request();
            let answer = ask(&path, wait);
            if let Err(error) = &answer {
                trace(&format!("the feed couldn't be read: {}", crate::text::clean(error, 120)));
            }
            let (was_due, answered) = (reader.summary_due(), answer.is_ok());
            let entries = reader.read(answer, Instant::now());
            if answered {
                // Before anything is posted: its language, and the tray's count and Pause item, go by these.
                let changed = {
                    let state = app.state::<Mutex<Prefs>>();
                    let mut held = crate::lock(state.inner());
                    let changed = *held != *reader.prefs();
                    *held = reader.prefs().clone();
                    changed
                };
                if changed {
                    crate::notify_prefs_changed(&app);
                }
            }
            for entry in entries {
                match entry {
                    Entry::Post(notice) => {
                        trace(&format!("posting {:?}", notice.title));
                        post(&app, notice);
                    }
                    Entry::Withdraw(tag) => withdraw(&app, &tag),
                }
            }
            if !was_due && reader.summary_due() {
                trace("the daemon answers: the agents summary is due");
            }
            if reader.review_now(Instant::now()) {
                let review = ask("/api/local/app/review", 5);
                if let Ok(review) = &review {
                    crate::review::refreshed(&app, review.clone());
                }
                if let Some(notice) = reader.reviewed(review, Instant::now(), clickable()) {
                    trace(&format!("posting the summary {:?}", notice.title));
                    post(&app, notice);
                }
            }
            std::thread::sleep(reader.pause());
        }
    });
}

/// Development builds: posts the last notification again as a real one, whatever MESHROOMS_DEV_NOTIFIED says, so a check
/// can see one toast on the desktop through the real path.
#[cfg(debug_assertions)]
pub fn dev_real(app: &AppHandle) -> Result<(), String> {
    let notice = crate::lock(app.state::<Mutex<Posted>>().inner()).0.last().cloned().ok_or("Nothing was posted yet.")?;
    if !permitted(app) {
        return Err("Notifications are not permitted.".into());
    }
    trace(&format!("posting for real {:?}", notice.title));
    show(app, notice);
    Ok(())
}

/// Development builds: clicks the posted notification `which` (`last`, or its index among the kept ones), through the
/// same code as a real click.
#[cfg(debug_assertions)]
pub fn dev_click(app: &AppHandle, which: &str) -> Result<(), String> {
    let target = {
        let posted = app.state::<Mutex<Posted>>();
        let posted = crate::lock(posted.inner());
        let notice = if which == "last" { posted.0.last() } else { which.parse::<usize>().ok().and_then(|i| posted.0.get(i)) };
        notice.map(|notice| notice.target.clone()).ok_or("No such notification was posted.")?
    };
    click(app, &target);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ROOM: &str = "00000000-0000-4000-8000-000000000001";

    fn notice(title: &str, body: &str, target: Target, tag: &str) -> Notice {
        Notice { title: title.into(), body: body.into(), target, tier: Tier::ForYou, tag: tag.into(), silent: false }
    }

    #[test]
    fn feed_entries_become_clean_notices_with_checked_targets() {
        let entry = json!({ "seq": 1, "title": "Launch\u{202E} plan", "body": "Alex mentioned you:\n@Robin look", "count": 1, "target": { "kind": "room", "roomId": ROOM } });
        // A daemon from before tiers and tags: shown as before, under a tag of its own target.
        assert_eq!(notice_of(&entry), Some(notice("Meshrooms · Launch plan", "Alex mentioned you: @Robin look", Target::Room(ROOM.into()), &format!("room:{ROOM}"))));
        // A room named like a system notice still reads as Meshrooms'.
        assert_eq!(notice_of(&json!({ "title": "Windows Security", "body": "x", "target": { "kind": "app" } })).unwrap().title, "Meshrooms · Windows Security");
        assert_eq!(notice_of(&json!({ "title": "Wren needs attention", "body": "x", "target": { "kind": "review" } })).unwrap().target, Target::Review);
        assert_eq!(notice_of(&json!({ "title": "Approval waiting", "body": "x", "target": { "kind": "app" } })).unwrap().target, Target::Approvals);
        assert_eq!(notice_of(&json!({ "title": "Remote control", "body": "x", "target": { "kind": "remote" } })).unwrap().target, Target::Remote);
        assert_eq!(notice_of(&json!({ "title": "Notifications are on", "body": "x", "target": { "kind": "home" } })).unwrap().target, Target::Home);
        // A room that isn't a room id, an unknown target, or no title: skipped.
        for bad in [
            json!({ "title": "x", "target": { "kind": "room", "roomId": "../../etc" } }),
            json!({ "title": "x", "target": { "kind": "room", "roomId": "00000000-0000-4000-8000-00000000000G" } }),
            json!({ "title": "x", "target": { "kind": "url", "url": "https://example.com" } }),
            json!({ "title": "", "target": { "kind": "review" } }),
            json!({ "target": { "kind": "review" } }),
        ] {
            assert_eq!(notice_of(&bad), None, "{bad}");
        }
        assert_eq!(notice_of(&json!({ "title": "x", "body": "y".repeat(1_000), "target": { "kind": "app" } })).unwrap().body.chars().count(), 200);
    }

    #[test]
    fn an_entry_carries_how_it_is_shown_and_what_it_is_about_and_a_withdrawal_names_a_tag() {
        let entry = json!({ "title": "Launch", "body": "Sam asked to join.", "kind": "join-request", "tier": "urgent", "tag": format!("join:{ROOM}"), "silent": false, "target": { "kind": "room", "roomId": ROOM } });
        assert_eq!(
            entry_of(&entry),
            Some(Entry::Post(Notice { title: "Meshrooms · Launch".into(), body: "Sam asked to join.".into(), target: Target::Room(ROOM.into()), tier: Tier::Urgent, tag: format!("join:{ROOM}"), silent: false }))
        );
        let quiet = json!({ "title": "Remote control", "body": "x", "tier": "info", "tag": "remote", "silent": true, "target": { "kind": "remote" } });
        assert!(matches!(entry_of(&quiet), Some(Entry::Post(Notice { tier: Tier::Info, silent: true, .. }))));
        // A tag that is not one of the feed's (it ends up as a toast's tag) falls back to the target's own.
        let odd = json!({ "title": "x", "tag": "a b\"<c>", "target": { "kind": "review" } });
        assert!(matches!(entry_of(&odd), Some(Entry::Post(Notice { tag, .. })) if tag == "agents"));
        assert_eq!(entry_of(&json!({ "seq": 4, "withdraw": format!("room:{ROOM}") })), Some(Entry::Withdraw(format!("room:{ROOM}"))));
        for bad in [json!({ "withdraw": "" }), json!({ "withdraw": "Room One" }), json!({ "withdraw": "x".repeat(65) })] {
            assert_eq!(entry_of(&bad), None, "{bad}");
        }
    }

    #[test]
    fn the_feeds_prefs_say_what_the_app_may_tell_by_itself_and_a_daemon_without_them_leaves_everything_on() {
        assert_eq!(prefs_of(&json!({ "cursor": "abcd0123.1" })), Prefs::default());
        let prefs = prefs_of(&json!({ "prefs": { "locale": "pt-BR", "enabled": true, "held": true, "pausedUntil": 1_800_000_000_000u64, "badge": false, "silent": false,
            "kinds": { "agents-live": false, "update": true, "service": true } } }));
        assert_eq!(prefs, Prefs { locale: Locale::PtBr, enabled: true, held: true, paused_until: 1_800_000_000_000, badge: false, silent: false, agents_live: false, update: true, service: true });
        // Paused: nothing of the app's own is told; and a kind turned off stays off once the pause ends.
        assert!(!prefs.tells(prefs.update));
        let resumed = Prefs { held: false, ..prefs };
        assert!(resumed.tells(resumed.update));
        assert!(!resumed.tells(resumed.agents_live));
        assert!(!Prefs { enabled: false, ..Prefs::default() }.tells(true));
    }

    fn review(rows: Value, live: u64, rooms: u64) -> Value {
        json!({ "summary": { "live": live, "rooms": rooms }, "agents": rows })
    }

    #[test]
    fn the_summary_counts_live_agents_and_rooms_and_names_every_one_that_is_not() {
        let prefs = Prefs::default();
        let rows = json!([
            { "name": "Wren", "title": "Launch", "state": "live" }, { "name": "Oak", "title": "Launch", "state": "live" },
            { "name": "Fern", "title": "Ops", "state": "live" }, { "name": "Ash", "title": "Ops", "state": "live" },
        ]);
        assert_eq!(
            summary(&review(rows, 4, 2), true, &prefs),
            Some(Notice { title: "4 agents live in 2 rooms".into(), body: "All listening. Click to review them.".into(), target: Target::Review, tier: Tier::Info, tag: "agents-live".into(), silent: true })
        );
        let rows = json!([
            { "name": "Wren", "title": "Launch", "state": "live" },
            { "name": "Oak\u{202E}", "title": "Ops", "state": "failed" }, { "name": "Fern", "title": null, "state": "paused" },
            { "name": "Ash", "title": "Ops", "state": "starting" },
        ]);
        let notice = summary(&review(rows.clone(), 1, 1), true, &prefs).unwrap();
        assert_eq!(notice.title, "1 agent live in 1 room");
        assert_eq!(notice.body, "Did not come back: Oak in Ops. Paused: Fern. Still starting: Ash in Ops. Click to review.");
        // Where a click reaches nothing, the copy sends the person to the tray instead.
        assert_eq!(summary(&review(rows.clone(), 1, 1), false, &prefs).unwrap().body, "Did not come back: Oak in Ops. Paused: Fern. Still starting: Ash in Ops. Choose Review your agents… in the tray.");
        assert_eq!(summary_body(&[], false, Locale::En), "All listening. Choose Review your agents… in the tray.");
        assert_eq!(summary(&review(json!([{ "name": "Oak", "title": "Ops", "state": "failed" }]), 0, 0), true, &prefs).unwrap().title, "No agents are live");
        // In the page's language, and with a sound when the person asked for one on every notification.
        let pt = summary(&review(rows, 1, 1), true, &Prefs { locale: Locale::PtBr, silent: false, ..Prefs::default() }).unwrap();
        assert_eq!(pt.title, "1 agente ativo em 1 sala");
        assert_eq!(pt.body, "Não voltou: Oak em Ops. Pausado: Fern. Ainda iniciando: Ash em Ops. Clique para revisar.");
        assert!(!pt.silent);
        // Nothing bound: no notice at all.
        assert_eq!(summary(&review(json!([]), 0, 0), true, &prefs), None);
        assert_eq!(summary(&json!({}), true, &prefs), None);
    }

    #[test]
    fn denied_notification_permission_is_rechecked_without_reprompting_and_grants_are_cached() {
        let mut cache = PermissionCache::default();
        let (mut state_calls, mut request_calls) = (0, 0);
        // First check: not granted yet, prompt denied.
        assert!(!cache.check(|| { state_calls += 1; false }, || { request_calls += 1; false }));
        assert_eq!((state_calls, request_calls, cache), (1, 1, PermissionCache::DeniedOnce));
        // Still denied: re-checks permission_state() without prompting again.
        assert!(!cache.check(|| { state_calls += 1; false }, || { request_calls += 1; true }));
        assert_eq!((state_calls, request_calls, cache), (2, 1, PermissionCache::DeniedOnce));
        // Granted in System Settings: takes effect immediately without restart.
        assert!(cache.check(|| { state_calls += 1; true }, || { request_calls += 1; false }));
        assert_eq!((state_calls, request_calls, cache), (3, 1, PermissionCache::Granted));
        // Once granted, stays cached without extra OS calls.
        assert!(cache.check(|| { state_calls += 1; false }, || { request_calls += 1; false }));
        assert_eq!((state_calls, request_calls, cache), (3, 1, PermissionCache::Granted));
    }

    #[test]
    fn the_reader_starts_at_the_end_posts_what_follows_and_makes_the_summary_due_on_start_and_reconnect() {
        let mut reader = Reader::default();
        let now = Instant::now();
        assert_eq!(reader.request(), ("/api/local/notifications".to_string(), 0));
        // The app starts: the first answer gives the cursor only, and the summary is due.
        assert!(reader.read(Ok(json!({ "cursor": "abcd0123.4", "notifications": [] })), now).is_empty());
        assert!(reader.summary_due());
        // While the summary is due, the feed is read without waiting (its reviews go every EVERY).
        assert_eq!(reader.request(), ("/api/local/notifications?after=abcd0123.4&wait=0".to_string(), 0));
        assert_eq!(reader.pause(), EVERY);
        // Agents still starting: the summary waits, up to SETTLE.
        let starting = review(json!([{ "name": "Wren", "title": "Launch", "state": "starting" }]), 0, 0);
        assert_eq!(reader.reviewed(Ok(starting.clone()), now + Duration::from_secs(5), true), None);
        assert!(reader.summary_due());
        assert_eq!(reader.reviewed(Err("not running".into()), now + Duration::from_secs(10), true), None);
        let live = review(json!([{ "name": "Wren", "title": "Launch", "state": "live" }]), 1, 1);
        assert_eq!(reader.reviewed(Ok(live.clone()), now + Duration::from_secs(15), true).unwrap().title, "1 agent live in 1 room");
        assert!(!reader.summary_due());
        assert_eq!(reader.reviewed(Ok(live.clone()), now + Duration::from_secs(20), true), None, "posted once");
        // Then a long poll, read again at once when it answers.
        assert_eq!(reader.request(), ("/api/local/notifications?after=abcd0123.4&wait=20".to_string(), 20));
        assert!(reader.pause() < Duration::from_secs(1));
        // Entries after the cursor are posted, and a withdrawal takes one down.
        let posted = reader.read(
            Ok(json!({ "cursor": "abcd0123.6", "notifications": [
                { "title": "Launch", "body": "Alex: hi", "tier": "for-you", "tag": format!("room:{ROOM}"), "target": { "kind": "room", "roomId": ROOM } },
                { "withdraw": format!("room:{ROOM}") },
            ] })),
            now,
        );
        assert!(matches!(posted.as_slice(), [Entry::Post(Notice { tier: Tier::ForYou, .. }), Entry::Withdraw(tag)] if *tag == format!("room:{ROOM}")));
        // A read that fails keeps the cursor; the same daemon answering again is no reconnect.
        assert!(reader.read(Err("the bridge was slow".into()), now).is_empty());
        assert_eq!(reader.request(), ("/api/local/notifications?after=abcd0123.6&wait=20".to_string(), 20));
        assert_eq!(reader.pause(), FIRST_BACKOFF);
        assert!(reader.read(Ok(json!({ "cursor": "abcd0123.6", "notifications": [] })), now).is_empty());
        assert!(!reader.summary_due());
        // The daemon can't be reached, then a new one answers the old cursor with `reset`: due again, nothing posted.
        assert!(reader.read(Err("not running".into()), now).is_empty());
        assert!(reader.read(Ok(json!({ "cursor": "ffff0000.0", "reset": true, "notifications": [] })), now).is_empty());
        assert!(reader.summary_due());
        // A summary that waited SETTLE goes out anyway, naming who is still starting.
        assert_eq!(reader.reviewed(Ok(starting.clone()), now + SETTLE, true).unwrap().body, "Still starting: Wren in Launch. Click to review.");
        // Another daemon behind the same address (reset): due again, nothing from the stale cursor.
        let reset = reader.read(Ok(json!({ "cursor": "11112222.0", "reset": true, "notifications": [{ "title": "x", "target": { "kind": "app" } }] })), now);
        assert!(reset.is_empty());
        assert!(reader.summary_due());
    }

    #[test]
    fn the_summary_follows_the_persons_settings_as_the_feed_last_gave_them() {
        let now = Instant::now();
        let live = review(json!([{ "name": "Wren", "title": "Launch", "state": "live" }]), 1, 1);
        let answer = |prefs: Value| Ok(json!({ "cursor": "abcd0123.0", "notifications": [], "prefs": prefs }));
        // Turned off: the summary is due, read, and not posted.
        let mut reader = Reader::default();
        reader.read(answer(json!({ "kinds": { "agents-live": false } })), now);
        assert_eq!(reader.reviewed(Ok(live.clone()), now, true), None);
        assert!(!reader.summary_due());
        // Paused: the same.
        let mut reader = Reader::default();
        reader.read(answer(json!({ "held": true })), now);
        assert_eq!(reader.reviewed(Ok(live.clone()), now, true), None);
        // In the page's language otherwise.
        let mut reader = Reader::default();
        reader.read(answer(json!({ "locale": "pt-BR" })), now);
        assert_eq!(reader.reviewed(Ok(live), now, true).unwrap().body, "Todos ouvindo. Clique para revisar.");
    }

    #[test]
    fn failures_back_off_exponentially_to_a_minute_and_a_due_summary_whose_review_fails_is_given_up() {
        let mut backoff = Backoff::default();
        let waits: Vec<u64> = (0..6).map(|_| backoff.failed().as_secs()).collect();
        assert_eq!(waits, vec![5, 10, 20, 40, 60, 60]);
        backoff.succeeded();
        assert_eq!(backoff.failed(), FIRST_BACKOFF);
        // The feed: each failed read waits longer.
        let mut reader = Reader::default();
        let now = Instant::now();
        for expected in [5, 10, 20, 40, 60, 60] {
            reader.read(Err("not running".into()), now);
            assert_eq!(reader.pause(), Duration::from_secs(expected));
        }
        // The summary: a review that fails is read again only after its backoff, and the summary is dropped GIVE_UP after due.
        assert!(reader.read(Ok(json!({ "cursor": "abcd0123.0", "notifications": [] })), now).is_empty());
        assert!(reader.review_now(now));
        assert_eq!(reader.reviewed(Err("slow".into()), now, true), None);
        assert!(!reader.review_now(now + Duration::from_secs(4)));
        assert!(reader.review_now(now + FIRST_BACKOFF));
        assert_eq!(reader.reviewed(Err("slow".into()), now + FIRST_BACKOFF, true), None);
        assert!(!reader.review_now(now + FIRST_BACKOFF + Duration::from_secs(9)));
        assert!(reader.summary_due());
        assert_eq!(reader.reviewed(Err("slow".into()), now + SETTLE + GIVE_UP, true), None);
        assert!(!reader.summary_due(), "given up, not due forever");
        assert!(!reader.review_now(now + SETTLE + GIVE_UP + MAX_BACKOFF));
    }

    #[test]
    fn a_toast_says_what_the_notice_says_with_everything_from_a_room_escaped() {
        let mention = notice("Meshrooms · R&D <b>\"Launch\"</b>", "Alex mentioned you: it's 1 < 2", Target::Room(ROOM.into()), &format!("room:{ROOM}"));
        let link = open_link(&mention.target).unwrap();
        assert_eq!(link, format!("meshrooms://open?v=1&room={ROOM}"));
        assert_eq!(
            toast_xml(&mention, ("Open", "Pause for 1 hour"), Some(&link), true),
            format!(
                "<toast><visual><binding template=\"ToastGeneric\"><text>Meshrooms · R&amp;D &lt;b&gt;&quot;Launch&quot;&lt;/b&gt;</text>\
                 <text>Alex mentioned you: it&apos;s 1 &lt; 2</text></binding></visual>\
                 <actions><action content=\"Open\" arguments=\"meshrooms://open?v=1&amp;room={ROOM}\" activationType=\"protocol\"/>\
                 <action content=\"Pause for 1 hour\" arguments=\"pause\" activationType=\"foreground\"/></actions></toast>"
            )
        );
        // Someone at a door: it stays until dismissed, which needs a button to end it. A development build has no Open button.
        let join = Notice { tier: Tier::Urgent, tag: format!("join:{ROOM}"), ..notice("Meshrooms · Launch", "Sam asked to join.", Target::Room(ROOM.into()), "") };
        assert_eq!(
            toast_xml(&join, ("Open", "Pause for 1 hour"), None, false),
            "<toast scenario=\"reminder\"><visual><binding template=\"ToastGeneric\"><text>Meshrooms · Launch</text><text>Sam asked to join.</text></binding></visual>\
             <actions><action content=\"\" arguments=\"dismiss\" activationType=\"system\"/></actions></toast>"
        );
        // Good to know: silent, and nothing to press.
        let quiet = Notice { tier: Tier::Info, silent: true, ..notice("Meshrooms · Update ready", "x", Target::Home, "update") };
        assert_eq!(
            toast_xml(&quiet, ("Abrir", "Pausar por 1 hora"), None, false),
            "<toast><visual><binding template=\"ToastGeneric\"><text>Meshrooms · Update ready</text><text>x</text></binding></visual><audio silent=\"true\"/></toast>"
        );
        assert_eq!(open_link(&Target::Approvals).as_deref(), Some("meshrooms://open?v=1&window=approvals"));
        // The Remote control window has no link: its Open button is the running app's to follow.
        assert_eq!(open_link(&Target::Remote), None);
        let remote = Notice { tier: Tier::Info, silent: true, ..notice("Meshrooms · Remote control", "A prompt is running.", Target::Remote, "remote") };
        assert!(toast_xml(&remote, ("Open", "Pause for 1 hour"), Some(OPEN_HERE), false)
            .contains(r#"<action content="Open" arguments="open" activationType="foreground"/>"#));
    }

    /// For real, on a desktop someone is signed in to: `MESHROOMS_TEST_TOASTS=1 cargo test windows_takes`. Three toasts
    /// flash by under PowerShell's name, as a development build's do, each taken down again at once. Without the
    /// variable it checks nothing: a build machine has no notification center to show them in.
    #[cfg(windows)]
    #[test]
    fn windows_takes_the_toasts_under_their_tags_and_takes_them_down_again() {
        if std::env::var_os("MESHROOMS_TEST_TOASTS").is_none() {
            return;
        }
        use windows::core::HSTRING;
        use windows::UI::Notifications::ToastNotificationManager;
        let id = toast::POWERSHELL_APP_ID;
        let listed = |tag: &str| -> bool {
            let history = ToastNotificationManager::History().and_then(|history| history.GetHistoryWithId(&HSTRING::from(id))).expect("the toast history");
            history.into_iter().any(|toast| toast.Tag().is_ok_and(|found| found.to_string() == tag))
        };
        let wait = || std::thread::sleep(Duration::from_millis(700));
        let room = Target::Room(ROOM.into());
        let cases = [
            (Notice { tier: Tier::ForYou, ..notice("Meshrooms · Check <1>", "Alex mentioned you: it's \"a & b\"", room.clone(), "check-for-you") }, open_link(&room), true),
            (Notice { tier: Tier::Urgent, ..notice("Meshrooms · Check", "Sam asked to join.", room.clone(), "check-urgent") }, None, false),
            (Notice { tier: Tier::Info, silent: true, ..notice("Meshrooms · Check", "Good to know.", Target::Home, "check-info") }, None, false),
        ];
        for (notice, link, pause) in cases {
            let xml = toast_xml(&notice, ("Open", "Pause for 1 hour"), link.as_deref(), pause);
            toast::show(id, &xml, &notice.tag, |_| {}).unwrap_or_else(|error| panic!("{}: {error:?}", notice.tag));
            wait();
            assert!(listed(&notice.tag), "{} is shown", notice.tag);
            // The same tag again replaces it: still one.
            toast::show(id, &xml, &notice.tag, |_| {}).unwrap_or_else(|error| panic!("{} again: {error:?}", notice.tag));
            wait();
            toast::remove(id, &notice.tag).unwrap_or_else(|error| panic!("removing {}: {error:?}", notice.tag));
            wait();
            assert!(!listed(&notice.tag), "{} was taken down", notice.tag);
        }
    }
}
