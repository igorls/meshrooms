//! In-app updates (docs/desktop-updates.md). A minute after it starts, and then every six hours, the app reads the
//! update manifest on the Meshrooms site (`plugins.updater` in tauri.conf.json). A newer version is downloaded in the
//! background, and the updater refuses it unless its signature matches the public key built into the app. It is then
//! installed:
//! - at once, quietly, while no Meshrooms window is open and no action runs: the app comes back in the tray, as it was;
//! - otherwise when the person presses Restart to update (tray or status window), or as soon as its windows are closed.
//!
//! Installing restarts only the app. The daemon and its agents keep running from their own versioned folder
//! (bridge.rs), so an update never interrupts an agent. Development builds never check.
//!
//! The manifest itself isn't signed, so the app also requires the signature to name the version the manifest announces
//! (`requireSignedVersion`): a tampered manifest can't pass an older release off as a newer one. A version whose install
//! failed isn't downloaded or installed again on its own, only when the person asks.

use std::path::PathBuf;
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// The first check waits this long after the app starts, so a login doesn't fetch before the network is up.
const FIRST_CHECK: Duration = Duration::from_secs(60);
/// Then the app checks this often.
const EVERY: Duration = Duration::from_secs(6 * 3600);
/// After a failed check, the next one comes this much sooner than `EVERY`.
const RETRY: Duration = Duration::from_secs(30 * 60);
/// How often the app looks whether a downloaded update can be installed now.
const TICK: Duration = Duration::from_secs(15);
/// The manifest must answer within this; a download (up to the Store build's size) within `DOWNLOAD_TIMEOUT`.
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(20 * 60);
/// A restart marker older than this is left over from an install that never came back, and is ignored.
const MARKER_FOR: Duration = Duration::from_secs(10 * 60);
const MARKER: &str = "update-restart.json";

#[derive(Clone, Debug, PartialEq)]
pub enum Phase {
    /// Nothing checked yet.
    Idle,
    Checking,
    /// The last check found nothing newer.
    Current { checked: SystemTime },
    Downloading { version: String, done: u64, total: Option<u64> },
    /// Downloaded and verified: installs when the app is quiet, or when the person asks.
    Ready { version: String },
    Installing { version: String },
    Failed { error: String },
}

pub struct Updating {
    pub phase: Phase,
    ready: Option<(Update, Vec<u8>)>,
    /// When the last check ended, to space the next one.
    last: Option<(SystemTime, bool)>,
    /// A version whose install failed: not downloaded or installed again unless the person asks.
    refused: Option<String>,
}

impl Default for Updating {
    fn default() -> Self {
        Self { phase: Phase::Idle, ready: None, last: None, refused: None }
    }
}

/// Release builds update themselves; a development build has no manifest of its own to follow.
pub fn enabled() -> bool {
    !cfg!(debug_assertions)
}

