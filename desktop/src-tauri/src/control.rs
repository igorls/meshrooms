//! Letting a browser control this computer's agents (docs/flows/remote-control.md, "Enrolling a controller"). A
//! meshrooms://control link (links.rs) opens a native window from the app's own bundle, and only when its origin is a
//! room service this app's person already uses (links::known_service); any other is refused before a window opens.
//!
//! The window shows the origin as its main fact, what letting the browser in means, and a code of four words it made
//! itself when it opened, from the OS's randomness. The person types that code in their browser, which then shows five
//! words bound to the link and to the code (control-client.ts controlWords); the person types those here. A page that
//! made the link knows everything in it, but not the code, which is only ever on this window: it can't show the right
//! words unless the person copies the code from here into it. Once they match, the window asks which harnesses remote
//! prompts may reach, and only Let this browser in hands the link to the bridge (`person control-enrol`), with the app's
//! proof, the browser's secret, the code and the typed words on stdin. The daemon checks the origin and the words again,
//! adds the browser as a controller (never trusted: trust is given later, in the Remote control window), and answers it
//! with this computer's keys.
//!
//! The controls are pairing's (pair.rs): the words are typed here, never filled in for the person, and they bind the
//! link's origin, name, device and key, so a link changed on its way shows other words than the browser does; one
//! enrolment waits at a time, and a second link is refused while it does; a new window opens at most every
//! links::WINDOW_EVERY; it waits 15 minutes at most; five wrong tries end it; Next and Let this browser in wait
//! links::ARMING after their step shows. The secret lives only in the pending enrolment and is zeroed as soon as it is
//! handed over, rejected, or ends. It is never logged, shown, or put on a command line; the words never go to the window
//! either.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The enrolment window's label: commands answer only to it.
pub const WINDOW: &str = "control";
pub const PENDING_FOR: Duration = Duration::from_secs(15 * 60);
pub const MAX_WRONG: u32 = 5;
/// The harnesses remote prompts can reach (server/remote-control.ts REMOTE_HARNESSES).
pub const HARNESSES: [&str; 4] = ["claude", "codex", "hermes", "agy"];
/// The window's code: this many words from the pairing list (control-client.ts CONTROL_CODE_WORDS), 32 bits. A wrong
/// guess costs one of MAX_WRONG tries.
pub const CODE_WORDS: usize = 4;

/// A fresh code for one enrolment, from the OS's randomness. None when it has none to give (no window opens then).
pub fn new_code() -> Option<String> {
    let mut bytes = [0u8; CODE_WORDS];
    getrandom::fill(&mut bytes).ok()?;
    let code = bytes.iter().map(|&byte| crate::pair::words()[byte as usize].as_str()).collect::<Vec<_>>().join(" ");
    crate::pair::wipe(&mut bytes);
    Some(code)
}

/// A meshrooms://control link as links.rs parsed it: the browser's device, its keys, and the secret for the words. No
/// Debug: it holds the secret, which it wipes when dropped.
pub struct Link {
    pub origin: String,
    /// As the link carries it: the words bind it exactly. Shown cleaned.
    pub name: String,
    pub device: String,
    pub sign: String,
    pub enc: String,
    pub enc_version: u32,
    pub enc_sig: String,
    pub secret: [u8; 32],
}

impl Drop for Link {
    fn drop(&mut self) {
        crate::pair::wipe(&mut self.secret);
    }
}

/// Canonical standard base64 (with padding, no stray bits), as the browser exports its keys. None for anything else.
pub fn base64_bytes(text: &str) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    if bytes.is_empty() || bytes.len() % 4 != 0 {
        return None;
    }
    let pad = bytes.iter().rev().take_while(|&&b| b == b'=').count();
    if pad > 2 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let (mut bits, mut count) = (0u32, 0u32);
    for &c in &bytes[..bytes.len() - pad] {
        let value = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32;
        bits = (bits << 6) | value;
        count += 6;
        if count >= 8 {
            count -= 8;
            out.push((bits >> count) as u8);
            bits &= (1 << count) - 1;
        }
    }
    (bits == 0).then_some(out)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The five words (src/browser/control-client.ts controlWords): word i is byte i of sha256 of "meshrooms-control-v2:" ++
/// secret ++ origin ++ name ++ device ++ code, each as its UTF-8 length in 4 bytes big-endian and then its bytes, ++ the
/// raw signing key. `code` is this window's code (new_code).
pub fn words(secret: &[u8; 32], origin: &str, name: &str, device: &str, code: &str, sign_key: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"meshrooms-control-v2:");
    hasher.update(secret);
    for field in [origin, name, device, code] {
        hasher.update((field.len() as u32).to_be_bytes());
        hasher.update(field.as_bytes());
    }
    hasher.update(sign_key);
    let digest = hasher.finalize();
    digest[..5].iter().map(|&byte| crate::pair::words()[byte as usize].as_str()).collect::<Vec<_>>().join(" ")
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Stage {
    /// Waiting for the typed words.
    Asking,
    /// The words matched: the window shows the choices and waits for Enrol.
    Reviewing,
    /// The bridge is enrolling the browser.
    Sending,
    Done,
    Failed(String),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// Another enrolment is waiting or under way.
    Busy,
    Expired,
    Wrong { left: u32 },
    /// Too many wrong tries: this enrolment is over.
    Ended,
    /// Nothing is waiting for this step.
    Nothing,
    /// A harness the window doesn't offer.
    Harness,
    /// Pressed before the step had shown for links::ARMING: a click meant for something else.
    Early,
    /// A window opened for a link less than links::WINDOW_EVERY ago.
    TooSoon,
}

