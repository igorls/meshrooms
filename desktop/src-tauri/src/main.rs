#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Tray app that keeps this machine's agent daemon running (internal/docs/design/machine-daemon.md, "Lifecycle: one
//! owner"). The app never runs the daemon itself: it drives the bridge's own CLI, and the daemon's lock stays the one
//! owner. The app's login item starts the app; the app starts the daemon whenever it isn't running, unless the person
//! stopped it from the tray. Quitting the app leaves the daemon running.

mod add;
mod approvals;
mod bridge;
mod control;
mod home;
mod join;
mod links;
mod pair;
mod login;
mod remote;
mod notify;
mod review;
mod runtime;
mod text;
mod update;

use bridge::Bridge;
use login::LoginState;
use serde_json::Value;
use std::env;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent, Wry};

const POLL: Duration = Duration::from_secs(10);
/// After an automatic start fails, the next one waits this long instead of retrying at every poll.
const START_BACKOFF: Duration = Duration::from_secs(60);
/// How long an error from an action stays on the status line before polls may replace it.
const NOTICE_FOR: Duration = Duration::from_secs(60);
/// Started by the login item: tray only, no window and no activation.
const BACKGROUND: &str = "--background";
/// The app starts the daemon with its approval routes on, which only the Approvals window uses (approvals.rs).
const DAEMON_START: [&str; 3] = ["daemon", "start", "--approvals"];

struct Shell {
    bridge: Mutex<Option<Arc<Bridge>>>,
    /// The person stopped the daemon from the tray: it is not started again until they start it.
    held: AtomicBool,
    /// Daemon actions and polls run one at a time.
    work: Mutex<()>,
    failed_start: Mutex<Option<Instant>>,
    /// The last error from an action or an automatic start, kept on the status line for `NOTICE_FOR`.
    notice: Mutex<Option<(Instant, String)>>,
    log_dir: Mutex<Option<PathBuf>>,
    rooms_shown: Mutex<Vec<String>>,
    home: Mutex<home::Home>,
    status: MenuItem<Wry>,
    rooms: Submenu<Wry>,
    personal_rooms: Submenu<Wry>,
    personal_rooms_shown: Mutex<Option<String>>,
    /// "Approvals…", with the count of what waits, and the count it last showed.
    approvals: MenuItem<Wry>,
    approvals_shown: Mutex<Option<u64>>,
    start: MenuItem<Wry>,
    stop: MenuItem<Wry>,
    login: CheckMenuItem<Wry>,
    /// "Check for updates" or "Restart to update" (update.rs).
    update: MenuItem<Wry>,
    /// "Pause notifications", which says so while they are paused.
    pause: Submenu<Wry>,
    /// How much waits for the person (approvals, mentions, people at a door), as the tray shows it; and what it last drew.
    attention: AtomicU64,
    attention_shown: Mutex<Option<u64>>,
    /// The person was told that the background service is down, and not yet that it is back.
    service_told: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn bridge(app: &AppHandle) -> Result<Arc<Bridge>, String> {
    let shell = app.state::<Shell>();
    let mut slot = lock(&shell.bridge);
    if let Some(bridge) = slot.as_ref() {
        return Ok(bridge.clone());
    }
    let bundled = app.path().resource_dir().ok().map(|dir| dir.join("bridge"));
    let bridge = Arc::new(bridge::resolve(bundled)?);
    *slot = Some(bridge.clone());
    Ok(bridge)
}

fn cli(app: &AppHandle, args: &[&str]) -> Result<Value, String> {
    bridge::cli(&*bridge(app)?, args)
}

/// Keeps `error` on the status line for a minute, so the next poll doesn't hide it.
fn notify(app: &AppHandle, error: &str) {
    *lock(&app.state::<Shell>().notice) = Some((Instant::now(), text::clean(error, 120)));
}

/// The status line, the tooltip, the Start/Stop items and, when it is open, the window. A recent error stays shown.
fn report(app: &AppHandle, running: Option<bool>, line: &str) {
    let shell = app.state::<Shell>();
    let notice = lock(&shell.notice).as_ref().filter(|(at, _)| at.elapsed() < NOTICE_FOR).map(|(_, notice)| notice.clone());
    let line = notice.as_deref().unwrap_or(line);
    #[cfg(debug_assertions)]
    eprintln!("tray status: {} (running: {running:?})", text::clean(line, 120));
    let _ = shell.status.set_text(text::label(line, 90));
    // Unknown (an error) leaves Start and Stop as the last poll set them.
    if let Some(running) = running {
        let _ = shell.start.set_enabled(!running);
        let _ = shell.stop.set_enabled(running);
    }
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(tooltip(line, shell.attention.load(Ordering::Relaxed))));
    }
    let mut home = lock(&shell.home);
    home.running = running;
    home.detail = text::clean(line, 120);
    home.problem = notice.clone().or_else(|| running.is_none().then(|| text::clean(line, 300))).filter(|text| !text.is_empty());
}

/// The tray's tooltip: the status line and, while something waits for the person, how much.
fn tooltip(line: &str, attention: u64) -> String {
    let line = text::clean(line, 100);
    if attention == 0 { format!("Meshrooms: {line}") } else { format!("Meshrooms: {attention} waiting for you · {line}") }
}

/// The tray's mark, with a dot in its corner while something waits for the person. macOS keeps its template mark (the
/// menu bar recolors it, a dot included) and shows the count beside it instead.
fn tray_image(attention: bool) -> tauri::Result<Image<'static>> {
    let base = if cfg!(target_os = "macos") {
        Image::from_bytes(include_bytes!("../icons/tray.png"))?
    } else {
        Image::from_bytes(include_bytes!("../icons/tray-color.png"))?
    };
    if !attention || cfg!(target_os = "macos") {
        return Ok(base);
    }
    let (width, height) = (base.width(), base.height());
    Ok(Image::new_owned(dotted(base.rgba(), width, height), width, height))
}

/// `rgba` with a filled dot in its top right corner, and a clear ring around the dot so it stands off the mark.
fn dotted(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut out = rgba.to_vec();
    let size = width.min(height) as f32;
    let (radius, cx, cy) = (size * 0.24, width as f32 - size * 0.26, size * 0.26);
    for y in 0..height {
        for x in 0..width {
            let distance = ((x as f32 + 0.5 - cx).powi(2) + (y as f32 + 0.5 - cy).powi(2)).sqrt();
            let at = ((y * width + x) * 4) as usize;
            if at + 4 > out.len() {
                continue;
            }
            if distance <= radius {
                out[at..at + 4].copy_from_slice(&[229, 72, 77, 255]);
            } else if distance <= radius + size * 0.07 {
                out[at + 3] = 0;
            }
        }
    }
    out
}

/// What waits for the person, on the tray: approvals in the app, and in their rooms what is addressed to them and who
/// is at a door. Nothing when they turned the count off (the Notifications page of Settings).
fn show_attention(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let waiting = {
        let home = lock(&shell.home);
        home.approvals.unwrap_or(0) + home.rooms.as_ref().map_or(0, |rooms| rooms.iter().map(|room| room.mentions + room.waiting as u64).sum::<u64>())
    };
    let shown = if notify::prefs(app).badge { waiting } else { 0 };
    shell.attention.store(shown, Ordering::Relaxed);
    let mut last = lock(&shell.attention_shown);
    if *last == Some(shown) {
        return;
    }
    #[cfg(debug_assertions)]
    eprintln!("tray attention: {shown}");
    if let Some(tray) = app.tray_by_id("main") {
        #[cfg(target_os = "macos")]
        let _ = tray.set_title((shown > 0).then(|| shown.min(99).to_string()));
        #[cfg(not(target_os = "macos"))]
        if let Ok(image) = tray_image(shown > 0) {
            let _ = tray.set_icon(Some(image));
        }
    }
    *last = Some(shown);
}