fn current(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

/// The tray item: what it says for `phase`, and whether it can be pressed.
pub fn tray_label(phase: &Phase, current: &str, enabled: bool) -> (String, bool) {
    if !enabled {
        return (format!("Version {current} (development build)"), false);
    }
    match phase {
        Phase::Idle | Phase::Current { .. } => (format!("Check for updates (version {current})"), true),
        Phase::Checking => ("Checking for updates…".into(), false),
        Phase::Downloading { version, done, total } => match total.filter(|total| *total > 0) {
            Some(total) => (format!("Downloading version {version}… {}%", (done * 100 / total).min(100)), false),
            None => (format!("Downloading version {version}…"), false),
        },
        Phase::Ready { version } => (format!("Restart to update to version {version}"), true),
        Phase::Installing { version } => (format!("Installing version {version}…"), false),
        Phase::Failed { .. } => (format!("Check for updates (version {current}; the last check failed)"), true),
    }
}

/// What the status window shows.
pub fn view(phase: &Phase, current: &str, enabled: bool) -> Value {
    let (state, next, progress, error, checked) = match phase {
        Phase::Idle => ("idle", None, None, None, None),
        Phase::Checking => ("checking", None, None, None, None),
        Phase::Current { checked } => ("current", None, None, None, checked.duration_since(UNIX_EPOCH).ok().map(|at| at.as_millis() as u64)),
        Phase::Downloading { version, done, total } => ("downloading", Some(version.clone()), total.filter(|total| *total > 0).map(|total| (done * 100 / total).min(100)), None, None),
        Phase::Ready { version } => ("ready", Some(version.clone()), None, None, None),
        Phase::Installing { version } => ("installing", Some(version.clone()), None, None, None),
        Phase::Failed { error } => ("failed", None, None, Some(crate::text::clean(error, 200)), None),
    };
    json!({ "enabled": enabled, "version": current, "state": state, "next": next, "progress": progress, "error": error, "checkedAt": checked })
}

/// Whether a check is due at `now`, given when the app started and how the last check ended.
pub fn due(started: SystemTime, last: Option<(SystemTime, bool)>, now: SystemTime) -> bool {
    let since = |at: SystemTime| now.duration_since(at).unwrap_or_default();
    match last {
        None => since(started) >= FIRST_CHECK,
        Some((at, ok)) => since(at) >= if ok { EVERY } else { RETRY },
    }
}

/// A downloaded update installs on its own only while the person isn't using the app: no window shown, no action running.
pub fn quiet(windows_shown: bool, actions_running: bool) -> bool {
    !windows_shown && !actions_running
}

/// Never on its own a version whose install already failed: that one waits for the person, or for a newer version.
pub fn may_install_on_its_own(version: &str, refused: Option<&str>) -> bool {
    refused != Some(version)
}

fn set(app: &AppHandle, phase: Phase) {
    let label = tray_label(&phase, &current(app), enabled());
    crate::lock(app.state::<Mutex<Updating>>().inner()).phase = phase;
    let shell = app.state::<crate::Shell>();
    let _ = shell.update.set_text(crate::text::label(&label.0, 90));
    let _ = shell.update.set_enabled(label.1);
}

/// Shows the tray item for the current phase, and starts the checks in a release build.
pub fn start(app: &AppHandle) {
    set(app, Phase::Idle);
    if !enabled() {
        return;
    }
    let app = app.clone();
    let started = SystemTime::now();
    thread::spawn(move || loop {
        let (phase, last, refused) = {
            let updating = crate::lock(app.state::<Mutex<Updating>>().inner());
            (updating.phase.clone(), updating.last, updating.refused.clone())
        };
        match phase {
            Phase::Ready { version } if may_install_on_its_own(&version, refused.as_deref()) && quiet(windows_shown(&app), actions_running(&app)) =>
                install(&app, true),
            Phase::Idle | Phase::Current { .. } | Phase::Failed { .. } if due(started, last, SystemTime::now()) => check(&app, false),
            _ => {}
        }
        thread::sleep(TICK);
    });
}

fn windows_shown(app: &AppHandle) -> bool {
    app.webview_windows().values().any(|window| window.is_visible().unwrap_or(true))
}

fn actions_running(app: &AppHandle) -> bool {
    crate::lock(&app.state::<crate::Shell>().home).pending > 0
}

/// The tray item and the status window's button: installs a downloaded update, or checks now.
pub fn act(app: &AppHandle) {
    if !enabled() {
        return;
    }
    let phase = crate::lock(app.state::<Mutex<Updating>>().inner()).phase.clone();
    let app = app.clone();
    match phase {
        Phase::Ready { .. } => { thread::spawn(move || install(&app, false)); }
        Phase::Idle | Phase::Current { .. } | Phase::Failed { .. } => { thread::spawn(move || check(&app, true)); }
        Phase::Checking | Phase::Downloading { .. } | Phase::Installing { .. } => {}
    }
}

/// Why a check found nothing to install.
enum CheckError {
    Failed(String),
    /// The manifest offers the version whose install failed, and the person didn't ask.
    Refused(String),
}

fn failed(error: impl std::fmt::Display) -> CheckError {
    CheckError::Failed(error.to_string())
}

/// Reads the manifest and, when it names a newer version, downloads and verifies it. `asked`: the person pressed Check for
/// updates, which also retries a version whose install failed.
fn check(app: &AppHandle, asked: bool) {
    {
        let mut updating = crate::lock(app.state::<Mutex<Updating>>().inner());
        if !matches!(updating.phase, Phase::Idle | Phase::Current { .. } | Phase::Failed { .. }) {
            return;
        }
        updating.phase = Phase::Checking;
    }
    set(app, Phase::Checking);
    // On Windows the installer takes over and the process ends without Tauri's cleanup: hide the tray icon first, so
    // none is left behind until the mouse passes over it.
    let handle = app.clone();
    let outcome = tauri::async_runtime::block_on(async {
        let updater = app
            .updater_builder()
            .on_before_exit(move || {
                if let Some(tray) = handle.tray_by_id("main") {
                    let _ = tray.set_visible(false);
                }
            })
            .timeout(CHECK_TIMEOUT)
            .build()
            .map_err(failed)?;
        let found = updater.check().await.map_err(failed)?;
        let Some(mut update) = found else { return Ok(None) };
        let version = update.version.clone();
        let refused = crate::lock(app.state::<Mutex<Updating>>().inner()).refused.clone();
        if !asked && refused.as_deref() == Some(version.as_str()) {
            return Err(CheckError::Refused(version));
        }
        update.timeout = Some(DOWNLOAD_TIMEOUT);
        set(app, Phase::Downloading { version: version.clone(), done: 0, total: None });
        let (mut done, mut shown) = (0u64, None::<u64>);
        let bytes = update
            .download(
                |chunk, total| {
                    done += chunk as u64;
                    // The tray changes only when the percentage does; without a length it keeps "Downloading…".
                    let percent = total.filter(|total| *total > 0).map(|total| (done * 100 / total).min(100));
                    if percent.is_some() && percent != shown {
                        shown = percent;
                        set(app, Phase::Downloading { version: version.clone(), done, total });
                    }
                },
                || {},
            )
            .await
            .map_err(failed)?;
        Ok::<_, CheckError>(Some((update, bytes)))
    });
    let now = SystemTime::now();
    match outcome {
        Ok(None) => {
            crate::lock(app.state::<Mutex<Updating>>().inner()).last = Some((now, true));
            set(app, Phase::Current { checked: now });
        }
        Ok(Some((update, bytes))) => {
            let version = update.version.clone();
            {
                let mut updating = crate::lock(app.state::<Mutex<Updating>>().inner());
                updating.ready = Some((update, bytes));
                updating.last = Some((now, true));
            }
            // With nothing open it installs on its own in a moment; with a window open it waits for the person.
            if !quiet(windows_shown(app), actions_running(app)) {
                crate::notify::update_ready(app, &version);
            }
            set(app, Phase::Ready { version });
        }
        // The version whose install failed waits for the next regular check, not the retry after a failed one.
        Err(CheckError::Refused(version)) => {
            crate::lock(app.state::<Mutex<Updating>>().inner()).last = Some((now, true));
            set(app, Phase::Failed { error: format!("Version {version} could not be installed. Press Check for updates to try again.") });
        }
        Err(CheckError::Failed(error)) => {
            crate::lock(app.state::<Mutex<Updating>>().inner()).last = Some((now, false));
            set(app, Phase::Failed { error: format!("Couldn't check for updates: {error}") });
        }
    }
}

/// Installs the downloaded update and restarts the app. `background`: the app comes back in the tray only, as after a
/// login; otherwise it comes back with its status window, because the person asked for the restart.
fn install(app: &AppHandle, background: bool) {
    let taken = {
        let mut updating = crate::lock(app.state::<Mutex<Updating>>().inner());
        if matches!(updating.phase, Phase::Ready { .. }) { updating.ready.take() } else { None }
    };
    let Some((update, bytes)) = taken else { return };
    let version = update.version.clone();
    set(app, Phase::Installing { version: version.clone() });
    let marker = marker_path();
    if let Some(path) = &marker {
        let _ = std::fs::write(path, marker_text(&version, background, SystemTime::now()));
    }
    // On Windows this hands over to the installer and ends the process; it returns only if that failed.
    let installed = update.install(&bytes);
    match installed {
        Ok(()) => app.restart(),
        Err(error) => {
            if let Some(path) = &marker {
                let _ = std::fs::remove_file(path);
            }
            {
                let mut updating = crate::lock(app.state::<Mutex<Updating>>().inner());
                updating.last = Some((SystemTime::now(), true));
                updating.refused = Some(version.clone());
            }
            set(app, Phase::Failed { error: format!("Couldn't install version {version}: {error}") });
        }
    }
}

fn marker_path() -> Option<PathBuf> {
    let dir = crate::runtime::home().ok()?.join(".meshrooms").join("app");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join(MARKER))
}