/// What the machine's policy is now, as `person remote-policy` read it: for the window to show before Enrol.
pub struct Policy {
    pub enabled: bool,
    /// The harnesses remote prompts reach now: none while remote control is off, whatever the file lists, so the window
    /// never shows a harness ticked that an enrolment would turn on.
    pub allowed: Vec<String>,
    /// Each remote harness, its label and whether this computer has it.
    pub harnesses: Vec<(String, String, bool)>,
}

/// One enrolment. No Debug: its link holds the secret until it is handed over.
pub struct Pending {
    pub id: u64,
    link: Link,
    /// The link's name, cleaned, for the window.
    label: String,
    /// This window's code, shown on it for the person to type in their browser, and handed to the daemon with the words.
    code: String,
    words: String,
    typed: String,
    opened: Instant,
    /// When the step the person is on showed: its button waits links::ARMING from then.
    shown: Instant,
    wrong: u32,
    pub stage: Stage,
    policy: Option<Policy>,
    /// Whether reading the policy finished (or failed): the choices show only then.
    read: bool,
}

/// What Enrol hands the bridge: the command, and its stdin after the app's proof (the secret and the typed words).
pub struct Handover {
    pub id: u64,
    pub args: Vec<String>,
    pub input: Vec<u8>,
}

/// The app's one enrolment at a time. Pure: the window and the bridge are wired in below.
#[derive(Default)]
pub struct Enrolment {
    pending: Option<Pending>,
    next: u64,
    /// When a link last opened a window: the next waits links::WINDOW_EVERY.
    last_window: Option<Instant>,
}

impl Enrolment {
    fn live(&self, now: Instant) -> bool {
        match &self.pending {
            Some(p) => match p.stage {
                Stage::Asking | Stage::Reviewing => now.duration_since(p.opened) < PENDING_FOR,
                Stage::Sending => true,
                Stage::Done | Stage::Failed(_) => false,
            },
            None => false,
        }
    }

    /// Whether a link may open a window now: none is waiting or under way, and none opened in the last
    /// links::WINDOW_EVERY. Asked before anything else is read for the link.
    pub fn admit(&self, now: Instant) -> Result<(), Refused> {
        if self.live(now) {
            return Err(Refused::Busy);
        }
        if self.last_window.is_some_and(|at| now.duration_since(at) < crate::links::WINDOW_EVERY) {
            return Err(Refused::TooSoon);
        }
        Ok(())
    }

    /// A link arrived, from a known service (the caller checked), with the window's fresh `code`. Refused as admit
    /// refuses; one that ended (or expired) is replaced.
    pub fn offer(&mut self, link: Link, code: String, now: Instant) -> Result<u64, Refused> {
        self.admit(now)?;
        let key = base64_bytes(&link.sign).ok_or(Refused::Nothing)?;
        self.next += 1;
        self.last_window = Some(now);
        let words = words(&link.secret, &link.origin, &link.name, &link.device, &code, &key);
        let label = crate::text::clean(&link.name, crate::links::MAX_NAME);
        self.pending = Some(Pending { id: self.next, link, label, code, words, typed: String::new(), opened: now, shown: now, wrong: 0, stage: Stage::Asking, policy: None, read: false });
        Ok(self.next)
    }

    fn at(&mut self, stage: Stage, now: Instant) -> Result<&mut Pending, Refused> {
        let expired = match &self.pending {
            Some(p) if p.stage == stage => now.duration_since(p.opened) >= PENDING_FOR,
            _ => return Err(Refused::Nothing),
        };
        if expired {
            self.pending = None;
            return Err(Refused::Expired);
        }
        Ok(self.pending.as_mut().expect("checked above"))
    }

    /// Whether `typed` is the words, for the window's Next button. Not a try: only pressing Next counts.
    pub fn matches(&mut self, typed: &str, now: Instant) -> bool {
        self.at(Stage::Asking, now).is_ok_and(|p| crate::pair::normal(typed) == p.words)
    }

    /// Next with the typed words. A wrong one counts; the fifth ends the enrolment. The right one moves on to the choices.
    pub fn verify(&mut self, typed: &str, now: Instant) -> Result<u64, Refused> {
        let pending = self.at(Stage::Asking, now)?;
        if now.duration_since(pending.shown) < crate::links::ARMING {
            return Err(Refused::Early);
        }
        let typed = crate::pair::normal(typed);
        if typed != pending.words {
            pending.wrong += 1;
            if pending.wrong >= MAX_WRONG {
                self.pending = None;
                return Err(Refused::Ended);
            }
            return Err(Refused::Wrong { left: MAX_WRONG - pending.wrong });
        }
        pending.typed = typed;
        pending.words.clear();
        pending.stage = Stage::Reviewing;
        pending.shown = now;
        Ok(pending.id)
    }