/// The person's notification settings changed (notify.rs reads them with the feed): the Pause item says whether they are
/// paused, and the tray's count follows its switch.
pub(crate) fn notify_prefs_changed(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let _ = shell.pause.set_text(if notify::prefs(app).paused_until > 0 { "Notifications are paused" } else { "Pause notifications" });
    show_attention(app);
}

/// One room per row of `bindings --json`: a submenu titled with the room and its wake state, holding the details.
fn room_rows(list: &Value) -> Vec<(String, Vec<String>)> {
    let rows = list["bindings"].as_array().cloned().unwrap_or_default();
    rows.iter()
        .map(|row| {
            let field = |name: &str| row[name].as_str().map(|value| text::clean(value, 60)).filter(|value| !value.is_empty());
            let state = if row["closed"].is_string() {
                "closed".to_string()
            } else if row["retired"].is_string() {
                "retired".to_string()
            } else {
                row["wakes"]["state"].as_str().map(|state| text::clean(state, 16)).unwrap_or_else(|| "unknown".into())
            };
            let title = field("title").unwrap_or_else(|| "Untitled room".into());
            let mut details = Vec::new();
            if let Some(agent) = field("agent") {
                details.push(format!("Agent: {agent}"));
            }
            match row["wakes"]["reason"].as_str().map(|reason| text::clean(reason, 80)).filter(|reason| !reason.is_empty()) {
                Some(reason) => details.push(format!("Wakes: {state} ({reason})")),
                None => details.push(format!("Wakes: {state}")),
            }
            details.push(format!("Last wake: {}", row["lastWake"].as_str().map(text::when).unwrap_or_else(|| "never".into())));
            if let Some(harness) = field("harness") {
                details.push(format!("Harness: {harness}"));
            }
            (format!("{title}: {state}"), details)
        })
        .collect()
}

fn show_rooms(app: &AppHandle, rows: Result<Vec<(String, Vec<String>)>, String>) {
    let shell = app.state::<Shell>();
    let rows = rows.unwrap_or_else(|error| vec![(format!("Rooms unavailable: {}", text::clean(&error, 70)), Vec::new())]);
    let rows = if rows.is_empty() { vec![("No agents on this machine yet".to_string(), Vec::new())] } else { rows };
    let signature: Vec<String> = rows.iter().map(|(title, details)| format!("{title}\n{}", details.join("\n"))).collect();
    let mut shown = lock(&shell.rooms_shown);
    if *shown == signature {
        return;
    }
    #[cfg(debug_assertions)]
    eprintln!("tray rooms: {signature:?}");
    let menu = &shell.rooms;
    for item in menu.items().unwrap_or_default() {
        let _ = menu.remove(&item);
    }
    for (title, details) in &rows {
        let label = text::label(title, 70);
        let added = if details.is_empty() {
            MenuItem::new(app, label, false, None::<&str>).and_then(|item| menu.append(&item))
        } else {
            let mut items: Vec<MenuItem<Wry>> = details.iter().filter_map(|line| MenuItem::new(app, text::label(line, 100), false, None::<&str>).ok()).collect();
            if let Ok(manage) = MenuItem::with_id(app, "bridges", "Manage automatic replies…", true, None::<&str>) {
                items.push(manage);
            }
            let refs: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = items.iter().map(|item| item as &dyn tauri::menu::IsMenuItem<Wry>).collect();
            Submenu::with_items(app, label, true, &refs).and_then(|submenu| menu.append(&submenu))
        };
        if added.is_err() {
            return;
        }
    }
    if let Ok(sep) = PredefinedMenuItem::separator(app) {
        let _ = menu.append(&sep);
    }
    if let Ok(item) = MenuItem::with_id(app, "bridges", "Enable / manage Hermes automatic replies…", true, None::<&str>) {
        let _ = menu.append(&item);
    }
    *shown = signature;
}

fn show_personal_rooms(app: &AppHandle, result: Result<Vec<home::Room>, String>) {
    let shell = app.state::<Shell>();
    let signature = format!("{result:?}");
    {
        let mut home = lock(&shell.home);
        home.rooms = result.as_ref().ok().cloned();
        home.rooms_problem = result.as_ref().err().map(|error| text::clean(error, 160));
    }
    let mut shown = lock(&shell.personal_rooms_shown);
    if shown.as_deref() == Some(&signature) { return; }
    let menu = &shell.personal_rooms;
    for item in menu.items().unwrap_or_default() { let _ = menu.remove(&item); }
    match result {
        Ok(rooms) if !rooms.is_empty() => for room in rooms {
            let note = if room.waiting > 0 { format!(" · {} waiting to join", room.waiting) }
                else if room.mentions > 0 { format!(" · {} unread, {} mentions", room.unread, room.mentions) }
                else if room.unread > 0 { format!(" · {} unread", room.unread) }
                else if room.state == "waiting" { " · awaiting approval".into() } else { String::new() };
            if MenuItem::with_id(app, format!("room:{}", room.id), text::label(&format!("{}{note}", room.title), 110), true, None::<&str>)
                .and_then(|item| menu.append(&item)).is_err() { return; }
        },
        result => {
            let label = if result.is_ok() { "No rooms paired yet" } else { "Rooms unavailable — refresh desktop status" };
            if MenuItem::new(app, label, false, None::<&str>).and_then(|item| menu.append(&item)).is_err() { return; }
        }
    }
    *shown = Some(signature);
}

#[cfg(target_os = "linux")]
fn linux_app_exe(exe: PathBuf, appimage: Option<&std::ffi::OsStr>, appdir: Option<&std::ffi::OsStr>) -> PathBuf {
    // Inside an AppImage, current_exe() points into a temporary FUSE mount (/tmp/.mount_*) that disappears on reboot.
    // Prefer $APPIMAGE only when it is an absolute existing file and current_exe() lives inside $APPDIR.
    if let (Some(image), Some(dir)) = (appimage.map(PathBuf::from), appdir.map(PathBuf::from)) {
        if image.is_absolute() && image.is_file() && dir.is_absolute() && exe.starts_with(&dir) {
            return image;
        }
    }
    exe
}

fn app_exe() -> Result<PathBuf, String> {
    let exe = env::current_exe().map_err(|error| format!("Cannot locate the Meshrooms app: {error}"))?;
    #[cfg(target_os = "linux")]
    let exe = linux_app_exe(exe, env::var_os("APPIMAGE").as_deref(), env::var_os("APPDIR").as_deref());
    Ok(exe)
}

fn show_login(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let state = app_exe().and_then(|exe| login::state(&exe));
    let (checked, enabled, label) = match state {
        Ok(LoginState::App) => (true, true, "Start at login".to_string()),
        Ok(LoginState::Headless) => (false, true, "Start at login (now the daemon starts on its own)".to_string()),
        Ok(LoginState::Off) => (false, true, "Start at login".to_string()),
        Err(error) => (false, false, format!("Start at login: {}", text::clean(&error, 60))),
    };
    #[cfg(debug_assertions)]
    eprintln!("tray login: {label} (checked: {checked}, enabled: {enabled})");
    let _ = shell.login.set_checked(checked);
    let _ = shell.login.set_enabled(enabled);
    let _ = shell.login.set_text(text::label(&label, 90));
    let mut home = lock(&shell.home);
    home.login_on = checked;
    home.login_enabled = enabled;
    home.login_label = label;
}

