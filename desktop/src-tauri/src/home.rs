//! The desktop status window reads cached state and offers the tray's fixed actions. Room pages never get these
//! commands: the capability is scoped to `main`, and callers must still be on the bundled index page.

use serde_json::{json, Value};
use tauri::{Manager, WebviewWindow, WebviewWindowBuilder};

/// Tells the bundled page it draws the window's title bar (`.home-titlebar` in index.html).
#[cfg(windows)]
const CUSTOM_FRAME: &str = "window.__MESHROOMS_FRAME__ = 'custom';";

/// Windows: the status window draws its own title bar, so "Meshrooms" is not shown twice, once by the system frame
/// and again in the page's brand header. The system shadow, rounded corners and edge resizing stay. Other platforms
/// keep their native frame.
pub fn frame<'a, R: tauri::Runtime, M: Manager<R>>(builder: WebviewWindowBuilder<'a, R, M>) -> WebviewWindowBuilder<'a, R, M> {
    #[cfg(windows)]
    let builder = builder.decorations(false).shadow(true).initialization_script(CUSTOM_FRAME);
    builder
}

#[derive(Clone, Debug, PartialEq)]
pub struct Room {
    pub id: String,
    pub title: String,
    pub state: String,
    pub unread: u64,
    pub mentions: u64,
    pub waiting: usize,
    pub sync_paused: bool,
}

impl Room {
    fn view(&self) -> Value {
        json!({"id": self.id, "title": self.title, "state": self.state, "unread": self.unread, "mentions": self.mentions,
            "waiting": self.waiting, "syncPaused": self.sync_paused})
    }
}

/// Personal room summaries only. Agent bindings, origins, keys and runner details never enter this view.
pub fn rooms(value: &Value) -> Result<Vec<Room>, String> {
    let rows = value.as_array().ok_or("Cannot read your rooms. Refresh status to try again.")?;
    let mut seen = std::collections::HashSet::new();
    Ok(rows.iter().filter_map(|row| {
        let id = row["roomId"].as_str()?;
        let state = row["state"].as_str()?;
        if !crate::links::room_id(id) || !matches!(state, "joined" | "waiting" | "starting" | "declined" | "expired") || !seen.insert(id) {
            return None;
        }
        let title = crate::text::clean(row["title"].as_str().unwrap_or(""), 80);
        let unread = row["unread"].as_u64().unwrap_or(0).min(9999);
        Some(Room {
            id: id.into(), title: if title.is_empty() { "Untitled room".into() } else { title }, state: state.into(), unread,
            mentions: row["mentions"].as_u64().unwrap_or(0).min(unread),
            waiting: row["waiting"].as_array().map_or(0, Vec::len),
            sync_paused: row["syncPaused"].as_bool().unwrap_or(false),
        })
    }).take(64).collect())
}

pub struct Home {
    pub running: Option<bool>,
    pub detail: String,
    pub problem: Option<String>,
    pub pending: usize,
    pub activity: String,
    pub login_on: bool,
    pub login_enabled: bool,
    pub login_label: String,
    pub approvals: Option<u64>,
    /// Whether remote control is on on this computer (`daemon status`), unknown until read.
    pub remote: Option<bool>,
    pub rooms: Option<Vec<Room>>,
    pub rooms_problem: Option<String>,
    pub account: Option<Value>,
    pub account_problem: Option<String>,
    pub account_notice: Option<String>,
    pub target_room: Option<String>,
    pub navigate_seq: u64,
    pub panel_seq: u64,
    pub side_panel: Option<String>,
}

impl Default for Home {
    fn default() -> Self {
        Self {
            running: None,
            detail: "Checking the background connection…".into(),
            problem: None,
            pending: 0,
            activity: String::new(),
            login_on: false,
            login_enabled: false,
            login_label: "Checking start at login…".into(),
            approvals: None,
            remote: None,
            rooms: None,
            rooms_problem: None,
            account: None,
            account_problem: None,
            account_notice: None,
            target_room: None,
            navigate_seq: 0,
            panel_seq: 0,
            side_panel: None,
        }
    }
}