    /// The machine's policy, read for the choices (None: it couldn't be read, and Enrol then leaves it as it is).
    pub fn policy(&mut self, id: u64, policy: Option<Policy>) {
        if let Some(pending) = self.pending.as_mut().filter(|p| p.id == id) {
            pending.policy = policy;
            pending.read = true;
        }
    }

    /// Enrol: the bridge command and its stdin. `allow`: the harnesses remote prompts may reach, sent only when the
    /// window showed the policy it changes. The browser is never trusted here: whether it may send prompts is the person's
    /// later choice, in the Remote control window, which no link opens.
    pub fn confirm(&mut self, allow: &[String], now: Instant) -> Result<Handover, Refused> {
        let pending = self.at(Stage::Reviewing, now)?;
        if !pending.read {
            return Err(Refused::Nothing);
        }
        if now.duration_since(pending.shown) < crate::links::ARMING {
            return Err(Refused::Early);
        }
        if allow.iter().any(|h| !HARNESSES.contains(&h.as_str())) {
            return Err(Refused::Harness);
        }
        let link = &mut pending.link;
        // stdin after the app's proof: the secret, the window's code, the typed words.
        let mut input = crate::pair::encode(&link.secret).into_bytes();
        input.push(b'\n');
        input.extend_from_slice(pending.code.as_bytes());
        input.push(b'\n');
        input.extend_from_slice(pending.typed.as_bytes());
        input.push(b'\n');
        crate::pair::wipe(&mut link.secret);
        pending.typed.clear();
        pending.code.clear();
        let mut args: Vec<String> = vec![
            "person".into(), "control-enrol".into(),
            "--origin".into(), link.origin.clone(),
            "--name".into(), link.name.clone(),
            "--device".into(), link.device.clone(),
            "--sign".into(), link.sign.clone(),
            "--enc".into(), link.enc.clone(),
            "--enc-version".into(), link.enc_version.to_string(),
            "--enc-sig".into(), link.enc_sig.clone(),
            "--trusted".into(), "no".into(),
        ];
        // Only a change the person made: the snapshot is up to 15 minutes old, and sending it as it was would overwrite
        // whatever they changed elsewhere meanwhile.
        if let Some(policy) = &pending.policy {
            let chosen: Vec<&str> = HARNESSES.iter().copied().filter(|h| allow.iter().any(|a| a == h)).collect();
            let shown: Vec<&str> = HARNESSES.iter().copied().filter(|h| policy.allowed.iter().any(|a| a == h)).collect();
            if chosen != shown {
                args.push("--allow".into());
                args.push(if chosen.is_empty() { "none".into() } else { chosen.join(",") });
            }
        }
        pending.stage = Stage::Sending;
        Ok(Handover { id: pending.id, args, input })
    }

    /// The bridge's answer: enrolled, or why not.
    pub fn sent(&mut self, id: u64, result: Result<Value, String>) {
        if let Some(pending) = self.pending.as_mut().filter(|p| p.id == id) {
            pending.stage = match result {
                Ok(_) => Stage::Done,
                Err(error) => Stage::Failed(crate::text::clean(&error, 200)),
            };
        }
    }

    pub fn reject(&mut self) {
        if self.pending.as_ref().is_some_and(|p| p.stage != Stage::Sending) {
            self.pending = None;
        }
    }

    /// What the window shows: the code while the words are asked for, never the words, the secret or the keys.
    pub fn view(&mut self, now: Instant) -> Value {
        let expired = match &self.pending {
            None => return json!({ "stage": "none" }),
            Some(p) => matches!(p.stage, Stage::Asking | Stage::Reviewing) && now.duration_since(p.opened) >= PENDING_FOR,
        };
        if expired {
            self.pending = None;
            return json!({ "stage": "expired" });
        }
        let pending = self.pending.as_ref().expect("checked above");
        let stage = match &pending.stage {
            Stage::Asking => "asking",
            Stage::Reviewing => "reviewing",
            Stage::Sending => "sending",
            Stage::Done => "done",
            Stage::Failed(_) => "failed",
        };
        let harnesses: Vec<Value> = pending.policy.as_ref().map(|p| p.harnesses.iter().map(|(harness, label, detected)| json!({
            "harness": harness, "label": label, "detected": detected, "allowed": p.allowed.contains(harness),
        })).collect()).unwrap_or_default();
        // How long until the step's button may be pressed, for the window to wait the same (it also waits again on focus).
        let arming = crate::links::ARMING.saturating_sub(now.duration_since(pending.shown)).as_millis() as u64;
        json!({
            "id": pending.id, "stage": stage, "name": pending.label, "origin": pending.link.origin, "read": pending.read,
            "code": if pending.stage == Stage::Asking { pending.code.as_str() } else { "" }, "armingMs": arming,
            "policyKnown": pending.policy.is_some(), "enabled": pending.policy.as_ref().is_some_and(|p| p.enabled), "harnesses": harnesses,
            "problem": match &pending.stage { Stage::Failed(why) => why.as_str(), _ => "" },
        })
    }
}