pub fn marker_text(version: &str, background: bool, at: SystemTime) -> String {
    let at = at.duration_since(UNIX_EPOCH).map(|at| at.as_millis() as u64).unwrap_or(0);
    json!({ "version": version, "background": background, "at": at }).to_string()
}

/// The restart an update marker describes: `Some(true)` after a quiet update (the app stays in the tray), `Some(false)`
/// after the person pressed Restart to update (its window comes back, even if the app was started at login). Only a
/// fresh marker for the version now running counts, so a leftover from an install that failed changes nothing.
pub fn marker_restart(text: &str, running: &str, now: SystemTime) -> Option<bool> {
    let marker = serde_json::from_str::<Value>(text).ok()?;
    let now = now.duration_since(UNIX_EPOCH).map(|at| at.as_millis() as u64).unwrap_or(0);
    let fresh = marker["at"].as_u64().is_some_and(|at| at <= now && now - at <= MARKER_FOR.as_millis() as u64);
    (fresh && marker["version"].as_str() == Some(running)).then(|| marker["background"].as_bool()).flatten()
}

/// At start: whether this launch is the restart after an update, and which kind (see `marker_restart`). The marker is
/// consumed either way.
pub fn restarted_after_update(running: &str) -> Option<bool> {
    let path = marker_path()?;
    let text = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    marker_restart(&text, running, SystemTime::now())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tray_says_what_the_updater_is_doing_and_offers_only_what_can_be_done() {
        let ready = tray_label(&Phase::Ready { version: "0.1.0-alpha.10".into() }, "0.1.0-alpha.9", true);
        assert_eq!(ready, ("Restart to update to version 0.1.0-alpha.10".into(), true));
        assert_eq!(tray_label(&Phase::Idle, "0.1.0-alpha.9", true), ("Check for updates (version 0.1.0-alpha.9)".into(), true));
        assert!(!tray_label(&Phase::Checking, "1", true).1);
        let downloading = Phase::Downloading { version: "2".into(), done: 50, total: Some(200) };
        assert_eq!(tray_label(&downloading, "1", true), ("Downloading version 2… 25%".into(), false));
        let unknown = Phase::Downloading { version: "2".into(), done: 50, total: None };
        assert_eq!(tray_label(&unknown, "1", true).0, "Downloading version 2…");
        assert!(tray_label(&Phase::Failed { error: "offline".into() }, "1", true).1);
        // A development build never checks, and says so instead of offering a check that can't run.
        assert_eq!(tray_label(&Phase::Idle, "1", false), ("Version 1 (development build)".into(), false));
    }

    #[test]
    fn the_status_window_gets_plain_fields() {
        let view = view(&Phase::Downloading { version: "2".into(), done: 300, total: Some(200) }, "1", true);
        assert_eq!(view["state"], "downloading");
        assert_eq!(view["next"], "2");
        assert_eq!(view["progress"], 100); // Never past 100, whatever the server's length says.
        let failed = view_of(&Phase::Failed { error: "line\nbreak".into() });
        assert_eq!(failed["state"], "failed");
        assert!(!failed["error"].as_str().unwrap().contains('\n'));
        assert!(view_of(&Phase::Current { checked: UNIX_EPOCH + Duration::from_secs(5) })["checkedAt"] == 5000);
    }

    fn view_of(phase: &Phase) -> Value {
        view(phase, "1", true)
    }

    #[test]
    fn checks_come_a_minute_after_start_then_every_six_hours_and_sooner_after_a_failure() {
        let start = UNIX_EPOCH + Duration::from_secs(1_000_000);
        assert!(!due(start, None, start + Duration::from_secs(59)));
        assert!(due(start, None, start + FIRST_CHECK));
        let checked = start + Duration::from_secs(100);
        assert!(!due(start, Some((checked, true)), checked + EVERY - Duration::from_secs(1)));
        assert!(due(start, Some((checked, true)), checked + EVERY));
        assert!(!due(start, Some((checked, false)), checked + RETRY - Duration::from_secs(1)));
        assert!(due(start, Some((checked, false)), checked + RETRY));
        // A clock that went back never makes a check due early.
        assert!(!due(start, Some((checked, true)), checked - Duration::from_secs(10)));
    }

    #[test]
    fn an_update_installs_on_its_own_only_while_nothing_is_shown_or_running_and_never_one_that_failed() {
        assert!(quiet(false, false));
        assert!(!quiet(true, false));
        assert!(!quiet(false, true));
        assert!(may_install_on_its_own("2", None));
        assert!(!may_install_on_its_own("2", Some("2")));
        // A newer version than the one that failed installs as usual.
        assert!(may_install_on_its_own("3", Some("2")));
    }

    #[test]
    fn only_a_fresh_marker_for_the_running_version_says_how_the_app_comes_back() {
        let at = UNIX_EPOCH + Duration::from_secs(2_000_000);
        let quietly = marker_text("0.1.0-alpha.10", true, at);
        assert_eq!(marker_restart(&quietly, "0.1.0-alpha.10", at + Duration::from_secs(30)), Some(true));
        // Asked for by the person: the window comes back, even for an app started at login.
        assert_eq!(marker_restart(&marker_text("0.1.0-alpha.10", false, at), "0.1.0-alpha.10", at), Some(false));
        // The install failed and the old version started again, or the marker is old: nothing changes.
        assert_eq!(marker_restart(&quietly, "0.1.0-alpha.9", at), None);
        assert_eq!(marker_restart(&quietly, "0.1.0-alpha.10", at + MARKER_FOR + Duration::from_secs(1)), None);
        assert_eq!(marker_restart(&quietly, "0.1.0-alpha.10", at - Duration::from_secs(1)), None);
        assert_eq!(marker_restart("not json", "0.1.0-alpha.10", at), None);
        assert_eq!(marker_restart(r#"{"version":"0.1.0-alpha.10","at":2000000000}"#, "0.1.0-alpha.10", at), None);
    }
}