impl Home {
    pub fn knows_room(&self, room: &str) -> bool {
        self.rooms.as_ref().is_some_and(|rooms| rooms.iter().any(|known| known.id == room))
    }

    pub fn view(&self) -> Value {
        json!({
            "running": self.running, "detail": self.detail, "problem": self.problem,
            "busy": self.pending > 0, "activity": self.activity,
            "loginOn": self.login_on, "loginEnabled": self.login_enabled, "loginLabel": self.login_label,
            "approvals": self.approvals, "remote": self.remote,
            "rooms": self.rooms.as_ref().map(|rooms| rooms.iter().map(Room::view).collect::<Vec<_>>()), "roomsProblem": self.rooms_problem,
            "account": self.account, "accountProblem": self.account_problem, "accountNotice": self.account_notice,
            "targetRoom": self.target_room, "navigateSeq": self.navigate_seq, "drawerSeq": self.panel_seq, "drawerPanel": self.side_panel,
        })
    }
}

fn allowed(action: &str) -> bool {
    matches!(action, "open" | "room" | "start" | "stop" | "login" | "logs" | "review" | "approvals" | "remote" | "refresh" | "update")
}

fn trusted(label: &str, url: &tauri::Url, origin: &tauri::Url) -> bool {
    label == "main" && url.scheme() == origin.scheme() && url.host_str() == origin.host_str()
        && url.port_or_known_default() == origin.port_or_known_default() && url.username().is_empty() && url.password().is_none()
        && matches!(url.path(), "" | "/" | "/index.html")
}

fn ours(window: &WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|_| "Cannot read this window's address.")?;
    if trusted(window.label(), &url, &crate::app_origin(window.app_handle())) {
        Ok(())
    } else {
        Err("Not available here.".into())
    }
}

#[tauri::command]
pub fn home_view(window: WebviewWindow) -> Result<Value, String> {
    ours(&window)?;
    let phase = crate::lock(window.state::<std::sync::Mutex<crate::update::Updating>>().inner()).phase.clone();
    let mut view = crate::lock(&window.state::<crate::Shell>().home).view();
    view["update"] = crate::update::view(&phase, &window.app_handle().package_info().version.to_string(), crate::update::enabled());
    Ok(view)
}

#[tauri::command]
pub async fn home_action(window: WebviewWindow, action: String, room: Option<String>) -> Result<(), String> {
    ours(&window)?;
    if !allowed(&action) || (action == "room") != room.is_some() {
        return Err("That action is not available here.".into());
    }
    if crate::lock(&window.state::<crate::Shell>().home).pending > 0 {
        return Err("Wait for the current action to finish, then try again.".into());
    }
    // Window creation must not block the IPC/event callback, especially on Windows.
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(room) = room { crate::open_owned_room(&app, &room) }
        else { crate::menu_action(&app, &action); Ok(()) }
    }).await.map_err(|_| "The desktop action did not finish. Try again.".to_string())?
}

// No path, process id or command line can be supplied by the panel. Each change is tied to
// a specific preview and rechecked by the daemon against the current device and roster.
fn bridge_route(action: &str, id: Option<&str>) -> Option<(&'static str, String)> {
    let base = "/api/local/app/bridges";
    match (action, id) {
        ("list", None) => Some(("GET", base.to_owned())),
        ("manage" | "manage-all" | "release" | "restart" | "enable" | "disable", Some(key))
            if key.len() == 64 && key.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) =>
                Some(("POST", format!("{base}/{action}/{key}"))),
        _ => None,
    }
}