/// The policy `person remote-policy` answered, as the window shows it.
fn read_policy(answer: &Value) -> Option<Policy> {
    let enabled = answer["policy"]["enabled"].as_bool()?;
    let listed: Vec<String> = answer["policy"]["harnesses"].as_array()?.iter().filter_map(|h| h.as_str()).filter(|h| HARNESSES.contains(h)).map(String::from).collect();
    let allowed = if enabled { listed } else { Vec::new() };
    let harnesses = answer["harnesses"].as_array()?.iter().filter_map(|row| {
        let harness = row["harness"].as_str().filter(|h| HARNESSES.contains(h))?;
        Some((harness.to_string(), crate::text::clean(row["label"].as_str().unwrap_or(harness), 40), row["detected"].as_bool().unwrap_or(false)))
    }).collect();
    Some(Policy { enabled, allowed, harnesses })
}

// The window and the bridge.

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

fn state(app: &AppHandle) -> std::sync::MutexGuard<'_, Enrolment> {
    crate::lock(app.state::<Mutex<Enrolment>>().inner())
}

/// A control link arrived (links.rs). Its window opens only when no other enrolment waits, none opened in the last
/// links::WINDOW_EVERY, and the link names a room service this app's person already uses; otherwise a notice says so, at
/// most once per links::NOTICE_EVERY, and nothing else happens.
pub fn open(app: &AppHandle, link: Link) {
    let admitted = state(app).admit(Instant::now());
    if let Err(refused) = admitted {
        busy(app, refused);
        return;
    }
    // Before any window: a page can put any origin in a link.
    if !crate::links::known_service(&link.origin, &crate::links::services(app), cfg!(debug_assertions)) {
        crate::links::notice_limited(app, crate::links::UNKNOWN_SERVICE);
        return;
    }
    // Remote control off (a new install's default): no window and no code. Only the person turns it on, in the Remote
    // control window; a link never does. A switch that can't be read counts as off.
    if !switched_on(&crate::cli(app, &["person", "remote-switch"])) {
        crate::links::notice_limited(app, REMOTE_OFF);
        return;
    }
    let Some(code) = new_code() else {
        crate::links::notice_limited(app, "Meshrooms couldn't make a code for this. No action was taken.");
        return;
    };
    let offered = state(app).offer(link, code, Instant::now());
    match offered {
        Ok(id) => {
            // No window, no one to type the words or reject them: the enrolment goes rather than block others for 15 minutes.
            if !show(app) {
                state(app).reject();
                return;
            }
            // The choices show the machine's policy as it is: read meanwhile, before the words are typed.
            let app = app.clone();
            std::thread::spawn(move || {
                let policy = crate::cli(&app, &["person", "remote-policy"]).ok().as_ref().and_then(read_policy);
                state(&app).policy(id, policy);
            });
        }
        Err(refused) => busy(app, refused),
    }
}

/// What a control link says while remote control is off here: nothing else happens.
pub const REMOTE_OFF: &str = "Remote control is off on this computer, so no browser can be let in. To use it, turn it on in Meshrooms' Remote control window (in the tray menu) and open the link again. This link was ignored.";

/// Whether `person remote-switch` said remote control is on. Anything else (off, an error, an answer it can't read) is off.
pub fn switched_on(answer: &Result<Value, String>) -> bool {
    matches!(answer, Ok(value) if value["enabled"] == Value::Bool(true))
}

/// Remote control was turned off in the Remote control window: an enrolment waiting for the person goes, with its code
/// and its secret, and so does its window. One already handed to the daemon is refused there.
pub fn switched_off(app: &AppHandle) {
    let waiting = {
        let mut enrolment = state(app);
        let waiting = enrolment.pending.as_ref().is_some_and(|p| matches!(p.stage, Stage::Asking | Stage::Reviewing));
        enrolment.reject();
        waiting
    };
    if waiting {
        if let Some(window) = app.get_webview_window(WINDOW) {
            let _ = window.close();
        }
    }
}

/// A link refused because another enrolment waits, or one opened a moment ago. The waiting window comes forward only with
/// the notice, so a page firing links can't keep taking the focus.
fn busy(app: &AppHandle, refused: Refused) {
    let detail = match refused {
        Refused::TooSoon => "A browser asked to control this computer a moment ago. Wait a few seconds and try again; this link was ignored.",
        _ => "Another browser is already waiting to be let in. Finish or reject it in its window first; this link was ignored.",
    };
    if crate::links::notice_limited(app, detail) && refused == Refused::Busy {
        if let Some(window) = app.get_webview_window(WINDOW) {
            let _ = window.set_focus();
        }
    }
}

