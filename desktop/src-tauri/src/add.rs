//! Adding a room with one press in the paired browser (src/browser/pairing.ts addLink; internal/docs/design/desktop-first.md,
//! "Rooms added after pairing"). A meshrooms://add link names a room, the browser device, a time and a MAC under the
//! sync key of this app's pairing.
//!
//! Any page or program can fire such a link, so the app checks it before anything runs: the device must be the paired
//! browser's, the time recent, and the MAC good under one of the sync keys in the person's `pairing.json`. Anything else
//! is dropped with no process started, so a flood of forged links can't crowd out the person's own. A link that passes
//! goes to the bridge (`person add`, with the app's proof on stdin), which checks it again with the room service and only
//! then asks in the room as a pairing does; the browser that pressed Add links the request. No window: the person pressed
//! Add in their own browser. One add per room runs at a time, and a link already used is not used again.

use serde_json::Value;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// A parsed add link (links.rs). Nothing in it is secret: the MAC is only good for this room, device and time.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Link {
    pub origin: String,
    pub room: String,
    pub device: String,
    pub at: String,
    pub mac: String,
}

/// How old a link may be, and how far ahead of this clock (src/browser/pairing.ts ADD_TTL_MS, ADD_SKEW_MS).
pub const ADD_TTL: Duration = Duration::from_secs(10 * 60);
pub const ADD_SKEW: Duration = Duration::from_secs(60);
/// Links remembered as used: one press makes one.
const USED: usize = 64;

#[derive(Debug, PartialEq, Eq)]
pub enum Check {
    Good,
    /// This app holds no sync key (paired before them, or not paired): the person pairs again.
    NoKeys,
    /// From the paired browser device and recent, but no key of this app makes its MAC: a pairing this app no longer
    /// holds (or a forgery naming that device). The person is told to pair again; nothing runs.
    Stale,
    /// Not from the paired browser, or too old: dropped without a word.
    Refused,
}

/// The person's folder as the bridge the app starts sees it: bridge.rs passes no `MESHROOMS_*` variable on, so the
/// bridge's personHome (server/person.ts) is always `~/.meshrooms/person`.
pub fn person_home(home: PathBuf) -> PathBuf {
    home.join(".meshrooms").join("person")
}

fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}

/// Checks a link against the person's `pairing.json` (its text) at `now_ms`, as `person add` will (server/person.ts addRoom).
pub fn check(link: &Link, pairing: Option<&str>, now_ms: u128) -> Check {
    let record: Value = match pairing.and_then(|text| serde_json::from_str(text).ok()) {
        Some(record) => record,
        None => return Check::NoKeys,
    };
    let mut keys: Vec<[u8; 32]> = record["sync"].as_array().map_or_else(Vec::new, |keys| {
        keys.iter().filter_map(|key| key.as_str().and_then(crate::links::decode_secret)).collect()
    });
    if keys.is_empty() {
        return Check::NoKeys;
    }
    let at = link.at.parse::<u128>().unwrap_or(0);
    let fresh = at + ADD_TTL.as_millis() > now_ms && at < now_ms + ADD_SKEW.as_millis();
    let message = format!("meshrooms-add-v1:{}:{}:{}:{}", link.origin, link.room, link.device, link.at);
    let ours = record["device"].as_str() == Some(link.device.as_str()) && fresh;
    let good = ours && keys.iter().any(|key| same(crate::control::hex(&crate::pair::hmac_sha256(key, message.as_bytes())).as_bytes(), link.mac.as_bytes()));
    for key in keys.iter_mut() {
        crate::pair::wipe(key);
    }
    if good { Check::Good } else if ours { Check::Stale } else { Check::Refused }
}

#[derive(Default)]
struct Gate {
    /// Rooms an add runs for.
    busy: Vec<String>,
    /// Links already used, by room and time, with when they were.
    used: Vec<(String, String, Instant)>,
}