// Re-read the selected row from the authenticated daemon. A panel never supplies
// an address to open, and a room link must match the room the user reviewed.
fn recovery_target<'a>(list: &'a Value, id: &str) -> Option<(&'a str, &'a str, &'a str)> {
    let row = list["bridges"].as_array()?.iter().find(|row| row["id"].as_str() == Some(id))?;
    let recovery = &row["recovery"];
    let (kind, origin, room) = (recovery["kind"].as_str()?, recovery["origin"].as_str()?, recovery["roomId"].as_str()?);
    (row["issue"].is_string() && matches!(kind, "renew" | "join" | "verify")
        && crate::join::PUBLIC_ROOM_SERVICES.contains(&origin) && crate::links::room_id(room)).then_some((kind, origin, room))
}

fn recovery_proof(link: &str, room: &str) -> Option<crate::links::LinkProof> {
    if link.len() > 2048 { return None; }
    let (address, fragment) = link.trim().split_once('#')?;
    let origin = crate::join::PUBLIC_ROOM_SERVICES.iter().find(|o| address == format!("{o}/r/{room}"))?;
    // Reuse the deep link parser's field validation, including duplicate and unknown keys.
    let encoded = url::form_urlencoded::byte_serialize(origin.as_bytes()).collect::<String>();
    let request = crate::links::parse(&format!("meshrooms://join?origin={encoded}&room={room}&{fragment}")).ok()?;
    match request {
        crate::links::Request::Join { proof, .. } if proof.pin.is_some() => Some(proof),
        _ => None,
    }
}

fn valid_session_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && bytes[0].is_ascii_alphanumeric()
        && bytes.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Strictly validates Hermes drawer requests before forwarding to the local daemon (zero arbitrary fields or paths).
fn hermes_route(action: &str, payload: Option<&Value>) -> Option<(&'static str, &'static str, Option<String>)> {
    match action {
        "hermes-list" => Some(("GET", "/api/local/app/hermes", None)),
        "hermes-bind" => {
            let p = payload?.as_object()?;
            let room_id = p.get("roomId")?.as_str().filter(|id| crate::links::room_id(id))?;
            let identity_id = p.get("identityId")?.as_str().filter(|id| crate::links::room_id(id))?;
            let mode = p.get("mode").and_then(Value::as_str).unwrap_or("new");
            let body = match mode {
                "new" => json!({ "roomId": room_id, "identityId": identity_id, "mode": "new" }),
                "existing" => {
                    let session_id = p.get("sessionId")?.as_str().filter(|s| valid_session_id(s))?;
                    json!({ "roomId": room_id, "identityId": identity_id, "mode": "existing", "sessionId": session_id })
                }
                _ => return None,
            };
            Some(("POST", "/api/local/app/hermes/bind", Some(body.to_string())))
        }
        "hermes-control" => {
            let p = payload?.as_object()?;
            let room_id = p.get("roomId")?.as_str().filter(|id| crate::links::room_id(id))?;
            let identity_id = p.get("identityId")?.as_str().filter(|id| crate::links::room_id(id))?;
            let op = p.get("op")?.as_str()?;
            if !matches!(op, "pause" | "resume" | "off" | "check") {
                return None;
            }
            let body = json!({ "roomId": room_id, "identityId": identity_id, "action": op });
            Some(("POST", "/api/local/app/hermes/control", Some(body.to_string())))
        }
        _ => None,
    }
}