fn show(app: &AppHandle) -> bool {
    let window = match app.get_webview_window(WINDOW) {
        Some(window) => window,
        None => match WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("control.html".into()))
            .title("Meshrooms: control this computer")
            .inner_size(520.0, 640.0)
            .build()
        {
            Ok(window) => window,
            Err(_) => return false,
        },
    };
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    let _ = window.show();
    let _ = window.set_focus();
    true
}

/// Ends an enrolment under way however its thread ends: one that stopped without an answer (a panic) must not leave
/// every later link refused as busy.
struct Finish {
    app: AppHandle,
    id: u64,
    done: bool,
}

impl Drop for Finish {
    fn drop(&mut self) {
        if !self.done {
            state(&self.app).sent(self.id, Err("Letting the browser in stopped unexpectedly. Start again from your browser.".into()));
        }
    }
}

/// The window closed: an enrolment still waiting for the person is dropped (and its secret with it).
pub fn closed(app: &AppHandle) {
    state(app).reject();
}

fn refusal(refused: Refused) -> String {
    match refused {
        Refused::Wrong { left } => format!("Those aren't the words your browser shows. {left} tries left."),
        Refused::Ended => "Too many wrong tries. This was cancelled; start again from your browser.".into(),
        Refused::Expired => "This expired. Start again from your browser.".into(),
        Refused::Busy => "Another browser is being let in. Wait for it to finish.".into(),
        Refused::Nothing => "Nothing is waiting for this.".into(),
        Refused::Harness => "That harness can't be prompted remotely.".into(),
        Refused::Early => "Wait a moment, then press it again.".into(),
        Refused::TooSoon => "Wait a few seconds, then start again from your browser.".into(),
    }
}

/// Next: the typed words, checked here.
pub fn verify_typed(app: &AppHandle, typed: &str) -> Result<(), String> {
    state(app).verify(typed, Instant::now()).map(|_| ()).map_err(refusal)
}

/// Enrol: the bridge adds the browser as a controller of this computer, with the person's choices.
pub fn confirm(app: &AppHandle, allow: Vec<String>) -> Result<(), String> {
    let Handover { id, args, mut input } = state(app).confirm(&allow, Instant::now()).map_err(refusal)?;
    let app = app.clone();
    std::thread::spawn(move || {
        let mut finish = Finish { app: app.clone(), id, done: false };
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        // stdin: the app's proof, then the browser's secret, the window's code and the typed words.
        let result = crate::pair::app_proof().and_then(|proof| {
            let mut stdin = format!("{proof}\n").into_bytes();
            stdin.extend_from_slice(&input);
            let result = crate::bridge(&app).and_then(|bridge| crate::bridge::cli_with_input(&bridge, &refs, Some(&stdin)));
            crate::pair::wipe(&mut stdin);
            result
        });
        crate::pair::wipe(&mut input);
        state(&app).sent(id, result);
        finish.done = true;
    });
    Ok(())
}

fn ours(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == WINDOW { Ok(()) } else { Err("Not available here.".into()) }
}

#[tauri::command]
pub fn control_view(window: WebviewWindow) -> Result<Value, String> {
    ours(&window)?;
    Ok(state(window.app_handle()).view(Instant::now()))
}

#[tauri::command]
pub fn control_check(window: WebviewWindow, typed: String) -> Result<bool, String> {
    ours(&window)?;
    Ok(state(window.app_handle()).matches(&typed, Instant::now()))
}

#[tauri::command]
pub fn control_verify(window: WebviewWindow, typed: String) -> Result<(), String> {
    ours(&window)?;
    verify_typed(window.app_handle(), &typed)
}

#[tauri::command]
pub fn control_confirm(window: WebviewWindow, allow: Vec<String>) -> Result<(), String> {
    ours(&window)?;
    confirm(window.app_handle(), allow)
}

#[tauri::command]
pub fn control_reject(window: WebviewWindow) -> Result<(), String> {
    ours(&window)?;
    closed(window.app_handle());
    let _ = window.close();
    Ok(())
}