/// Whether this run of the app has succeeded in running its bridge's `daemon status` once (see `refresh_locked`).
static BRIDGE_INSTALLED: AtomicBool = AtomicBool::new(false);
/// Prevents overlapping background `/api/local/app/account-status` poll threads when network calls are slow.
static ACCOUNT_POLL_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct AtomicFlagReset(&'static AtomicBool);
impl Drop for AtomicFlagReset {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// One poll: starts the daemon when it should run, then shows its status, the rooms and the login item. Callers hold `work`.
fn refresh_locked(app: &AppHandle) {
    let shell = app.state::<Shell>();
    // From the daemon itself while it runs; the CLI when it doesn't (or is too old to say), which is when it may be started.
    // The first refresh of each run asks the CLI anyway: `daemon status` installs this app's bridge into ~/.meshrooms/bin
    // (an update's new one), and nothing else the app runs while the daemon answers would. Only latch once it succeeds.
    let mut status = if BRIDGE_INSTALLED.load(Ordering::Acquire) {
        daemon_answer("/api/local/app/status", 10).or_else(|_| cli(app, &["daemon", "status"]))
    } else {
        let first = cli(app, &["daemon", "status"]);
        if first.is_ok() {
            BRIDGE_INSTALLED.store(true, Ordering::Release);
        }
        first
    };
    let stopped = matches!(&status, Ok(status) if status["running"] != Value::Bool(true));
    let waiting = lock(&shell.failed_start).is_some_and(|at| at.elapsed() < START_BACKOFF);
    if stopped && !shell.held.load(Ordering::Relaxed) && !waiting {
        {
            let mut home = lock(&shell.home);
            home.pending += 1;
            home.activity = "Starting the background connection…".into();
        }
        report(app, Some(false), "Starting the daemon…");
        match cli(app, &DAEMON_START) {
            Ok(_) => {
                *lock(&shell.failed_start) = None;
                status = cli(app, &["daemon", "status"]);
            }
            Err(error) => {
                *lock(&shell.failed_start) = Some(Instant::now());
                notify(app, &format!("The daemon did not start: {error}"));
                status = cli(app, &["daemon", "status"]);
                // Nobody may be looking at the tray: say it once, until the service is back.
                if !shell.service_told.swap(true, Ordering::Relaxed) {
                    notify::service_down(app);
                }
            }
        }
        let mut home = lock(&shell.home);
        home.pending -= 1;
        if home.pending == 0 { home.activity.clear(); }
    }
    match &status {
        Ok(status) => {
            // What waits for the person's approval: `daemon status` counts it, with no command of its own.
            if let Some(waiting) = status["approvalsWaiting"].as_u64() {
                show_approvals(app, waiting);
            }
            // Whether remote control is on here, for the status window's Remote control button (off until turned on).
            lock(&shell.home).remote = status["remoteControl"]["enabled"].as_bool();
            if let Some(dir) = status["log"].as_str().map(Path::new).and_then(Path::parent).filter(|dir| dir.is_absolute()) {
                *lock(&shell.log_dir) = Some(dir.to_path_buf());
            }
            if status["running"] == Value::Bool(true) {
                if shell.service_told.swap(false, Ordering::Relaxed) {
                    notify::service_up(app);
                }
                let version = status["version"].as_str().map(|version| format!(" (bridge {})", text::clean(version, 24))).unwrap_or_default();
                report(app, Some(true), &format!("Daemon running{version}"));
            } else if shell.held.load(Ordering::Relaxed) {
                report(app, Some(false), "Daemon stopped from the tray");
            } else {
                report(app, Some(false), "Daemon not running");
            }
        }
        Err(error) => report(app, None, &text::clean(error, 120)),
    }
    // Align read timeout with the daemon's 90 s `/api/local/app/bindings` timeout (Windows WMI table refresh takes up to 60 s).
    show_rooms(app, daemon_answer("/api/local/app/bindings", 90).or_else(|_| cli(app, &["bindings", "--json"])).map(|list| room_rows(&list)));
    // The shell needs summaries only. The CLI additionally looks up a process per room on Windows.
    let summaries = proven_endpoint().and_then(|(port, token)| {
        let result = loopback_http_json(port, "GET", "/api/local/rooms", Some(&token))?;
        home::rooms(&result["rooms"])
    });
    show_personal_rooms(app, summaries.or_else(|_| cli(app, &["person", "rooms", "--json"]).and_then(|list| home::rooms(&list))));
    show_attention(app);
    show_login(app);
    // Network account status check runs off the main refresh path so it never delays local startup; at most one in flight.
    if ACCOUNT_POLL_IN_FLIGHT.compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed).is_ok() {
        let account_app = app.clone();
        std::thread::spawn(move || {
            let _guard = AtomicFlagReset(&ACCOUNT_POLL_IN_FLIGHT);
            // The daemon asks the account service itself; one that couldn't reach it is not asked again through the CLI.
            let account = match daemon_answer("/api/local/app/account-status", 45) {
                Ok(account) => Ok(account),
                Err(Some(error)) => Err(error),
                Err(None) => cli(&account_app, &["person", "account-status", "--json"]),
            };
            if let Ok(account) = account {
                lock(&account_app.state::<Shell>().home).account = Some(account);
            }
        });
    }
}

/// The tray's "Approvals…" item, with the count of requests waiting.
fn show_approvals(app: &AppHandle, waiting: u64) {
    let shell = app.state::<Shell>();
    lock(&shell.home).approvals = Some(waiting);
    let mut shown = lock(&shell.approvals_shown);
    if *shown == Some(waiting) {
        return;
    }
    #[cfg(debug_assertions)]
    eprintln!("tray approvals: {waiting} waiting");
    if shell.approvals.set_text(approvals::tray_label(waiting)).is_ok() {
        *shown = Some(waiting);
    }
}

/// Runs `action` off the main thread, after any poll or action in progress, then refreshes.
fn act(app: &AppHandle, activity: &'static str, action: impl FnOnce(&AppHandle) -> Result<(), String> + Send + 'static) {
    {
        let shell = app.state::<Shell>();
        let mut home = lock(&shell.home);
        home.pending += 1;
        home.activity = activity.into();
    }
    let app = app.clone();
    thread::spawn(move || {
        let shell = app.state::<Shell>();
        let _turn = lock(&shell.work);
        *lock(&shell.notice) = None;
        if let Err(error) = action(&app) {
            notify(&app, &error);
        }
        refresh_locked(&app);
        let mut home = lock(&shell.home);
        home.pending -= 1;
        if home.pending == 0 { home.activity.clear(); }
    });
}

fn start_daemon(app: &AppHandle) {
    app.state::<Shell>().held.store(false, Ordering::Relaxed);
    *lock(&app.state::<Shell>().failed_start) = None;
    act(app, "Starting the background connection…", |app| {
        let result = cli(app, &DAEMON_START);
        // A failed manual retry gets the same backoff as an automatic start; the refresh must not start it twice.
        *lock(&app.state::<Shell>().failed_start) = result.is_err().then(Instant::now);
        result.map(drop)
    });
}

fn stop_daemon(app: &AppHandle) {
    // Held first, so a poll between now and the stop can't start it again.
    app.state::<Shell>().held.store(true, Ordering::Relaxed);
    act(app, "Stopping the background connection…", |app| {
        let result = cli(app, &["daemon", "stop"]);
        // Held only while the daemon really is down; otherwise polls keep it running as before.
        let down = result.as_ref().is_ok_and(|result| result["stopped"] == Value::Bool(true) || result["running"] == Value::Bool(false));
        if !down {
            app.state::<Shell>().held.store(false, Ordering::Relaxed);
        }
        let result = result?;
        match result["reason"].as_str() {
            _ if down => Ok(()),
            Some(reason) => Err(format!("The daemon was not stopped: {reason}")),
            None => Err("The daemon was not stopped.".into()),
        }
    });
}

/// On: register the app's login item, then remove the bridge's own (`daemon uninstall`). If registering fails, nothing
/// is removed; if removing fails, `login::state` still reports Headless and the move is offered again. Off: remove the
/// app's.
fn toggle_login(app: &AppHandle) {
    act(app, "Updating start at login…", |app| {
        let exe = app_exe()?;
        let result = match login::state(&exe)? {
            LoginState::App => login::disable(),
            LoginState::Headless | LoginState::Off => login::enable(&exe).and_then(|()| cli(app, &["daemon", "uninstall"]).map(drop)),
        };
        result.map_err(|error| format!("Start at login: {error}"))
    });
}

/// `person open`: a one-time sign-in link to the local UI, which the daemon serves on 127.0.0.1, opened in the default
/// browser. The link carries a ticket, so only that address is ever opened.
fn open_meshrooms(app: &AppHandle) {
    open_meshrooms_at(app, None);
}

/// `person open [--room <room>]`: the local UI, at a room of the person's when `room` is given (a join link's room).
fn open_meshrooms_at(app: &AppHandle, room: Option<String>) {
    open_meshrooms_then(app, room, |_| {});
}

/// Select a cached personal room in the embedded workspace. A stale tray shortcut cannot join another room.
fn open_owned_room(app: &AppHandle, room: &str) -> Result<(), String> {
    let shell = app.state::<Shell>();
    {
        let mut home = lock(&shell.home);
        if !home.knows_room(room) {
            return Err("That room is no longer listed. Refresh desktop status and try again.".into());
        }
        home.target_room = Some(room.into());
        home.navigate_seq += 1;
        #[cfg(debug_assertions)]
        if env::var_os("MESHROOMS_DEV_OPENED").is_some() {
            eprintln!("tray: selected embedded room {room}");
        }
    }
    show_window(app);
    Ok(())
}

/// Direct loopback HTTP/1.1 request to `127.0.0.1:<port>` (plain local IPC, ~2ms vs ~2,200ms spawning a Bun CLI).
fn loopback_http_json(port: u16, method: &str, path: &str, bearer: Option<&str>) -> Result<Value, String> {
    // A bridge change can include process inspection and a guarded stop on Windows.
    let timeout = if path.starts_with("/api/local/app/bridges") { 15 } else { 3 };
    loopback_http_json_within(port, method, path, bearer, timeout)
}

/// `loopback_http_json`, waiting up to `timeout` seconds for each read: longer than the daemon may hold a long poll.
pub(crate) fn loopback_http_json_within(port: u16, method: &str, path: &str, bearer: Option<&str>, timeout: u64) -> Result<Value, String> {
    loopback_http_json_body(port, method, path, bearer, None, timeout)
}

/// Direct loopback HTTP/1.1 JSON request with optional JSON body (control-token authenticated desktop actions).
pub(crate) fn loopback_http_json_body(port: u16, method: &str, path: &str, bearer: Option<&str>, body_json: Option<&str>, timeout: u64) -> Result<Value, String> {
    use std::io::{Read, Write};
    use std::net::{Ipv4Addr, SocketAddrV4, TcpStream};
    let addr = std::net::SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(800))
        .map_err(|e| format!("Local service not reachable: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(timeout)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
    if let Some(token) = bearer {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    let payload = body_json.unwrap_or("");
    if method == "POST" {
        if body_json.is_some() {
            req.push_str("Content-Type: application/json\r\n");
        }
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).map_err(|e| format!("Write failed: {e}"))?;
    if !payload.is_empty() {
        stream.write_all(payload.as_bytes()).map_err(|e| format!("Write failed: {e}"))?;
    }
    let mut buf = Vec::with_capacity(2048);
    stream.read_to_end(&mut buf).map_err(|e| format!("Read failed: {e}"))?;
    let text = String::from_utf8_lossy(&buf);
    let (head, body) = text.split_once("\r\n\r\n").ok_or("Malformed local API response.")?;
    let status = head.lines().next().and_then(|l| l.split_whitespace().nth(1)).and_then(|s| s.parse::<u16>().ok()).unwrap_or(0);
    if !(200..300).contains(&status) {
        if status != 404 {
            if let Ok(parsed) = serde_json::from_str::<Value>(body.trim()) {
                if let Some(err) = parsed["error"].as_str().map(|e| text::clean(e, 200)).filter(|e| !e.is_empty()) {
                    return Err(err);
                }
            }
        }
        return Err(format!("Local API returned {status}."));
    }
    serde_json::from_str(body.trim()).map_err(|_| "Local API returned non-JSON.".to_string())
}

/// Constant-time byte-slice equality so HMAC proofs are never compared with short-circuiting `!=`.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Prove the local daemon before sending the control token. Neither credential reaches a webview.
pub(crate) fn proven_endpoint() -> Result<(u16, String), String> {
    let file = runtime::home()?.join(".meshrooms").join("daemon").join("local-api.json");
    let text = std::fs::read_to_string(&file).map_err(|_| "Local daemon endpoint not ready.".to_string())?;
    let record: Value = serde_json::from_str(&text).map_err(|_| "Endpoint file unreadable.".to_string())?;
    let port = record["port"].as_u64().and_then(|p| u16::try_from(p).ok()).filter(|&p| p > 0).ok_or("No port in endpoint file.")?;
    let pid = record["pid"].as_u64().ok_or("No pid in endpoint file.")?;
    let secret = record["secret"].as_str().filter(|s| s.len() >= 32).ok_or("No secret in endpoint file.")?;
    let mut nonce_bytes = [0u8; 24];
    getrandom::fill(&mut nonce_bytes).map_err(|_| "RNG failed.".to_string())?;
    let nonce = pair::encode(&nonce_bytes);
    let hello = loopback_http_json(port, "GET", &format!("/api/local/hello?nonce={nonce}"), None)?;
    let expected = pair::encode(&pair::hmac_sha256(secret.as_bytes(), format!("meshrooms-local-hello:{port}:{nonce}").as_bytes()));
    let proof_ok = hello["proof"].as_str().is_some_and(|proof| constant_time_eq(proof.as_bytes(), expected.as_bytes()));
    if hello["pid"].as_u64() != Some(pid) || !proof_ok {
        return Err("Local daemon identity check failed.".into());
    }
    let token = pair::encode(&pair::hmac_sha256(secret.as_bytes(), b"meshrooms-local-control"));
    Ok((port, token))
}

/// The daemon's own answer to one of the app's polls (`/api/local/app/status`, `bindings`, `account-status`): what the
/// bridge's CLI would print, without starting a bridge process for it every few seconds. `Err(None)`: the daemon can't be
/// proven (it isn't running) or doesn't know the route (an older one), so the CLI is asked instead, as before.
fn daemon_answer(path: &str, timeout: u64) -> Result<Value, Option<String>> {
    let (port, token) = proven_endpoint().map_err(|_| None)?;
    loopback_http_json_within(port, "GET", path, Some(&token), timeout).map_err(|error| (error != "Local API returned 404.").then_some(error))
}

fn direct_local_ticket(room: Option<&str>) -> Result<String, String> {
    let (port, token) = proven_endpoint()?;
    let answer = loopback_http_json(port, "POST", "/api/local/ticket", Some(&token))?;
    let raw_url = answer["url"].as_str().ok_or("No ticket URL returned.")?;
    let mut parsed = Url::parse(raw_url).map_err(|_| "Malformed ticket URL.".to_string())?;
    if let Some(id) = room {
        parsed.set_path(&format!("/r/{id}"));
    }
    let validated = local_link(parsed.as_str(), room)?;
    Ok(validated.to_string())
}

/// Ensures the daemon is running and obtains a validated loopback URL (`http://127.0.0.1:<port>/...#access=<ticket>`)
/// so the native chat shell can embed the local UI with sub-10ms warm latency and no duplicate daemon starts on cold boot.
pub(crate) fn shell_local_url(app: &AppHandle, room: Option<&str>) -> Result<String, String> {
    let shell = app.state::<Shell>();
    shell.held.store(false, Ordering::Relaxed);
    // Warm path (~3ms): bypass bridge mutex and Bun subprocess completely when daemon is already up.
    if let Ok(url) = direct_local_ticket(room) {
        return Ok(url);
    }
    // Cold path: synchronize with startup refresh so only one `daemon start` runs.
    let _guard = lock(&shell.work);
    if let Ok(url) = direct_local_ticket(room) {
        return Ok(url);
    }
    let started = cli(app, &DAEMON_START);
    *lock(&shell.failed_start) = started.is_err().then(Instant::now);
    started?;
    if let Ok(url) = direct_local_ticket(room) {
        return Ok(url);
    }
    let result = match room {
        Some(room) => cli(app, &["person", "open", "--room", room])?,
        None => cli(app, &["person", "open"])?,
    };
    let link = local_link(result["url"].as_str().ok_or("Meshrooms gave no link to open.")?, room)?;
    Ok(link.to_string())
}

/// `open_meshrooms_at`, then `after` once the open is done or failed.
fn open_meshrooms_then(app: &AppHandle, room: Option<String>, after: impl FnOnce(&AppHandle) + Send + 'static) {
    act(app, "Opening your rooms in the browser…", move |app| {
        let opened = (|| {
            // Choosing Open is an explicit request to run again, even after Stop from the tray. Do not make the
            // person start the service separately just to get back to their rooms.
            let shell = app.state::<Shell>();
            shell.held.store(false, Ordering::Relaxed);
            if cli(app, &["daemon", "status"])?["running"] != Value::Bool(true) {
                let started = cli(app, &DAEMON_START);
                *lock(&shell.failed_start) = started.is_err().then(Instant::now);
                started?;
            }
            let result = match &room {
                Some(room) => cli(app, &["person", "open", "--room", room])?,
                None => cli(app, &["person", "open"])?,
            };
            let link = local_link(result["url"].as_str().ok_or("Meshrooms gave no link to open.")?, room.as_deref())?;
            open_external(link.as_str()).map_err(|error| format!("Cannot open Meshrooms in the browser: {error}"))
        })();
        after(app);
        opened
    });
}

/// The bridge's sign-in link, only if it is this computer's local UI (plain HTTP on 127.0.0.1) at the page asked for:
/// the rooms, or exactly the room `room`.
fn local_link(link: &str, room: Option<&str>) -> Result<Url, String> {
    let url = Url::parse(link).map_err(|_| "Meshrooms gave a link that is not an address.".to_string())?;
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || !url.username().is_empty() || url.password().is_some() || url.query().is_some() {
        return Err("Meshrooms gave a link to somewhere other than this computer, so it was not opened.".into());
    }
    let wanted = room.map(|room| format!("/r/{room}")).unwrap_or_else(|| "/".into());
    if url.path() != wanted {
        return Err("Meshrooms gave a link to another page than the one asked for, so it was not opened.".into());
    }
    Ok(url)
}

/// Opens an address in the default browser. Development builds with `MESHROOMS_DEV_OPENED=<file>` append it to that file
/// instead, so checks can follow the link without a browser on the desktop. Never in a release.
fn open_external(url: &str) -> Result<(), String> {
    #[cfg(debug_assertions)]
    if let Some(file) = env::var_os("MESHROOMS_DEV_OPENED") {
        use std::io::Write;
        let mut out = std::fs::OpenOptions::new().create(true).append(true).open(file).map_err(|error| error.to_string())?;
        return writeln!(out, "{url}").map_err(|error| error.to_string());
    }
    tauri_plugin_opener::open_url(url, None::<&str>).map_err(|error| error.to_string())
}

fn open_logs(app: &AppHandle) {
    let dir = lock(&app.state::<Shell>().log_dir).clone().or_else(|| runtime::home().ok().map(|home| home.join(".meshrooms").join("daemon")));
    match dir.filter(|dir| dir.is_dir()) {
        Some(dir) => {
            if let Err(error) = tauri_plugin_opener::open_path(&dir, None::<&str>) {
                notify(app, &format!("Cannot open the logs folder: {error}"));
                report(app, None, "");
            }
        }
        None => {
            notify(app, "The daemon has no logs yet.");
            report(app, None, "");
        }
    }
}

/// Where the bundled status page is served: the CLI's dev server in development, else the app protocol.
fn app_origin(app: &AppHandle) -> Url {
    #[cfg(debug_assertions)]
    if let Some(url) = app.config().build.dev_url.clone() {
        return url;
    }
    let _ = app;
    Url::parse(if cfg!(windows) { "http://tauri.localhost/" } else { "tauri://localhost/" }).expect("static URL")
}

/// Left click opens the app. Right click keeps the native menu. A press does not open, so the window
/// does not appear before the click finishes. Windows also reports a double-click; opening again only focuses.
fn opens_on_tray_click(button: MouseButton, released: bool, double: bool) -> bool {
    button == MouseButton::Left && (released || double)
}

fn on_tray_click(app: &AppHandle, event: &TrayIconEvent) {
    let open = match event {
        TrayIconEvent::Click { button, button_state, .. } => opens_on_tray_click(
            *button,
            *button_state == tauri::tray::MouseButtonState::Up,
            false,
        ),
        TrayIconEvent::DoubleClick { button, .. } => opens_on_tray_click(*button, false, true),
        _ => false,
    };
    if open {
        show_window(app);
    }
}

pub fn open_side_panel(app: &AppHandle, panel: &str) {
    {
        let shell = app.state::<Shell>();
        let mut home = lock(&shell.home);
        home.side_panel = Some(panel.into());
        home.panel_seq += 1;
    }
    show_window(app);
}

fn show_window(app: &AppHandle) {
    let window = match app.get_webview_window("main") {
        Some(window) => window,
        None => match home::frame(
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Meshrooms")
                .inner_size(1240.0, 820.0)
                .min_inner_size(720.0, 520.0)
                .center(),
        )
        .build()
        {
            Ok(window) => window,
            Err(error) => return eprintln!("Cannot open the Meshrooms window: {error}"),
        },
    };
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// macOS: once `closing` goes and no other window is visible, the app is a tray app again, with no Dock icon left behind.
fn tray_only(closing: &tauri::Window) {
    #[cfg(target_os = "macos")]
    {
        let app = closing.app_handle();
        let others = app.webview_windows().into_values().any(|window| window.label() != closing.label() && window.is_visible().unwrap_or(false));
        if !others {
            let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = closing;
}

fn menu_action(app: &AppHandle, id: &str) {
    match id {
        "start" => start_daemon(app),
        "stop" => stop_daemon(app),
        "login" => toggle_login(app),
        "open" => open_meshrooms(app),
        "window" => show_window(app),
        "logs" => open_logs(app),
        "unpair" => pair::ask_unpair(app),
        "review" => review::show(app),
        "approvals" => approvals::show(app),
        "remote" => remote::show(app),
        "bridges" => open_side_panel(app, "bridges"),
        "refresh" => act(app, "Checking the background connection…", |_| Ok(())),
        "update" => update::act(app),
        "pause:hour" => pause_notifications(app, "hour"),
        "pause:tomorrow" => pause_notifications(app, "tomorrow"),
        "pause:off" => pause_notifications(app, "off"),
        "quit" => app.exit(0),
        _ => if let Some(room) = id.strip_prefix("room:") {
            if let Err(error) = open_owned_room(app, room) { notify(app, &error); }
        },
    }
}

/// The tray's Pause notifications: for an hour, until tomorrow morning, or not any more. The daemon keeps the setting
/// (`person notify-pause`), and the Notifications page of Settings shows the same pause.
fn pause_notifications(app: &AppHandle, choice: &'static str) {
    act(app, "Changing the notifications…", move |app| cli(app, &["person", "notify-pause", "--for", choice]).map(drop));
}

fn main() {
    let background = env::args().any(|arg| arg == BACKGROUND);
    let context = tauri::generate_context!();
    // The restart after an update (update.rs) carries the first launch's arguments, a deep link among them: it never
    // opens that link again, and comes back in the tray or with its window as the update decided.
    let restart = update::restarted_after_update(&context.package_info().version.to_string());
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // Development builds: `--dev-action=<menu id>` from a second launch runs that tray item, for checks without a mouse.
            #[cfg(debug_assertions)]
            if let Some(id) = args.iter().find_map(|arg| arg.strip_prefix("--dev-action=")) {
                return menu_action(app, id);
            }
            // Development builds: `--dev-pair-check=<words>` compares the browser's words with the waiting window,
            // `--dev-pair-confirm` presses the final Pair, `--dev-pair-reject` presses Reject, and `--dev-unpair-confirm`
            // presses Unpair; `--dev-join-confirm`, `--dev-join-browse` and `--dev-join-cancel` press the join window's
            // Join, Open in browser and Cancel, and `--dev-join-view` prints what that window shows; the
            // `--dev-approvals-*` flags press the Approvals window's Approve, Reject and Make this agent, and print what it
            // shows: checks of the native windows without a mouse, through the same code. Never in a release.
            #[cfg(debug_assertions)]
            {
                let result = if args.iter().any(|arg| arg == "--dev-pair-confirm") {
                    Some(pair::confirm(app))
                } else if let Some(words) = args.iter().find_map(|arg| arg.strip_prefix("--dev-pair-check=")) {
                    let view = lock(app.state::<Mutex<pair::Pairing>>().inner()).view(Instant::now());
                    if view["words"].as_str() == Some(words) {
                        eprintln!("pairing: words match");
                    } else {
                        eprintln!("pairing: words differ");
                    }
                    Some(Ok(()))
                } else if args.iter().any(|arg| arg == "--dev-unpair-confirm") {
                    Some(pair::unpair(app, false))
                } else if args.iter().any(|arg| arg == "--dev-pair-reject") {
                    pair::closed(app);
                    Some(Ok(()))
                } else if args.iter().any(|arg| arg == "--dev-join-confirm") {
                    Some(join::confirm(app, None))
                } else if args.iter().any(|arg| arg == "--dev-join-browse") {
                    Some(join::browse(app))
                } else if args.iter().any(|arg| arg == "--dev-join-cancel") {
                    join::closed(app);
                    if let Some(window) = app.get_webview_window(join::WINDOW) {
                        let _ = window.close();
                    }
                    Some(Ok(()))
                } else if args.iter().any(|arg| arg == "--dev-join-view") {
                    eprintln!("join view: {}", lock(app.state::<Mutex<join::Joining>>().inner()).view(Instant::now()));
                    Some(Ok(()))
                } else if let Some(which) = args.iter().find_map(|arg| arg.strip_prefix("--dev-notify-click=")) {
                    // Clicks a posted notification (`last`, or its index), through the same code as a real click.
                    Some(notify::dev_click(app, which))
                } else if args.iter().any(|arg| arg == "--dev-notify-real") {
                    // Posts the last notification again as a real one (one toast on the desktop).
                    Some(notify::dev_real(app))
                } else if let Some(index) = args.iter().find_map(|arg| arg.strip_prefix("--dev-review-pause=")) {
                    Some(review::dev_change(app, index, false, false))
                } else if let Some(index) = args.iter().find_map(|arg| arg.strip_prefix("--dev-review-resume=")) {
                    Some(review::dev_change(app, index, true, false))
                } else if let Some(index) = args.iter().find_map(|arg| arg.strip_prefix("--dev-review-resume-anyway=")) {
                    // Resume past the hold the list shows, as the confirm step's Resume anyway does.
                    Some(review::dev_change(app, index, true, true))
                } else if args.iter().any(|arg| arg == "--dev-review-view") {
                    eprintln!("review view: {}", review::dev_view(app));
                    Some(Ok(()))
                } else if let Some(which) = args.iter().find_map(|arg| arg.strip_prefix("--dev-approvals-approve=")) {
                    // Approve <id>:<digest>, the digest the window showed, as its Approve button sends it.
                    Some(approvals::dev_approve(app, which))
                } else if let Some(id) = args.iter().find_map(|arg| arg.strip_prefix("--dev-approvals-reject=")) {
                    Some(approvals::dev_reject(app, id))
                } else if let Some(file) = args.iter().find_map(|arg| arg.strip_prefix("--dev-approvals-custom-check=")) {
                    // The custom-command form, filled from a JSON file ({ name, command, model }), then Review.
                    Some(approvals::dev_custom_check(app, file))
                } else if args.iter().any(|arg| arg == "--dev-approvals-custom-make") {
                    // Make this agent, on the confirmation the window shows.
                    Some(approvals::dev_custom_make(app))
                } else if args.iter().any(|arg| arg == "--dev-approvals-view") {
                    eprintln!("approvals view: {}", approvals::dev_view(app));
                    Some(Ok(()))
                } else {
                    None
                };
                if let Some(result) = result {
                    if let Err(error) = result {
                        eprintln!("dev action: {error}");
                    }
                    return;
                }
            }
            // A deep link (forwarded to the deep-link plugin by this plugin's `deep-link` feature) shows its own window.
            if args.iter().any(|arg| arg.starts_with("meshrooms:")) {
                return;
            }
            if !args.iter().any(|arg| arg == BACKGROUND) {
                show_window(app);
            }
        }))
        // BEGIN M3 links: Windows/Linux forwarding also needs the owner's scheme config.
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri::plugin::Builder::<Wry, ()>::new("meshrooms-links").setup(move |app, _| {
            use tauri_plugin_deep_link::DeepLinkExt;
            let dispatcher = links::Dispatcher::new(app.clone());
            let live = dispatcher.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() { live.offer(url.as_str()); }
            });
            #[cfg(target_os = "linux")]
            if app.env().appimage.is_some() {
                // AppImage runs without package-manager .desktop installation; register meshrooms:// on launch.
                let _ = app.deep_link().register_all();
            }
            if restart.is_none() {
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    for url in urls { dispatcher.offer(url.as_str()); }
                }
            }
            Ok(())
        }).build())
        // END M3 links. macOS cold/live delivery uses the plugin's RunEvent::Opened.
        .plugin(tauri_plugin_opener::init())
        // In-app updates (update.rs), driven from Rust only: no window's capability grants any of its commands.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Mutex::new(update::Updating::default()))
        // Posted from Rust only (notify.rs): no window's capability grants any of its commands.
        .plugin(tauri_plugin_notification::init())
        // The pairing window's commands (pair.rs), the join window's (join.rs), the Review window's (review.rs) and the
        // Approvals window's (approvals.rs); each answers only to its own window.
        .manage(Mutex::new(pair::Pairing::default()))
        // The enrolment window's (control.rs): a browser asking to control this computer's agents.
        .manage(Mutex::new(control::Enrolment::default()))
        // The Remote control window's (remote.rs): the browsers that control this computer, and remote control's switch.
        .manage(Mutex::new(remote::Remote::default()))
        .manage(Mutex::new(join::Joining::default()))
        .manage(Mutex::new(review::Reviewing::default()))
        .manage(Mutex::new(approvals::Approving::default()))
        .manage(Mutex::new(notify::Posted::default()))
        // The person's notification settings as the feed last gave them (notify.rs).
        .manage(Mutex::new(notify::Prefs::default()))
        .invoke_handler(tauri::generate_handler![
            home::home_view, home::home_action, home::home_window, home::home_shell_url, home::home_bridges,
            home::home_account_login, home::home_account_unlock, home::home_account_sign_out,
            pair::pair_view, pair::pair_confirm, pair::pair_reject, pair::pair_cancel, pair::pair_unpair, pair::pair_close, pair::pair_open,
            control::control_view, control::control_check, control::control_verify, control::control_confirm, control::control_reject, control::control_close,
            remote::remote_view, remote::remote_switch, remote::remote_allow, remote::remote_trust, remote::remote_revoke, remote::remote_close,
            join::join_view, join::join_confirm, join::join_cancel, join::join_browse,
            review::review_view, review::review_pause, review::review_resume, review::review_close,
            approvals::approvals_view, approvals::approvals_approve, approvals::approvals_reject, approvals::approvals_custom_check, approvals::approvals_custom_make, approvals::approvals_custom_edit, approvals::approvals_close,
            links::notice_close,
        ])
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let status = MenuItem::with_id(app, "status", "Checking the daemon…", false, None::<&str>)?;
            let rooms = Submenu::with_id(app, "rooms", "Agent connections", true)?;
            let personal_rooms = Submenu::with_id(app, "personal-rooms", "Your rooms", true)?;
            let start = MenuItem::with_id(app, "start", "Start background service", false, None::<&str>)?;
            let stop = MenuItem::with_id(app, "stop", "Stop background service", false, None::<&str>)?;
            let login = CheckMenuItem::with_id(app, "login", "Start at login", false, false, None::<&str>)?;
            let approvals_item = MenuItem::with_id(app, "approvals", approvals::tray_label(0), true, None::<&str>)?;
            let update_item = MenuItem::with_id(app, "update", "Check for updates", false, None::<&str>)?;
            let pause_menu = Submenu::with_id_and_items(app, "pause", "Pause notifications", true, &[
                &MenuItem::with_id(app, "pause:hour", "For 1 hour", true, None::<&str>)?,
                &MenuItem::with_id(app, "pause:tomorrow", "Until tomorrow", true, None::<&str>)?,
                &MenuItem::with_id(app, "pause:off", "Resume now", true, None::<&str>)?,
            ])?;
            let menu = Menu::with_items(app, &[
                &status,
                &personal_rooms,
                &rooms,
                &PredefinedMenuItem::separator(app)?,
                &start,
                &stop,
                &login,
                &MenuItem::with_id(app, "open", "Open rooms in browser", true, None::<&str>)?,
                &MenuItem::with_id(app, "window", "Desktop status…", true, None::<&str>)?,
                &MenuItem::with_id(app, "review", "Review your agents…", true, None::<&str>)?,
                &approvals_item,
                &MenuItem::with_id(app, "remote", "Remote control…", true, None::<&str>)?,
                &pause_menu,
                &MenuItem::with_id(app, "logs", "Open logs folder", true, None::<&str>)?,
                &MenuItem::with_id(app, "unpair", "Unpair this computer…", true, None::<&str>)?,
                &PredefinedMenuItem::separator(app)?,
                &update_item,
                &MenuItem::with_id(app, "quit", "Quit (the daemon keeps running)", true, None::<&str>)?,
            ])?;
            app.manage(Shell {
                bridge: Mutex::new(None),
                held: AtomicBool::new(false),
                work: Mutex::new(()),
                failed_start: Mutex::new(None),
                notice: Mutex::new(None),
                log_dir: Mutex::new(None),
                rooms_shown: Mutex::new(Vec::new()),
                home: Mutex::new(home::Home::default()),
                status,
                rooms,
                personal_rooms,
                personal_rooms_shown: Mutex::new(None),
                approvals: approvals_item,
                approvals_shown: Mutex::new(None),
                start,
                stop,
                login,
                update: update_item,
                pause: pause_menu,
                attention: AtomicU64::new(0),
                attention_shown: Mutex::new(None),
                service_told: AtomicBool::new(false),
            });
            // macOS uses a monochrome template icon; Linux and Windows taskbars ignore template inversion and are
            // often dark, so they use the full-color tray mark for reliable contrast on both light and dark bars.
            let tray_icon = tray_image(false)?;
            TrayIconBuilder::with_id("main")
                .icon(tray_icon)
                .icon_as_template(cfg!(target_os = "macos"))
                .tooltip("Meshrooms")
                .menu(&menu)
                // Left click opens the window where the tray reports the click (macOS and Windows). Right click keeps this menu.
                // Linux libappindicator never emits TrayIconEvent, so both clicks still open this menu there.
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| on_tray_click(tray.app_handle(), &event))
                .on_menu_event(|app, event| menu_action(app, event.id.as_ref()))
                .build(app)?;
            // Started by a deep link, the link's own window is what the person sees. After an update (update.rs), a
            // quiet one comes back in the tray, and one the person asked for with its window.
            let show = match restart {
                Some(quietly) => !quietly,
                None => !background && !env::args().any(|arg| arg.starts_with("meshrooms:")),
            };
            if show {
                show_window(app.handle());
            }
            let handle = app.handle().clone();
            thread::spawn(move || loop {
                {
                    let shell = handle.state::<Shell>();
                    let _turn = lock(&shell.work);
                    refresh_locked(&handle);
                }
                thread::sleep(POLL);
            });
            // The notification feed, and the "agents live" notice on start and whenever the daemon comes back.
            notify::start(app.handle());
            update::start(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Closing the pairing window rejects what waits in it: a hidden one would hold off every other pairing.
                if window.label() == pair::WINDOW {
                    pair::closed(window.app_handle());
                    tray_only(window);
                    return;
                }
                // The same for the enrolment window: closing it drops the browser that waits in it, and its secret.
                if window.label() == control::WINDOW {
                    control::closed(window.app_handle());
                    tray_only(window);
                    return;
                }
                // The Remote control window's refresher stops with it.
                if window.label() == remote::WINDOW {
                    remote::closed(window.app_handle());
                    tray_only(window);
                    return;
                }
                // Closing the join window ends the join: one not yet asked for is dropped, and one waiting for the host
                // stops being followed (its request stays with the room until it expires).
                if window.label() == join::WINDOW {
                    join::closed(window.app_handle());
                    tray_only(window);
                    return;
                }
                // Closing the Review window stops its refresher; it opens again from a notification or the tray.
                if window.label() == review::WINDOW {
                    review::closed(window.app_handle());
                    tray_only(window);
                    return;
                }
                // Closing the Approvals window stops its refresher; whatever waits stays waiting, for the next time.
                if window.label() == approvals::WINDOW {
                    approvals::closed(window.app_handle());
                    tray_only(window);
                    return;
                }
                // Closing a notice window destroys it instead of hiding it in the background.
                if window.label() == links::NOTICE_WINDOW {
                    tray_only(window);
                    return;
                }
                api.prevent_close();
                let _ = window.hide();
                tray_only(window);
            }
        })
        .build(context)
        .expect("Meshrooms desktop app failed to start")
        .run(|app, event| {
            // A tray app: closing its last window (a pairing or join window, when nothing else is open) must not quit it.
            // Only Quit (app.exit, with a code) does.
            match event {
                tauri::RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
                // Opening an already running macOS accessory app is a Reopen event rather than a second process.
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen { has_visible_windows: false, .. } => show_window(app),
                _ => {}
            }
            #[cfg(not(target_os = "macos"))]
            let _ = app;
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_left_click_opens_the_app_and_a_right_click_does_not() {
        assert!(opens_on_tray_click(MouseButton::Left, true, false));
        assert!(opens_on_tray_click(MouseButton::Left, false, true));
        assert!(!opens_on_tray_click(MouseButton::Left, false, false));
        assert!(!opens_on_tray_click(MouseButton::Right, true, false));
        assert!(!opens_on_tray_click(MouseButton::Middle, true, false));
    }

    #[test]
    fn only_this_computers_local_ui_at_the_page_asked_for_is_opened() {
        const ROOM: &str = "00000000-0000-4000-8000-000000000001";
        assert!(local_link("http://127.0.0.1:4310/#access=abc", None).is_ok());
        assert_eq!(local_link(&format!("http://127.0.0.1:4310/r/{ROOM}#access=abc"), Some(ROOM)).unwrap().path(), format!("/r/{ROOM}"));
        for (bad, room) in [
            ("https://127.0.0.1:4310/#access=abc", None),
            ("http://localhost:4310/#access=abc", None),
            ("http://127.0.0.1.evil:4310/#access=abc", None),
            ("http://user@127.0.0.1:4310/#access=abc", None),
            ("http://127.0.0.1:4310/?next=x#access=abc", None),
            ("http://127.0.0.1:4310/rooms#access=abc", None),
            ("http://127.0.0.1:4310/#access=abc", Some(ROOM)),
            ("http://127.0.0.1:4310/r/00000000-0000-4000-8000-000000000002#access=abc", Some(ROOM)),
            ("not a link", None),
        ] {
            assert!(local_link(bad, room).is_err(), "{bad}");
        }
    }

    #[test]
    fn rooms_show_clean_titles_states_and_last_wakes() {
        let list = json!({ "daemon": null, "bindings": [
            { "roomId": "r1", "title": "Launch \u{202E}plan", "agent": "builder", "harness": "claude", "wakes": { "state": "paused", "reason": "busy\nretry later" }, "lastWake": "2026-10-03T14:02:11.000Z" },
            { "roomId": "r2", "title": null, "wakes": { "state": "on" }, "lastWake": null },
            { "roomId": "r3", "title": "Old", "closed": "the room closed", "wakes": { "state": "off" } },
            { "roomId": "r4", "wakes": { "state": "unreadable", "reason": "bad watch.json" } },
        ] });
        let rows = room_rows(&list);
        assert_eq!(rows[0].0, "Launch plan: paused");
        assert_eq!(rows[0].1, vec!["Agent: builder", "Wakes: paused (busy retry later)", "Last wake: 2026-10-03 14:02 UTC", "Harness: claude"]);
        assert_eq!(rows[1].0, "Untitled room: on");
        assert_eq!(rows[1].1, vec!["Wakes: on", "Last wake: never"]);
        assert_eq!(rows[2].0, "Old: closed");
        assert_eq!(rows[3].1[0], "Wakes: unreadable (bad watch.json)");
        assert!(room_rows(&json!({})).is_empty());
    }

    #[test]
    fn the_tray_says_how_much_waits_and_marks_its_icon_with_a_dot_in_the_corner() {
        assert_eq!(tooltip("Daemon running", 0), "Meshrooms: Daemon running");
        assert_eq!(tooltip("Daemon running", 3), "Meshrooms: 3 waiting for you · Daemon running");
        // A 32 px mark, all one colour: the dot is drawn top right, with a clear ring, and nothing else changes.
        let (width, height) = (32u32, 32u32);
        let base: Vec<u8> = std::iter::repeat([10u8, 20, 30, 255]).take((width * height) as usize).flatten().collect();
        let dotted = dotted(&base, width, height);
        let pixel = |image: &[u8], x: u32, y: u32| -> [u8; 4] { let at = ((y * width + x) * 4) as usize; image[at..at + 4].try_into().unwrap() };
        assert_eq!(dotted.len(), base.len());
        assert_eq!(pixel(&dotted, 23, 8), [229, 72, 77, 255], "the dot");
        assert_eq!(pixel(&dotted, 23, 17)[3], 0, "its clear ring");
        assert_eq!(pixel(&dotted, 4, 28), [10, 20, 30, 255], "the mark is as it was");
        assert_eq!(pixel(&dotted, 2, 2), [10, 20, 30, 255]);
        // The real marks decode, with and without the dot.
        assert!(tray_image(false).is_ok() && tray_image(true).is_ok());
    }

    #[test]
    fn constant_time_eq_and_atomic_flag_reset_behave_safely() {
        assert!(constant_time_eq(b"proof-abc", b"proof-abc"));
        assert!(constant_time_eq(b"", b""));
        assert!(!constant_time_eq(b"proof-abc", b"proof-abd"));
        assert!(!constant_time_eq(b"proof-abc", b"proof-ab"));

        static TEST_FLAG: AtomicBool = AtomicBool::new(false);
        assert!(TEST_FLAG.compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed).is_ok());
        assert!(TEST_FLAG.compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed).is_err());
        let panicked = std::panic::catch_unwind(|| {
            let _guard = AtomicFlagReset(&TEST_FLAG);
            assert!(TEST_FLAG.load(Ordering::Acquire));
            panic!("simulated thread panic");
        });
        assert!(panicked.is_err());
        assert!(!TEST_FLAG.load(Ordering::Acquire), "drop guard must clear flag even on panic");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_app_exe_prefers_appimage_only_when_running_inside_its_appdir() {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root = env::temp_dir().join(format!("meshrooms-appimage-{}-{nanos}", std::process::id()));
        let appdir = root.join("mount");
        let exe = appdir.join("usr").join("bin").join("meshrooms-desktop");
        let image = root.join("Meshrooms.AppImage");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, "bin").unwrap();
        std::fs::write(&image, "appimage").unwrap();
        assert_eq!(linux_app_exe(exe.clone(), Some(image.as_os_str()), Some(appdir.as_os_str())), image);
        assert_eq!(linux_app_exe(exe.clone(), Some(image.as_os_str()), Some(std::ffi::OsStr::new("/other/dir"))), exe);
        assert_eq!(linux_app_exe(exe.clone(), Some(std::ffi::OsStr::new("relative.AppImage")), Some(appdir.as_os_str())), exe);
        assert_eq!(linux_app_exe(exe.clone(), None, None), exe);
        let _ = std::fs::remove_dir_all(&root);
    }
}