#[tauri::command]
pub async fn home_bridges(window: WebviewWindow, action: String, id: Option<String>, link: Option<String>, payload: Option<Value>) -> Result<Value, String> {
    ours(&window)?;
    let app = window.app_handle().clone();
    if action == "open-approvals" {
        tauri::async_runtime::spawn_blocking(move || crate::approvals::show(&app))
            .await
            .map_err(|_| "Could not open Approvals.".to_string())?;
        return Ok(json!({"ok": true}));
    }
    if let Some((method, path, body_json)) = hermes_route(&action, payload.as_ref()) {
        let is_bind = action == "hermes-bind";
        return tauri::async_runtime::spawn_blocking(move || {
            let (port, token) = crate::proven_endpoint()?;
            let res = crate::loopback_http_json_body(port, method, path, Some(&token), body_json.as_deref(), 20)?;
            if is_bind {
                // Route every Hermes bind request directly into the native Approvals window for review.
                crate::approvals::show(&app);
            }
            Ok(res)
        }).await.map_err(|_| "Hermes request did not finish.".to_string())?;
    }
    let recover = action == "recover";
    let (method, path) = if recover { bridge_route("list", None) } else { bridge_route(&action, id.as_deref()) }
        .ok_or("Invalid bridge request.")?;
    tauri::async_runtime::spawn_blocking(move || {
        let (port, token) = crate::proven_endpoint()?;
        let list = crate::loopback_http_json(port, method, &path, Some(&token))?;
        if !recover { return Ok(list); }
        let (kind, origin, room) = recovery_target(&list, id.as_deref().unwrap_or_default())
            .ok_or("The bridge changed. Refresh the list and try again.")?;
        if kind == "renew" {
            crate::open_external(&format!("{origin}/r/{room}")).map_err(|_| "Could not open the host browser.")?;
            return Ok(json!({"notice": "Room opened. Keep the hosting profile online while the device list renews."}));
        }
        let proof = recovery_proof(link.as_deref().unwrap_or_default(), room)
            .ok_or("Use a fresh link for this room that includes the host fingerprint.")?;
        if kind == "join" {
            crate::join::open(&app, origin.into(), room.into(), proof);
            return Ok(json!({"notice": "Follow the desktop join window. This bridge will be checked once you are admitted."}));
        }
        // Never request admission while refreshing an existing personal room.
        // Only forward the host pin on stdin, never the invite key.
        let rooms = crate::cli(&app, &["person", "rooms"])?;
        if !matches!(crate::join::classify(&Value::Null, &rooms, origin, room), crate::join::Route::Open) {
            return Err("Refresh your personal rooms before verifying this link.".into());
        }
        let input = format!("{}\nh={}\n", crate::pair::app_proof()?, proof.pin.as_deref().unwrap_or_default());
        let bridge = crate::bridge(&app)?;
        crate::bridge::cli_with_input(&bridge, &["person", "verify-host", &format!("{origin}/r/{room}")], Some(input.as_bytes()))
            .map_err(|_| "The device list must be current and match this computer and the host. Have the host open the room, then try again.")?;
        Ok(json!({"notice": "Host link received. Management waits for a signed device list."}))
    }).await.map_err(|_| "Bridge request did not finish.".to_string())?
}

/// What the page's own title bar may do to its window: move it, minimize, maximize/restore, or close it.
fn window_action(action: &str) -> bool {
    matches!(action, "drag" | "minimize" | "maximize" | "close")
}