/// Close: the window goes. An enrolment under way finishes with the daemon; one still waiting for the person is dropped.
#[tauri::command]
pub fn control_close(window: WebviewWindow) -> Result<(), String> {
    ours(&window)?;
    let _ = window.close();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::links::ARMING;

    /// The key the browser exports (65 bytes: 0x04 then 0..63), base64, as in the TypeScript vectors.
    const SIGN: &str = "BAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4fICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=";
    /// The window's code in these tests, and the words a browser shows for it and `link(count())`.
    const CODE: &str = "acorn actor adapt agent";
    const WORDS: &str = "attic fossil radar candy actor";
    fn count() -> [u8; 32] {
        std::array::from_fn(|i| i as u8)
    }
    fn link(secret: [u8; 32]) -> Link {
        Link {
            origin: "https://rooms.example".into(), name: "Robin".into(), device: "b".repeat(64), sign: SIGN.into(),
            enc: SIGN.into(), enc_version: 1, enc_sig: "A".repeat(86) + "==", secret,
        }
    }
    fn offer(enrolment: &mut Enrolment, secret: [u8; 32], now: Instant) -> Result<u64, Refused> {
        enrolment.offer(link(secret), CODE.into(), now)
    }
    fn policy() -> Option<Policy> {
        Some(Policy { enabled: false, allowed: vec![], harnesses: vec![("claude".into(), "Claude Code".into(), true), ("codex".into(), "Codex".into(), false)] })
    }
    fn on(allowed: &[&str]) -> Option<Policy> {
        Some(Policy { enabled: true, allowed: allowed.iter().map(|h| h.to_string()).collect(), harnesses: vec![("claude".into(), "Claude Code".into(), true), ("codex".into(), "Codex".into(), true)] })
    }
    /// The next window's time: past the least time between two of them.
    fn later(now: Instant) -> Instant {
        now + crate::links::WINDOW_EVERY
    }

    #[test]
    fn the_words_are_the_browsers_and_bound_to_the_windows_code() {
        // The same vectors as the TypeScript controlWords (computed from src/browser/control-client.ts).
        let key = base64_bytes(SIGN).unwrap();
        assert_eq!(key.len(), 65);
        assert_eq!(words(&count(), "https://rooms.example", "Robin", &"b".repeat(64), CODE, &key), WORDS);
        assert_eq!(words(&[0; 32], "https://rooms.example", "Zoë Laptop", &"a".repeat(64), "whale wolf yacht zebra", &key), "cinema reef lagoon crown jewel");
        // Every field counts, the window's code too: a page that made the link, without the code, can't show these.
        assert_eq!(words(&count(), "https://rooms.example", "Robin", &"b".repeat(64), "acorn actor adapt alarm", &key), "actor locket quilt lava easel");
        assert_ne!(words(&count(), "https://rooms.example", "Robin ", &"b".repeat(64), CODE, &key), WORDS);
        assert_ne!(words(&count(), "https://other.example", "Robin", &"b".repeat(64), CODE, &key), WORDS);
    }

    #[test]
    fn each_window_makes_its_own_code_from_the_pairing_words() {
        let codes: Vec<String> = (0..64).map(|_| new_code().unwrap()).collect();
        for code in &codes {
            let words: Vec<&str> = code.split(' ').collect();
            assert_eq!(words.len(), CODE_WORDS, "{code}");
            assert!(words.iter().all(|w| crate::pair::words().iter().any(|known| known == w)), "{code}");
        }
        // 32 bits each: 64 of them don't repeat.
        let mut unique = codes.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), codes.len());
    }

    #[test]
    fn base64_is_canonical_only() {
        assert_eq!(base64_bytes("AAAA"), Some(vec![0, 0, 0]));
        assert_eq!(base64_bytes("AA=="), Some(vec![0]));
        assert_eq!(base64_bytes("AB=="), None); // Stray bits.
        assert_eq!(base64_bytes("AAA"), None);
        assert_eq!(base64_bytes("A=AA"), None);
        assert_eq!(base64_bytes("AA-_"), None); // base64url is not this.
        assert_eq!(base64_bytes(""), None);
    }

    #[test]
    fn the_code_shows_the_words_are_typed_five_wrong_end_it_and_enrol_hands_over_the_secret_once() {
        let now = Instant::now();
        let armed = now + ARMING;
        let mut enrolment = Enrolment::default();
        let id = offer(&mut enrolment, count(), now).unwrap();
        // One at a time.
        assert_eq!(offer(&mut enrolment, [0; 32], now), Err(Refused::Busy));
        assert!(!enrolment.matches("attic fossil radar candy", now));
        assert!(enrolment.matches("  ATTIC fossil, radar-candy  actor ", now));
        // The window shows its code, the origin and how long Next waits; never the words or the secret.
        let view = enrolment.view(now);
        assert_eq!(view["code"], CODE);
        assert_eq!(view["origin"], "https://rooms.example");
        assert_eq!(view["armingMs"], ARMING.as_millis() as u64);
        let text = view.to_string();
        assert!(!text.contains("attic") && !text.contains("secret"));
        // Next waits a moment after the window shows: a click meant for something else can't press it.
        assert_eq!(enrolment.verify(WORDS, now), Err(Refused::Early));
        assert_eq!(enrolment.verify("wrong words here", armed), Err(Refused::Wrong { left: 4 }));
        assert_eq!(enrolment.verify(WORDS, armed), Ok(id));
        // The code is no longer shown once the words matched.
        assert_eq!(enrolment.view(armed)["code"], "");
        // Not before the policy was read.
        assert_eq!(enrolment.confirm(&[], armed + ARMING).err(), Some(Refused::Nothing));
        enrolment.policy(id, policy());
        assert_eq!(enrolment.view(armed)["harnesses"][0], json!({ "harness": "claude", "label": "Claude Code", "detected": true, "allowed": false }));
        // Let this browser in waits a moment after the choices show, too.
        assert_eq!(enrolment.confirm(&["claude".into()], armed).err(), Some(Refused::Early));
        let ready = armed + ARMING;
        assert_eq!(enrolment.confirm(&["exec".into()], ready).err(), Some(Refused::Harness));
        // Refused before anything was handed over: the secret is still there.
        assert_eq!(enrolment.pending.as_ref().unwrap().link.secret, count());
        let handover = enrolment.confirm(&["codex".into(), "claude".into()], ready).unwrap();
        assert_eq!(handover.id, id);
        let args = handover.args.join(" ");
        assert!(args.starts_with("person control-enrol --origin https://rooms.example --name Robin --device "));
        // Never trusted from this window: that is the Remote control window's, later.
        assert!(args.ends_with("--trusted no --allow claude,codex"));
        assert!(!args.contains("attic") && !args.contains("acorn") && !args.contains(&crate::pair::encode(&count())));
        assert_eq!(String::from_utf8(handover.input).unwrap(), format!("{}\n{CODE}\n{WORDS}\n", crate::pair::encode(&count())));
        // Handed over once: the link no longer holds the secret, and Enrol can't be pressed again.
        assert_eq!(enrolment.confirm(&[], ready).err(), Some(Refused::Nothing));
        assert_eq!(enrolment.pending.as_ref().unwrap().link.secret, [0; 32]);
        // While it is sent, nothing else waits; then the answer.
        assert_eq!(offer(&mut enrolment, [0; 32], later(now)), Err(Refused::Busy));
        enrolment.sent(id, Ok(json!({})));
        assert_eq!(enrolment.view(ready)["stage"], "done");
        assert!(offer(&mut enrolment, [0; 32], later(now)).is_ok());
    }

    #[test]
    fn a_page_firing_links_gets_one_window_per_interval_and_never_two_at_once() {
        let now = Instant::now();
        let mut enrolment = Enrolment::default();
        assert_eq!(enrolment.admit(now), Ok(()));
        offer(&mut enrolment, count(), now).unwrap();
        assert_eq!(enrolment.admit(now), Err(Refused::Busy));
        // Rejected at once: the next link still waits out the interval, so rejecting doesn't invite the next window.
        enrolment.reject();
        assert_eq!(enrolment.admit(now + crate::links::WINDOW_EVERY / 2), Err(Refused::TooSoon));
        assert_eq!(offer(&mut enrolment, count(), now + crate::links::WINDOW_EVERY / 2), Err(Refused::TooSoon));
        assert_eq!(enrolment.admit(later(now)), Ok(()));
        // A new window gets a new code: an old one, seen earlier, doesn't give its words.
        let id = enrolment.offer(link(count()), "whale wolf yacht zebra".into(), later(now)).unwrap();
        assert_eq!(enrolment.verify(WORDS, later(now) + ARMING), Err(Refused::Wrong { left: 4 }));
        let key = base64_bytes(SIGN).unwrap();
        let fresh = words(&count(), "https://rooms.example", "Robin", &"b".repeat(64), "whale wolf yacht zebra", &key);
        assert_eq!(enrolment.verify(&fresh, later(now) + ARMING), Ok(id));
    }

    #[test]
    fn five_wrong_tries_end_it_it_expires_and_a_policy_it_could_not_read_is_left_alone() {
        let mut now = Instant::now();
        let mut enrolment = Enrolment::default();
        offer(&mut enrolment, count(), now).unwrap();
        for left in (1..MAX_WRONG).rev() {
            assert_eq!(enrolment.verify("not it", now + ARMING), Err(Refused::Wrong { left }));
        }
        assert_eq!(enrolment.verify("not it", now + ARMING), Err(Refused::Ended));
        assert_eq!(enrolment.view(now)["stage"], "none");
        // Expired after 15 minutes.
        now = later(now);
        offer(&mut enrolment, count(), now).unwrap();
        assert_eq!(enrolment.verify(WORDS, now + PENDING_FOR), Err(Refused::Expired));
        // A policy that couldn't be read: Enrol sends no --allow.
        now += PENDING_FOR;
        let id = offer(&mut enrolment, count(), now).unwrap();
        enrolment.verify(WORDS, now + ARMING).unwrap();
        enrolment.policy(id, None);
        let handover = enrolment.confirm(&["claude".into()], now + ARMING * 2).unwrap();
        assert!(handover.args.join(" ").ends_with("--trusted no"));
        enrolment.sent(id, Err("The words don't match.\nsecond line".into()));
        assert_eq!(enrolment.view(now)["problem"], "The words don't match. second line");
        // Rejecting drops a waiting one, never one under way.
        now = later(now);
        offer(&mut enrolment, count(), now).unwrap();
        enrolment.reject();
        assert_eq!(enrolment.view(now)["stage"], "none");
    }

    #[test]
    fn allow_is_sent_only_when_the_person_changed_the_ticks_and_a_failed_one_is_replaced() {
        let mut now = Instant::now();
        let mut enrolment = Enrolment::default();
        let mut go = |enrolment: &mut Enrolment, policy: Option<Policy>, allow: &[&str]| {
            now = later(now);
            let id = offer(enrolment, count(), now).unwrap();
            enrolment.verify(WORDS, now + ARMING).unwrap();
            enrolment.policy(id, policy);
            let args = enrolment.confirm(&allow.iter().map(|h| h.to_string()).collect::<Vec<_>>(), now + ARMING * 2).unwrap().args.join(" ");
            enrolment.sent(id, Err("stopped".into()));
            args
        };
        // As shown: nothing to change.
        assert!(go(&mut enrolment, on(&["claude"]), &["claude"]).ends_with("--trusted no"));
        // Changed: sent, in the window's order.
        assert!(go(&mut enrolment, on(&["claude"]), &["codex", "claude"]).ends_with("--allow claude,codex"));
        assert!(go(&mut enrolment, on(&["claude"]), &[]).ends_with("--allow none"));
        // Off, with nothing ticked: still off, and nothing sent.
        assert!(go(&mut enrolment, policy(), &[]).ends_with("--trusted no"));
        // Each of those ended Failed, and the next link replaced it.
        assert_eq!(enrolment.view(Instant::now())["stage"], "failed");
    }

    #[test]
    fn the_harnesses_are_the_daemons_and_the_window_may_call_its_six_commands_only() {
        let source = include_str!("../../../server/remote-control.ts");
        assert!(source.contains("export const REMOTE_HARNESSES = ['claude', 'codex', 'hermes', 'agy'] as const;"));
        assert_eq!(HARNESSES, ["claude", "codex", "hermes", "agy"]);
        // The code's length and the link's version are the browser's.
        let client = include_str!("../../../src/browser/control-client.ts");
        assert!(client.contains(&format!("export const CONTROL_CODE_WORDS = {CODE_WORDS};")));
        assert!(client.contains("export const CONTROL_LINK_VERSION = '2';"));
        let capability: Value = serde_json::from_str(include_str!("../capabilities/control.json")).unwrap();
        assert_eq!(capability["windows"], json!([WINDOW]));
        assert_eq!(capability["permissions"], json!(["allow-control-view", "allow-control-check", "allow-control-verify", "allow-control-confirm", "allow-control-reject", "allow-control-close"]));
    }

    #[test]
    fn the_window_offers_no_trust_and_waits_before_its_buttons() {
        let html = include_str!("../../ui/control.html");
        let js = include_str!("../../ui/control.js");
        // No "trusted" choice at enrolment: the Remote control window gives it later.
        assert!(!html.contains("id=\"trusted\"") && !js.contains("trusted:"));
        // The confirming buttons wait out the app's arming time, and again after the window comes back into focus.
        assert!(js.contains("armingMs") && js.contains("addEventListener('focus'"));
        assert!(js.contains(&format!("ARMING_MS = {}", ARMING.as_millis())));
    }

    #[test]
    fn a_link_opens_a_window_only_while_remote_control_is_on() {
        assert!(switched_on(&Ok(json!({ "enabled": true, "by": "app", "changedAt": 1 }))));
        for answer in [Ok(json!({ "enabled": false, "by": "install" })), Ok(json!({ "enabled": "true" })), Ok(json!({})), Err("The bridge didn't answer.".to_string())] {
            assert!(!switched_on(&answer), "{answer:?}");
        }
        // Checked in open() before a code is made or a window opens.
        let source = include_str!("control.rs");
        let open = &source[source.find("pub fn open(").unwrap()..source.find("fn busy(").unwrap()];
        assert!(open.find("switched_on(").unwrap() < open.find("new_code()").unwrap());
        assert!(open.find("switched_on(").unwrap() < open.find(".offer(").unwrap());
    }

    #[test]
    fn turning_remote_control_off_drops_a_waiting_enrolment_and_its_secret() {
        let now = Instant::now();
        let mut enrolment = Enrolment::default();
        offer(&mut enrolment, count(), now).unwrap();
        enrolment.verify(WORDS, now + ARMING).unwrap();
        // What switched_off does to the state.
        enrolment.reject();
        assert_eq!(enrolment.view(now)["stage"], "none");
        assert!(enrolment.pending.is_none());
    }

    #[test]
    fn the_policy_answer_is_read_strictly() {
        let answer = json!({ "policy": { "enabled": true, "harnesses": ["claude", "exec"], "trusted": [] },
            "harnesses": [{ "harness": "claude", "label": "Claude Code", "detected": true }, { "harness": "exec", "label": "Custom", "detected": true }] });
        let policy = read_policy(&answer).unwrap();
        assert!(policy.enabled);
        assert_eq!(policy.allowed, vec!["claude".to_string()]);
        assert_eq!(policy.harnesses, vec![("claude".to_string(), "Claude Code".to_string(), true)]);
        assert!(read_policy(&json!({})).is_none());
        // Off: nothing shows as allowed, whatever the file lists, so Enrol can't turn it on unasked.
        let off = read_policy(&json!({ "policy": { "enabled": false, "harnesses": ["claude"], "trusted": [] }, "harnesses": [] })).unwrap();
        assert!(!off.enabled);
        assert!(off.allowed.is_empty());
        // A policy the bridge couldn't read comes as null: unknown, not off.
        assert!(read_policy(&json!({ "policy": null, "harnesses": [] })).is_none());
    }
}