impl Gate {
    /// Whether this link may start at `now`; if so, its room is busy until `done`.
    fn take(&mut self, link: &Link, now: Instant) -> bool {
        self.used.retain(|(_, _, at)| now.duration_since(*at) < ADD_TTL + ADD_SKEW);
        if self.busy.contains(&link.room) || self.used.iter().any(|(room, at, _)| *room == link.room && *at == link.at) {
            return false;
        }
        if self.used.len() >= USED {
            self.used.remove(0);
        }
        self.used.push((link.room.clone(), link.at.clone(), now));
        self.busy.push(link.room.clone());
        true
    }

    fn done(&mut self, room: &str) {
        self.busy.retain(|busy| busy != room);
    }
}

static GATE: Mutex<Gate> = Mutex::new(Gate { busy: Vec::new(), used: Vec::new() });

fn gate() -> std::sync::MutexGuard<'static, Gate> {
    GATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The bridge command for a link: its fields as flags (the app's proof goes on stdin).
pub fn args(link: &Link) -> Vec<String> {
    [
        "person", "add",
        "--origin", &link.origin,
        "--room", &link.room,
        "--device", &link.device,
        "--at", &link.at,
        "--mac", &link.mac,
    ]
    .iter()
    .map(|arg| arg.to_string())
    .collect()
}

#[cfg(debug_assertions)]
fn trace(what: &str) {
    eprintln!("add: {what}");
}
#[cfg(not(debug_assertions))]
fn trace(_: &str) {}

/// An add link arrived (links.rs): checked here, then `person add` off the main thread, then the rooms are read again.
pub fn run(app: &tauri::AppHandle, link: Link) {
    let pairing = crate::runtime::home()
        .ok()
        .map(|home| person_home(home).join("pairing.json"))
        .and_then(|file| std::fs::read_to_string(file).ok());
    let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_millis());
    match check(&link, pairing.as_deref(), now_ms) {
        Check::Good => {}
        Check::NoKeys => {
            trace("no sync key");
            crate::links::notice_limited(app, "This computer can't add rooms from your browser yet. Pair it once more: in a room in your browser, open Room settings, then You in this room, then Use the desktop app.");
            return;
        }
        Check::Stale => {
            trace("no key makes this MAC");
            crate::links::notice_limited(app, "This computer's pairing with your browser has changed, so it didn't add the room. Pair it once more: in a room in your browser, open Room settings, then You in this room, then Use the desktop app.");
            return;
        }
        Check::Refused => {
            trace("refused");
            return;
        }
    }
    if !gate().take(&link, Instant::now()) {
        trace("skipped: an add runs for this room, or this link was used");
        return;
    }
    trace("adding a room");
    crate::act(app, "Adding a room from your browser…", move |app| {
        let args = args(&link);
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let result = crate::pair::app_proof().and_then(|proof| {
            crate::bridge(app).and_then(|bridge| crate::bridge::cli_with_input(&bridge, &refs, Some(format!("{proof}\n").as_bytes())))
        });
        gate().done(&link.room);
        let state = result.as_ref().ok().and_then(|room| room["state"].as_str().map(str::to_string));
        trace(state.as_deref().unwrap_or("failed"));
        match (result, state.as_deref()) {
            (Ok(_), Some("waiting" | "joined")) => Ok(()),
            (Ok(room), _) => Err(room["error"].as_str().map(|error| format!("Could not add the room: {error}")).unwrap_or_else(|| "Could not add the room.".into())),
            (Err(error), _) => Err(error),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: &str = "0000000a-0000-4000-8000-000000000001";
    const AT: u128 = 1_764_460_800_000;
    const KEY: [u8; 32] = [3; 32];

    fn signed(key: &[u8; 32], room: &str, at: u128) -> Link {
        let (origin, device, at) = ("https://rooms.example".to_string(), "d".repeat(64), at.to_string());
        let message = format!("meshrooms-add-v1:{origin}:{room}:{device}:{at}");
        let mac = crate::control::hex(&crate::pair::hmac_sha256(key, message.as_bytes()));
        Link { origin, room: room.into(), device, at, mac }
    }
    fn pairing(keys: &[[u8; 32]]) -> String {
        serde_json::json!({ "origin": "https://rooms.example", "device": "d".repeat(64), "name": "Robin", "at": 1,
            "sync": keys.iter().map(|key| crate::pair::encode(key)).collect::<Vec<_>>() }).to_string()
    }

    #[test]
    fn only_a_link_from_the_paired_browser_under_one_of_its_keys_and_recent_passes() {
        let file = pairing(&[[9; 32], KEY]);
        assert_eq!(check(&signed(&KEY, ROOM, AT), Some(&file), AT + 1_000), Check::Good);
        // The browser's MAC for the same fields (src/browser/desktop-join.test.ts pins the same vector).
        let link = signed(&KEY, ROOM, AT);
        assert_eq!(link.mac, "b72d93fc5664742e4093976b95cc66f5c7b91d66d142894df43b09fdd834cb75");
        for (bad, why) in [
            (signed(&[4; 32], ROOM, AT), "another key"),
            (Link { room: "0000000a-0000-4000-8000-000000000002".into(), ..link.clone() }, "an edited room"),
            (Link { origin: "https://rooms.example:8443".into(), ..link.clone() }, "an edited origin"),
            (Link { at: (AT + 1).to_string(), ..link.clone() }, "an edited time"),
            (Link { mac: link.mac.to_uppercase(), ..link.clone() }, "another spelling of the MAC"),
        ] {
            assert_eq!(check(&bad, Some(&file), AT + 1_000), Check::Stale, "{why}");
        }
        assert_eq!(check(&Link { device: "e".repeat(64), ..signed(&KEY, ROOM, AT) }, Some(&file), AT + 1_000), Check::Refused, "another device");
        // Too old, or ahead of this clock by more than the skew.
        assert_eq!(check(&link, Some(&file), AT + ADD_TTL.as_millis()), Check::Refused);
        assert_eq!(check(&link, Some(&file), AT + ADD_TTL.as_millis() - 1), Check::Good);
        assert_eq!(check(&link, Some(&file), AT - ADD_SKEW.as_millis()), Check::Refused);
        // No pairing, or a pairing from before sync keys: the person is told to pair again.
        assert_eq!(check(&link, None, AT), Check::NoKeys);
        assert_eq!(check(&link, Some("{"), AT), Check::NoKeys);
        assert_eq!(check(&link, Some(&pairing(&[])), AT), Check::NoKeys);
    }

    #[test]
    fn one_add_per_room_at_a_time_and_a_used_link_never_again() {
        let mut gate = Gate::default();
        let now = Instant::now();
        let (first, other) = (signed(&KEY, ROOM, AT), signed(&KEY, "0000000a-0000-4000-8000-000000000002", AT));
        assert!(gate.take(&first, now));
        assert!(!gate.take(&Link { at: (AT + 5).to_string(), ..first.clone() }, now), "the room is busy");
        assert!(gate.take(&other, now), "another room is not");
        gate.done(&first.room);
        assert!(!gate.take(&first, now), "the same link again is a replay");
        assert!(gate.take(&Link { at: (AT + 5).to_string(), ..first.clone() }, now), "a new press is a new link");
        gate.done(&first.room);
        // Forgotten once no longer fresh anyway.
        assert!(gate.take(&first, now + ADD_TTL + ADD_SKEW));
    }

    #[test]
    fn the_person_folder_is_where_the_bridge_keeps_it() {
        // The bridge gets no MESHROOMS_* variable from the app (bridge.rs bridge_variable), so none moves it here either.
        assert!(crate::bridge::bridge_variable("MESHROOMS_PERSON_HOME") && crate::bridge::bridge_variable("MESHROOMS_AGENT_REGISTRY"));
        let home = PathBuf::from("some-home");
        assert_eq!(person_home(home.clone()), home.join(".meshrooms").join("person"));
    }

    #[test]
    fn the_link_goes_to_the_bridge_as_flags_only() {
        let link = Link {
            origin: "https://rooms.example".into(),
            room: ROOM.into(),
            device: "a".repeat(64),
            at: "1764460800000".into(),
            mac: "b".repeat(64),
        };
        assert_eq!(
            args(&link),
            [
                "person", "add", "--origin", "https://rooms.example", "--room", ROOM,
                "--device", &"a".repeat(64), "--at", "1764460800000", "--mac", &"b".repeat(64),
            ]
        );
    }
}