/// The title bar's controls act on the calling window alone, and never wait for a service action in progress.
#[tauri::command]
pub fn home_window(window: WebviewWindow, action: String) -> Result<(), String> {
    ours(&window)?;
    if !window_action(&action) {
        return Err("That action is not available here.".into());
    }
    let done = match action.as_str() {
        "drag" => window.start_dragging(),
        "minimize" => window.minimize(),
        "maximize" => {
            if window.is_maximized().unwrap_or(false) {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        // As the system frame's close button does: the close request hides the window (main.rs) and the app stays in
        // the tray.
        _ => window.close(),
    };
    done.map_err(|error| format!("The window could not do that: {error}"))
}

#[tauri::command]
pub async fn home_shell_url(window: WebviewWindow, room: Option<String>) -> Result<String, String> {
    ours(&window)?;
    if let Some(ref id) = room {
        if !crate::links::room_id(id) {
            return Err("Invalid room id.".into());
        }
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || crate::shell_local_url(&app, room.as_deref()))
        .await
        .map_err(|_| "Could not reach the local Meshrooms service. Try again.".to_string())?
}

/// Finishes a BentoKit Account sign-in started by this desktop app when `meshrooms://account` returns from the browser.
pub fn complete_account(app: &tauri::AppHandle, state: Option<String>, code: Option<String>, error: Option<String>) {
    let shell = app.state::<crate::Shell>();
    if let Some(err) = error {
        let mut home = crate::lock(&shell.home);
        home.account_notice = None;
        home.account_problem = Some(if err == "access_denied" {
            "Sign-in was cancelled.".into()
        } else {
            "Sign-in didn't finish. Try again.".into()
        });
        drop(home);
        crate::show_window(app);
        return;
    }
    let (Some(state), Some(code)) = (state, code) else { return; };
    {
        let mut home = crate::lock(&shell.home);
        home.pending += 1;
        home.activity = "Finishing BentoKit sign-in…".into();
        home.account_problem = None;
        home.account_notice = None;
    }
    let result = crate::cli(app, &["person", "account-complete", "--state", &state, "--code", &code, "--json"]);
    {
        let mut home = crate::lock(&shell.home);
        home.pending = home.pending.saturating_sub(1);
        if home.pending == 0 { home.activity.clear(); }
        match result {
            Ok(account) => {
                home.account = Some(account);
                home.account_problem = None;
                home.panel_seq += 1;
            }
            Err(err) => {
                home.account_problem = Some(crate::text::clean(&err, 160));
                home.panel_seq += 1;
            }
        }
    }
    crate::show_window(app);
}

#[tauri::command]
pub async fn home_account_login(window: WebviewWindow) -> Result<(), String> {
    ours(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let shell = app.state::<crate::Shell>();
        {
            let mut home = crate::lock(&shell.home);
            home.account_problem = None;
            home.account_notice = None;
        }
        let answer = crate::cli(&app, &["person", "account-login", "--json"])?;
        let url = answer["url"].as_str().ok_or("No sign-in address returned.")?;
        use tauri_plugin_opener::OpenerExt;
        app.opener().open_url(url, None::<&str>).map_err(|e| format!("Could not open browser: {e}"))?;
        crate::lock(&shell.home).account_notice = Some("Finish signing in in your browser to return here.".into());
        Ok(())
    }).await.map_err(|_| "Could not start sign-in. Try again.".to_string())?
}

#[tauri::command]
pub async fn home_account_unlock(window: WebviewWindow, passphrase: String) -> Result<(), String> {
    ours(&window)?;
    if passphrase.trim().is_empty() {
        return Err("Enter your recovery passphrase.".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let shell = app.state::<crate::Shell>();
        {
            let mut home = crate::lock(&shell.home);
            home.pending += 1;
            home.activity = "Unlocking vault and syncing rooms…".into();
            home.account_problem = None;
            home.account_notice = None;
        }
        let bridge = crate::bridge(&app);
        let result = bridge.and_then(|b| {
            crate::bridge::cli_with_input(
                &b,
                &["person", "account-sync", "--json"],
                Some(format!("{passphrase}\n").as_bytes()),
            )
        });
        let status = crate::cli(&app, &["person", "account-status", "--json"]).ok();
        let rooms_res = crate::cli(&app, &["person", "rooms", "--json"]).and_then(|list| rooms(&list));
        {
            let mut home = crate::lock(&shell.home);
            home.pending = home.pending.saturating_sub(1);
            if home.pending == 0 { home.activity.clear(); }
            if let Some(st) = status { home.account = Some(st); }
            if let Ok(r) = rooms_res {
                home.rooms = Some(r);
                home.rooms_problem = None;
            }
            match &result {
                Ok(ans) => {
                    let count = ans["count"].as_u64().unwrap_or(0);
                    home.account_notice = Some(format!("Vault unlocked — synced {count} room(s) to this computer."));
                    home.target_room = None;
                    home.navigate_seq += 1;
                }
                Err(err) => {
                    home.account_problem = Some(crate::text::clean(err, 160));
                }
            }
        }
        result.map(|_| ())
    }).await.map_err(|_| "Could not unlock vault. Try again.".to_string())?
}

#[tauri::command]
pub async fn home_account_sign_out(window: WebviewWindow) -> Result<(), String> {
    ours(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let shell = app.state::<crate::Shell>();
        let res = crate::cli(&app, &["person", "account-sign-out", "--json"]);
        let mut home = crate::lock(&shell.home);
        home.account = Some(json!({ "linked": false, "hasVault": false, "needsUnlock": false, "synced": false }));
        home.account_problem = None;
        home.account_notice = None;
        res.map(|_| ())
    }).await.map_err(|_| "Could not sign out. Try again.".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_shortcuts_use_only_valid_personal_room_ids_and_inert_bounded_labels() {
        const ID: &str = "00000000-0000-4000-8000-000000000001";
        let rows = rooms(&json!([
            {"roomId": ID, "title": "R&D\nroom", "state": "joined", "unread": 2, "mentions": 8, "waiting": [{}], "syncPaused": true, "origin": "https://secret.example"},
            {"roomId": ID, "title": "Duplicate", "state": "joined"},
            {"roomId": "https://example.com", "state": "joined"},
            {"roomId": "00000000-0000-4000-8000-000000000002", "state": "closed"},
            {"roomId": "00000000-0000-4000-8000-000000000003", "state": "waiting", "title": null}
        ])).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].mentions, 2);
        assert_eq!(rows[0].waiting, 1);
        assert_eq!(rows[0].view()["syncPaused"], true);
        assert!(!rows[1].sync_paused);
        assert!(!rows[0].title.contains('\n'));
        assert_eq!(rows[1].title, "Untitled room");
        assert!(rows[0].view().get("origin").is_none());
        assert!(rooms(&json!({"rooms": []})).is_err());
        assert!(rooms(&json!([])).unwrap().is_empty());
        let mut home = Home::default();
        assert!(!home.knows_room(ID));
        home.rooms = Some(rows);
        assert!(home.knows_room(ID));
        assert!(!home.knows_room("00000000-0000-4000-8000-000000000002"));
        assert!(!home.knows_room("https://example.com"));
    }

    #[test]
    fn status_starts_unknown_and_reports_stopped_and_errors_without_claiming_to_run() {
        let mut home = Home::default();
        assert!(home.view()["running"].is_null());
        home.running = Some(false);
        home.problem = Some("The daemon did not start.".into());
        home.pending = 1;
        assert_eq!(home.view()["running"], false);
        assert_eq!(home.view()["busy"], true);
        assert_eq!(home.view()["problem"], "The daemon did not start.");
        // Remote control: unknown until `daemon status` says, then on or off.
        assert!(home.view()["remote"].is_null());
        home.remote = Some(false);
        assert_eq!(home.view()["remote"], false);
    }

    #[test]
    fn only_the_bundled_home_window_can_use_the_controls() {
        let origin = tauri::Url::parse("tauri://localhost/").unwrap();
        assert!(trusted("main", &tauri::Url::parse("tauri://localhost").unwrap(), &origin));
        assert!(trusted("main", &origin.join("index.html").unwrap(), &origin));
        for (label, url) in [
            ("review", "tauri://localhost/index.html"),
            ("main", "tauri://localhost/pair.html"),
            ("main", "tauri://localhost.evil/index.html"),
            ("main", "tauri://user@localhost/index.html"),
            ("main", "http://127.0.0.1:4310/index.html"),
            ("main", "https://example.com/index.html"),
        ] {
            assert!(!trusted(label, &tauri::Url::parse(url).unwrap(), &origin));
        }
        assert!(allowed("refresh"));
        assert!(!allowed("quit"));
        assert!(!allowed("unpair"));
        assert!(!allowed("daemon start --anything"));
        for action in ["drag", "minimize", "maximize", "close"] {
            assert!(window_action(action), "{action}");
        }
        for action in ["quit", "set_position", "start_dragging", "", "Close"] {
            assert!(!window_action(action), "{action}");
        }
    }

    #[test]
    fn the_home_capability_is_local_to_main_and_grants_no_other_commands() {
        let capability: Value = serde_json::from_str(include_str!("../capabilities/home.json")).unwrap();
        assert_eq!(capability["windows"], json!(["main"]));
        assert_eq!(capability["permissions"], json!(["allow-home-view", "allow-home-action", "allow-home-window", "allow-home-shell-url", "allow-home-account-login", "allow-home-account-unlock", "allow-home-account-sign-out", "allow-home-bridges"]));
        assert!(capability["remote"].is_null());
    }

    #[test]
    fn bridge_recovery_checks_the_current_row_service_and_pinned_room() {
        let room = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        let origin = "https://meshrooms.ai";
        let pin = "1".repeat(32);
        let list = json!({"bridges":[{"id":"row","issue":"expired","recovery":{"kind":"renew","origin":origin,"roomId":room}}]});
        assert_eq!(recovery_target(&list, "row"), Some(("renew", origin, room)));
        assert!(recovery_target(&list, "other").is_none());
        let mut invalid = list.clone();
        invalid["bridges"][0]["recovery"]["origin"] = json!("https://meshrooms.ai.example.com");
        assert!(recovery_target(&invalid, "row").is_none());
        let base = format!("{origin}/r/{room}");
        assert!(recovery_proof(&format!("{base}#k={}&h={pin}", "a".repeat(43)), room).is_some());
        for s in [format!("{base}#h={pin}&h={pin}"), format!("{base}#k={}", "a".repeat(43)), format!("{base}b#h={pin}"),
            format!("https://other.example/r/{room}#h={pin}"), format!("{base}?x=y#h={pin}")] {
            assert!(recovery_proof(&s, room).is_none());
        }
    }

    #[test]
    fn bridge_actions_take_only_an_opaque_identifier() {
        let key = "a".repeat(64);
        assert_eq!(bridge_route("list", None).unwrap().0, "GET");
        assert_eq!(bridge_route("manage", Some(&key)).unwrap().0, "POST");
        assert!(bridge_route("release", Some("../other")).is_none());
        assert!(bridge_route("manage-all", None).is_none());
        assert!(bridge_route("restart", Some("123")).is_none());
        assert!(bridge_route("run", Some(&key)).is_none());
    }

    #[test]
    fn hermes_routes_strictly_validate_ids_modes_sessions_and_actions() {
        let room = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        let agent = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
        assert_eq!(hermes_route("hermes-list", None).unwrap().0, "GET");
        let bind_new = hermes_route("hermes-bind", Some(&json!({ "roomId": room, "identityId": agent, "mode": "new", "extra": "ignored" }))).unwrap();
        assert_eq!(bind_new.0, "POST");
        assert_eq!(bind_new.1, "/api/local/app/hermes/bind");
        assert!(!bind_new.2.unwrap().contains("extra"));
        let bind_existing = hermes_route("hermes-bind", Some(&json!({ "roomId": room, "identityId": agent, "mode": "existing", "sessionId": "20261228_060000_ab12cd" }))).unwrap();
        assert!(bind_existing.2.unwrap().contains("20261228_060000_ab12cd"));
        assert!(hermes_route("hermes-bind", Some(&json!({ "roomId": room, "identityId": agent, "mode": "existing" }))).is_none());
        assert!(hermes_route("hermes-bind", Some(&json!({ "roomId": "../bad", "identityId": agent, "mode": "new" }))).is_none());
        assert!(hermes_route("hermes-bind", Some(&json!({ "roomId": room, "identityId": agent, "mode": "existing", "sessionId": "../escape" }))).is_none());
        assert_eq!(hermes_route("hermes-control", Some(&json!({ "roomId": room, "identityId": agent, "op": "pause" }))).unwrap().1, "/api/local/app/hermes/control");
        assert!(hermes_route("hermes-control", Some(&json!({ "roomId": room, "identityId": agent, "op": "approve" }))).is_none());
    }
}
