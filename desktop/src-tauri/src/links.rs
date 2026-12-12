//! Untrusted deep links stop at a native window; nothing here acts on its own.
//! `join` goes to join.rs: a room this computer is already in opens, and anything else waits for the person in the join
//! window. `pair` opens the pairing window (pair.rs), where the person types the phrase their browser shows before
//! anything happens. `control` opens the enrolment window (control.rs), which shows a code of its own for the person to
//! type in their browser, then takes the words the browser shows from it, before that browser may control this
//! computer's agents. `pair` and `control` are refused before any window opens unless they name a room service this
//! app's person already uses (`known_service`). `add` goes to add.rs: the bridge adds the room only when the link's MAC
//! checks out under the sync key of this app's pairing, so a link from anywhere else gets nothing done.
//! `open` is what a notification's Open button follows (notify.rs): it opens a room this computer is already in, or
//! shows one of the app's own windows, which the tray does for anyone at this computer, and nothing else. The Remote
//! control window is not one of them: no link raises it.
//! Do not derive Debug/Serialize for requests or retain/log raw links: a pair link carries the browser's secret.

use sha2::Digest;
use url::Url;

const MAX_LINK: usize = 8192;
/// A pairing link is at most 4 KB: 64 rooms and a name fit well within it.
const MAX_PAIR_LINK: usize = 4096;
/// An enrolment link: three keys, a secret, an origin and a name, well within 4 KB.
const MAX_CONTROL_LINK: usize = 4096;
/// An add link: an origin, a room, a device id, a time and a MAC.
const MAX_ADD_LINK: usize = 1024;
/// An open link: a version and a room id, or a window's name.
const MAX_OPEN_LINK: usize = 128;
/// An account sign-in callback link: state + code or error.
const MAX_ACCOUNT_LINK: usize = 1024;
/// An enrolment link's name as it comes, before cleaning: the words bind it exactly, so it is bounded, not cut.
const MAX_RAW_NAME: usize = 256;
const MAX_ORIGIN: usize = 512;
pub const MAX_PAIR_ROOMS: usize = 64;
/// A pairing link's name, in characters, once cleaned (src/browser/pairing.ts caps it the same way).
pub const MAX_NAME: usize = 64;

pub enum Request {
    /// From the hosted room page (src/browser/desktop-join.ts joinLink). `proof`: the room link's secret and host pin,
    /// when the page was opened from a link that carried them; they go to `person join` on its stdin, never on a command
    /// line, and are never logged or shown.
    Join { origin: String, room: String, proof: LinkProof },
    /// From the person's browser (src/browser/pairing.ts). The secret and the sync key (v=3 links; none in v=2) go
    /// straight into the pending pairing, which wipes them when it ends; they are never logged, shown, or put on a command
    /// line.
    Pair { origin: String, name: String, device: String, rooms: Vec<String>, secret: [u8; 32], sync: Option<[u8; 32]> },
    /// From the person's browser (src/browser/control-client.ts controlLink): it asks to control this computer's agents.
    /// The link wipes its secret when it is dropped.
    Control(crate::control::Link),
    /// From the paired browser's Add to desktop app (src/browser/pairing.ts addLink): add one room, no window.
    Add(crate::add::Link),
    /// From one of the app's own notifications (notify.rs open_link): what the notification was about.
    Open(crate::notify::Target),
    /// From the BentoKit OIDC callback for desktop sign-in (`meshrooms://account?state=...&code=...` or `?error=...`).
    Account { state: Option<String>, code: Option<String>, error: Option<String> },
}

/// What a room link carries beyond its room (src/browser/join-proof.ts, relay-crypto.ts parseHostPin): `k`, the link's
/// secret (43 base64url characters), and `h`, the pin of the room's host (32 to 64 lowercase hex characters). The same
/// shapes as every other hop checks; a link with either in another shape, or either twice, is refused.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct LinkProof {
    pub key: Option<String>,
    pub pin: Option<String>,
}

impl std::fmt::Debug for LinkProof {
    /// Never the secret: only whether the link carried each part.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LinkProof").field("key", &self.key.is_some()).field("pin", &self.pin.is_some()).finish()
    }
}

impl LinkProof {
    /// The fragment `person join` reads on stdin (`k=…&h=…`), or nothing when the link carried neither.
    pub fn fragment(&self) -> Option<String> {
        let parts: Vec<String> = [self.key.as_ref().map(|k| format!("k={k}")), self.pin.as_ref().map(|h| format!("h={h}"))].into_iter().flatten().collect();
        (!parts.is_empty()).then(|| parts.join("&"))
    }
}

/// A room link's secret: 43 base64url characters (src/browser/join-proof.ts JOIN_KEY).
pub(crate) fn link_key(text: &str) -> bool {
    text.len() == 43 && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A host pin: 32 to 64 lowercase hex characters (src/browser/relay-crypto.ts HEX_PIN). Honest links carry 32.
pub(crate) fn host_pin(text: &str) -> bool {
    (32..=64).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Debug, PartialEq, Eq)]
pub enum Invalid {
    Shape,
    Length,
    Query,
    Origin,
    Room,
    Version,
    Name,
    Secret,
    Device,
    Key,
}

/// Parse without I/O, resolving names, or changing device/daemon state.
pub fn parse(raw: &str) -> Result<Request, Invalid> {
    if raw.len() > MAX_LINK {
        return Err(Invalid::Length);
    }
    if !raw.is_ascii()
        || raw
            .bytes()
            .any(|b| b.is_ascii_control() || b == b' ' || b == b'\\')
    {
        return Err(Invalid::Shape);
    }
    let rest = raw.strip_prefix("meshrooms://").ok_or(Invalid::Shape)?;
    let (action, query) = rest.split_once('?').ok_or(Invalid::Shape)?;
    // The Windows shell hands a registered scheme's link to its handler with a slash after the host: a browser's
    // `meshrooms://pair?…` arrives as `meshrooms://pair/?…`. That one slash, and nothing else, is the same link.
    let action = action.strip_suffix('/').unwrap_or(action);
    if !matches!(action, "join" | "pair" | "control" | "add" | "open" | "account") || query.is_empty() || query.contains('#') {
        return Err(Invalid::Shape);
    }
    // Reject malformed escapes before the URL library's forgiving form decoder.
    let bytes = query.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit()
            {
                return Err(Invalid::Query);
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    if action == "open" {
        if raw.len() > MAX_OPEN_LINK {
            return Err(Invalid::Length);
        }
        // A room, or one of the app's windows by name: never both, and nothing a page could add to either. Not the Remote
        // control window, whose switches let browsers prompt this computer's agents: only the tray and the app open it.
        let room = query.split('&').any(|item| item.starts_with("room="));
        let [version, what] = fields(query, ["v", if room { "room" } else { "window" }])?;
        if version != "1" {
            return Err(Invalid::Version);
        }
        use crate::notify::Target;
        return Ok(Request::Open(match (room, what.as_str()) {
            (true, id) if room_id(id) => Target::Room(what),
            (true, _) => return Err(Invalid::Room),
            (false, "review") => Target::Review,
            (false, "approvals") => Target::Approvals,
            (false, "home") => Target::Home,
            (false, _) => return Err(Invalid::Query),
        }));
    }
    if action == "account" {
        if raw.len() > MAX_ACCOUNT_LINK {
            return Err(Invalid::Length);
        }
        let mut state = None;
        let mut code = None;
        let mut error = None;
        let parsed = Url::parse(raw).map_err(|_| Invalid::Query)?;
        for (key, value) in parsed.query_pairs() {
            match key.as_ref() {
                "state" => {
                    if state.is_some() || value.len() != 43 || !value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
                        return Err(Invalid::Query);
                    }
                    state = Some(value.into_owned());
                }
                "code" => {
                    if code.is_some() || value.is_empty() || value.len() > 512 || !value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~')) {
                        return Err(Invalid::Query);
                    }
                    code = Some(value.into_owned());
                }
                "error" => {
                    if error.is_some() || value.is_empty() || value.len() > 40 || !value.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
                        return Err(Invalid::Query);
                    }
                    error = Some(value.into_owned());
                }
                _ => return Err(Invalid::Query),
            }
        }
        if error.is_some() && state.is_none() && code.is_none() {
            return Ok(Request::Account { state: None, code: None, error });
        }
        if error.is_none() && state.is_some() && code.is_some() {
            return Ok(Request::Account { state, code, error: None });
        }
        return Err(Invalid::Query);
    }
    if action == "pair" {
        if raw.len() > MAX_PAIR_LINK {
            return Err(Invalid::Length);
        }
        // Another version is refused as such, whatever fields it has (v=1 had no device and is no longer taken). v=3 adds
        // the sync key the browser adds rooms with later (add.rs); v=2 is the same link without it.
        if query.split('&').any(|item| item.starts_with("v=") && item != "v=2" && item != "v=3") {
            return Err(Invalid::Version);
        }
        let (version, origin, name, device, rooms, secret, sync) = if query.split('&').any(|item| item == "v=3") {
            let [version, origin, name, device, rooms, secret, sync] = fields(query, ["v", "origin", "name", "device", "rooms", "secret", "sync"])?;
            (version, origin, name, device, rooms, secret, Some(sync))
        } else {
            let [version, origin, name, device, rooms, secret] = fields(query, ["v", "origin", "name", "device", "rooms", "secret"])?;
            (version, origin, name, device, rooms, secret, None)
        };
        if version != "2" && version != "3" {
            return Err(Invalid::Version);
        }
        validate_origin(&origin)?;
        // The browser's device id: only that browser device can link what this pairing asks (pairing.ts).
        if device.len() != 64 || !device.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return Err(Invalid::Device);
        }
        // Controls, bidi overrides and invisible formatting go; whitespace collapses; long names are cut.
        let name = crate::text::clean(&name, MAX_NAME);
        if name.is_empty() {
            return Err(Invalid::Name);
        }
        let mut list: Vec<String> = Vec::new();
        for room in rooms.split(',') {
            if !room_id(room) {
                return Err(Invalid::Room);
            }
            if !list.iter().any(|known| known == room) {
                list.push(room.to_string());
            }
        }
        if list.len() > MAX_PAIR_ROOMS {
            return Err(Invalid::Room);
        }
        let mut secret = decode_secret(&secret).ok_or(Invalid::Secret)?;
        let sync = match sync {
            Some(text) => match decode_secret(&text) {
                Some(key) => Some(key),
                None => {
                    crate::pair::wipe(&mut secret);
                    return Err(Invalid::Secret);
                }
            },
            None => None,
        };
        return Ok(Request::Pair { origin, name, device, rooms: list, secret, sync });
    }
    if action == "control" {
        if raw.len() > MAX_CONTROL_LINK {
            return Err(Invalid::Length);
        }
        // v=2 only: a v=1 link's words came from the link alone, so the page that made it could show them
        // (control-client.ts CONTROL_LINK_VERSION).
        if query.split('&').any(|item| item.starts_with("v=") && item != "v=2") {
            return Err(Invalid::Version);
        }
        let [version, origin, name, device, sign, enc, enc_version, enc_sig, secret] =
            fields(query, ["v", "origin", "name", "device", "sign", "enc", "encVersion", "encSig", "secret"])?;
        if version != "2" {
            return Err(Invalid::Version);
        }
        validate_origin(&origin)?;
        // The words bind the name as it comes, and it goes on a command line: no control characters (a browser's name
        // never has one), and not too long.
        if name.chars().count() > MAX_RAW_NAME || name.chars().any(char::is_control) || crate::text::clean(&name, MAX_NAME).is_empty() {
            return Err(Invalid::Name);
        }
        // Raw uncompressed P-256 points (65 bytes, 0x04 first) and a 64-byte signature, in canonical base64.
        let point = |text: &str| crate::control::base64_bytes(text).filter(|bytes| bytes.len() == 65 && bytes[0] == 4);
        let sign_key = point(&sign).ok_or(Invalid::Key)?;
        if point(&enc).is_none() || crate::control::base64_bytes(&enc_sig).filter(|sig| sig.len() == 64).is_none() {
            return Err(Invalid::Key);
        }
        // The device id is its signing key's sha256 (protocol.ts deviceId): one can't be named with another's key.
        if device != crate::control::hex(&sha2::Sha256::digest(&sign_key)) {
            return Err(Invalid::Device);
        }
        let enc_version = enc_version.parse::<u32>().ok().filter(|v| *v >= 1 && v.to_string() == enc_version).ok_or(Invalid::Key)?;
        let secret = decode_secret(&secret).ok_or(Invalid::Secret)?;
        return Ok(Request::Control(crate::control::Link { origin, name, device, sign, enc, enc_version, enc_sig, secret }));
    }
    if action == "add" {
        if raw.len() > MAX_ADD_LINK {
            return Err(Invalid::Length);
        }
        if query.split('&').any(|item| item.starts_with("v=") && item != "v=1") {
            return Err(Invalid::Version);
        }
        let [version, origin, room, device, at, mac] = fields(query, ["v", "origin", "room", "device", "at", "mac"])?;
        if version != "1" {
            return Err(Invalid::Version);
        }
        validate_origin(&origin)?;
        if !room_id(&room) {
            return Err(Invalid::Room);
        }
        if !lower_hex(&device, 64) {
            return Err(Invalid::Device);
        }
        // Milliseconds since the epoch, one spelling only (pairing.ts ADD_AT): the MAC covers the text as it is.
        if at.is_empty() || at.len() > 16 || at.starts_with('0') || !at.bytes().all(|b| b.is_ascii_digit()) {
            return Err(Invalid::Query);
        }
        if !lower_hex(&mac, 64) {
            return Err(Invalid::Secret);
        }
        return Ok(Request::Add(crate::add::Link { origin, room, device, at, mac }));
    }
    // The link's secret and pin are optional, each at most once (`fields` refuses a repeated key).
    let has = |key: &str| query.split('&').any(|item| item.split_once('=').is_some_and(|(k, _)| k == key));
    let (origin, room, key, pin) = match (has("k"), has("h")) {
        (false, false) => { let [o, r] = fields(query, ["origin", "room"])?; (o, r, None, None) }
        (true, false) => { let [o, r, k] = fields(query, ["origin", "room", "k"])?; (o, r, Some(k), None) }
        (false, true) => { let [o, r, h] = fields(query, ["origin", "room", "h"])?; (o, r, None, Some(h)) }
        (true, true) => { let [o, r, k, h] = fields(query, ["origin", "room", "k", "h"])?; (o, r, Some(k), Some(h)) }
    };
    validate_origin(&origin)?;
    if !room_id(&room) {
        return Err(Invalid::Room);
    }
    if key.as_deref().is_some_and(|k| !link_key(k)) {
        return Err(Invalid::Secret);
    }
    if pin.as_deref().is_some_and(|h| !host_pin(h)) {
        return Err(Invalid::Key);
    }
    Ok(Request::Join { origin, room, proof: LinkProof { key, pin } })
}

/// Each of `keys` exactly once, nothing else. Keys must be literal, preventing encoded aliases and duplicate bypasses.
/// Only a pairing's name may be other than ASCII (it is a person's name, and is cleaned for display); every other value
/// is plain ASCII without control characters. A value that isn't UTF-8 once decoded is refused, never repaired.
fn fields<const N: usize>(query: &str, keys: [&str; N]) -> Result<[String; N], Invalid> {
    let mut values: [Option<String>; N] = std::array::from_fn(|_| None);
    for item in query.split('&') {
        let (key, _) = item.split_once('=').ok_or(Invalid::Query)?;
        let at = keys.iter().position(|known| *known == key).ok_or(Invalid::Query)?;
        let mut pairs = url::form_urlencoded::parse(item.as_bytes());
        let (_, value) = pairs.next().ok_or(Invalid::Query)?;
        let text = key == "name";
        if value.is_empty()
            || value.contains(char::REPLACEMENT_CHARACTER)
            || (!text && (!value.is_ascii() || value.bytes().any(|b| b.is_ascii_control())))
        {
            return Err(Invalid::Query);
        }
        if values[at].replace(value.into_owned()).is_some() {
            return Err(Invalid::Query);
        }
    }
    let mut out: [String; N] = std::array::from_fn(|_| String::new());
    for (slot, value) in out.iter_mut().zip(values) {
        *slot = value.ok_or(Invalid::Query)?;
    }
    Ok(out)
}

/// `len` characters of lowercase hex: a device id, a MAC.
fn lower_hex(text: &str, len: usize) -> bool {
    text.len() == len && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A room id as the room service makes them: a lowercase UUID.
pub(crate) fn room_id(room: &str) -> bool {
    room.len() == 36
        && room.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
            }
        })
}

/// 32 bytes as base64url without padding: exactly 43 characters, the last one's unused bits zero (one spelling only).
pub(crate) fn decode_secret(text: &str) -> Option<[u8; 32]> {
    if text.len() != 43 {
        return None;
    }
    let mut out = [0u8; 32];
    let (mut bits, mut count, mut at) = (0u32, 0u32, 0usize);
    for c in text.bytes() {
        let value = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        } as u32;
        bits = (bits << 6) | value;
        count += 6;
        if count >= 8 {
            count -= 8;
            if at == 32 {
                return None;
            }
            out[at] = (bits >> count) as u8;
            at += 1;
            bits &= (1 << count) - 1;
        }
    }
    (at == 32 && bits == 0).then_some(out)
}

fn validate_origin(origin: &str) -> Result<(), Invalid> {
    if origin.len() > MAX_ORIGIN {
        return Err(Invalid::Length);
    }
    let url = Url::parse(origin).map_err(|_| Invalid::Origin)?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || url.origin().ascii_serialization() != origin
    {
        return Err(Invalid::Origin);
    }
    Ok(())
}

/// A loopback origin: a room service on this computer, which only development uses.
fn loopback(origin: &str) -> bool {
    Url::parse(origin).is_ok_and(|url| matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
}

/// Whether a `pair` or `control` link may open its window: its origin (canonical, as `parse` checked) is a room service
/// this app's person already uses, compared exactly. `services` is what `person status` lists (server/person.ts
/// knownServices: the public service's addresses, the paired one, the one new rooms are made on); the public addresses
/// (join::PUBLIC_ROOM_SERVICES) count even when the bridge can't be asked. A loopback origin counts only in a development
/// build (`dev`), whatever the list says. Anything else is refused before a window opens: a page can name any origin in a
/// link, so a window that showed it would only be a well-made claim.
pub fn known_service(origin: &str, services: &[String], dev: bool) -> bool {
    if loopback(origin) {
        return dev;
    }
    crate::join::PUBLIC_ROOM_SERVICES.contains(&origin) || services.iter().any(|known| known == origin)
}

/// `person status`'s services, for known_service; none when the bridge can't say (then only the public addresses count).
pub fn services(app: &tauri::AppHandle) -> Vec<String> {
    crate::cli(app, &["person", "status"])
        .ok()
        .and_then(|status| status["services"].as_array().map(|list| list.iter().filter_map(|v| v.as_str().map(String::from)).collect()))
        .unwrap_or_default()
}

/// What a refused `pair` or `control` link says: plain, and nothing the link carried.
pub const UNKNOWN_SERVICE: &str = "This link names a room service this app doesn't use. No action was taken.";

/// The least time between two windows a `pair` or `control` link opens: a page firing links can't keep raising them.
pub const WINDOW_EVERY: std::time::Duration = std::time::Duration::from_secs(10);

/// How long a link-raised window's confirming button waits after it shows (and the window's JS again after it regains
/// the focus), so a click or key meant for another window can't press it. As the Approvals window's SETTLE_MS.
pub const ARMING: std::time::Duration = std::time::Duration::from_millis(1500);

const QUEUED_LINKS: usize = 8;

enum Incoming {
    Valid(Request),
    Invalid,
}

impl Incoming {
    /// A full queue must not retain a pairing secret. Raw links never enter the queue.
    fn discard(mut self) {
        if let Self::Valid(Request::Pair { secret, sync, .. }) = &mut self {
            crate::pair::wipe(secret);
            if let Some(sync) = sync {
                crate::pair::wipe(sync);
            }
        }
    }
}

/// Tauri emits deep links while holding its plugin-store lock. Building a window inside that callback takes the same
/// lock again and deadlocks the macOS event loop. The callback only parses and queues; one worker opens the windows
/// after it returns. A bounded queue also keeps a link flood from creating threads or retaining unlimited secrets.
#[derive(Clone)]
pub struct Dispatcher {
    sender: std::sync::mpsc::SyncSender<Incoming>,
}

impl Dispatcher {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self::worker(move |incoming| match incoming {
            Incoming::Valid(Request::Pair { origin, name, device, rooms, secret, sync }) => crate::pair::open(&app, origin, name, device, rooms, secret, sync),
            Incoming::Valid(Request::Join { origin, room, proof }) => crate::join::open(&app, origin, room, proof),
            Incoming::Valid(Request::Control(link)) => crate::control::open(&app, link),
            Incoming::Valid(Request::Add(link)) => crate::add::run(&app, link),
            Incoming::Valid(Request::Open(target)) => crate::notify::opened(&app, target),
            Incoming::Valid(Request::Account { state, code, error }) => crate::home::complete_account(&app, state, code, error),
            Incoming::Invalid => {
                notice_limited(&app, "Unsupported or invalid Meshrooms link. No action was taken.");
            }
        })
    }

    fn worker(mut handle: impl FnMut(Incoming) + Send + 'static) -> Self {
        let (sender, receiver) = std::sync::mpsc::sync_channel(QUEUED_LINKS);
        std::thread::spawn(move || {
            while let Ok(incoming) = receiver.recv() {
                handle(incoming);
            }
        });
        Self { sender }
    }

    /// Never waits for the worker, including while the event callback holds Tauri's lock. Excess links are ignored.
    pub fn offer(&self, raw: &str) -> bool {
        let incoming = parse(raw).map(Incoming::Valid).unwrap_or(Incoming::Invalid);
        match self.sender.try_send(incoming) {
            Ok(()) => true,
            Err(std::sync::mpsc::TrySendError::Full(incoming) | std::sync::mpsc::TrySendError::Disconnected(incoming)) => {
                incoming.discard();
                false
            }
        }
    }
}

/// How often a refused link may show a notice: a page firing links in a loop must not keep taking the focus.
pub const NOTICE_EVERY: std::time::Duration = std::time::Duration::from_secs(10);

/// Whether a notice is due at `now`, given when the last one showed (updated when it is).
fn notice_due(last: &mut Option<std::time::Instant>, now: std::time::Instant) -> bool {
    if last.is_some_and(|at| now.duration_since(at) < NOTICE_EVERY) {
        return false;
    }
    *last = Some(now);
    true
}

/// `notice`, at most once per `NOTICE_EVERY` across refused links. Returns whether it showed.
pub fn notice_limited(app: &tauri::AppHandle, detail: &str) -> bool {
    static LAST: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
    let due = notice_due(&mut LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner()), std::time::Instant::now());
    if due {
        notice(app, detail);
    }
    due
}

/// The notice window's label: inert page whose only capability is closing itself (capabilities/notice.json).
pub const NOTICE_WINDOW: &str = "link-approval";

/// Close button of the notice window. WebView2 and WKWebView may ignore `window.close()` on a window no script opened,
/// so the page asks the app; any other window calling this is refused.
#[tauri::command]
pub fn notice_close(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != NOTICE_WINDOW { return Err("Not available here.".into()); }
    let _ = window.close();
    Ok(())
}
const NOTICE_PAGE: &str = "notice.html";

fn notice_url(origin: &tauri::Url, detail: &str) -> tauri::Url {
    let mut page = origin.join(NOTICE_PAGE).expect("static path");
    page.query_pairs_mut().append_pair("detail", detail);
    page
}

/// A short, inert notice in its own window. The bundled page renders `detail` as text, not markup; never pass a URL.
pub fn notice(app: &tauri::AppHandle, detail: &str) {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    // Separate from the polling tray status (`index.html`), which holds the home capability and ignores `?detail=`.
    let page = notice_url(&super::app_origin(app), detail);
    let window = match app.get_webview_window(NOTICE_WINDOW) {
        Some(window) => window,
        None => match WebviewWindowBuilder::new(
            app,
            NOTICE_WINDOW,
            WebviewUrl::App(NOTICE_PAGE.into()),
        )
        .title("Meshrooms")
        .inner_size(520.0, 280.0)
        .build()
        {
            Ok(window) => window,
            Err(_) => return, // Never expose a URL-bearing error.
        },
    };
    let _ = window.navigate(page);
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    let _ = window.show();
    let _ = window.set_focus();
}

#[cfg(test)]
mod tests {
    use super::*;
    const ROOM: &str = "00000000-0000-4000-8000-000000000001";
    const ROOM2: &str = "00000000-0000-4000-8000-000000000002";
    const ZERO: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const DEVICE: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    #[test]
    fn dispatch_does_not_wait_for_the_event_callbacks_lock() {
        let event_lock = std::sync::Arc::new(std::sync::Mutex::new(()));
        let held = event_lock.lock().unwrap();
        let worker_lock = event_lock.clone();
        let (done, received) = std::sync::mpsc::channel();
        let dispatcher = Dispatcher::worker(move |_| {
            let _guard = worker_lock.lock().unwrap();
            done.send(()).unwrap();
        });
        assert!(dispatcher.offer(&join("https://rooms.example")));
        assert!(received.recv_timeout(std::time::Duration::from_millis(50)).is_err());
        drop(held);
        received.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
    }

    #[test]
    fn a_busy_worker_has_a_bounded_nonblocking_queue() {
        let (started, running) = std::sync::mpsc::channel();
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let dispatcher = Dispatcher::worker(move |_| {
            started.send(()).ok();
            wait.recv().ok();
        });
        let raw = join("https://rooms.example");
        assert!(dispatcher.offer(&raw));
        running.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
        for _ in 0..QUEUED_LINKS {
            assert!(dispatcher.offer(&raw));
        }
        assert!(!dispatcher.offer(&raw));
        // Dropping releases each queued handler without keeping test threads alive.
        drop(release);
    }

    fn join(origin: &str) -> String {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("origin", origin)
            .append_pair("room", ROOM)
            .finish();
        format!("meshrooms://join?{query}")
    }
    /// A pair link as the browser makes it (URLSearchParams: spaces as +, commas escaped).
    fn pair(fields: &[(&str, &str)]) -> String {
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        for (key, value) in fields {
            query.append_pair(key, value);
        }
        format!("meshrooms://pair?{}", query.finish())
    }
    fn good_pair() -> Vec<(&'static str, String)> {
        vec![
            ("v", "2".into()),
            ("origin", "https://rooms.example".into()),
            ("name", "Robin Lee".into()),
            ("device", DEVICE.into()),
            ("rooms", format!("{ROOM},{ROOM2}")),
            ("secret", ZERO.into()),
        ]
    }
    fn with(changes: &[(&'static str, Option<String>)]) -> String {
        let mut fields = good_pair();
        for (key, value) in changes {
            fields.retain(|(k, _)| k != key);
            if let Some(value) = value {
                fields.push((key, value.clone()));
            }
        }
        pair(&fields.iter().map(|(k, v)| (*k, v.as_str())).collect::<Vec<_>>())
    }
    #[test]
    fn refused_links_show_one_notice_per_interval() {
        let (mut last, now) = (None, std::time::Instant::now());
        assert!(notice_due(&mut last, now));
        for step in 1..1000u32 {
            assert!(!notice_due(&mut last, now + NOTICE_EVERY * step / 1000), "a flood within the interval shows nothing more");
        }
        assert!(notice_due(&mut last, now + NOTICE_EVERY));
        assert!(!notice_due(&mut last, now + NOTICE_EVERY));
    }
    #[test]
    fn notice_uses_its_own_inert_page_never_index_html() {
        let origin = tauri::Url::parse("tauri://localhost/").unwrap();
        let url = notice_url(&origin, "Unsupported link & <b>ignored</b>.");
        assert_eq!(url.path(), "/notice.html");
        assert_ne!(url.path(), "/index.html");
        let detail = url.query_pairs().find(|(k, _)| k == "detail").map(|(_, v)| v.into_owned());
        assert_eq!(detail.as_deref(), Some("Unsupported link & <b>ignored</b>."));
        let html = include_str!("../../ui/notice.html");
        let js = include_str!("../../ui/notice.js");
        assert!(html.contains("style.css") && html.contains("notice.js"));
        assert!(!html.contains("style="), "notice.html must stay free of inline styles");
        assert!(!html.contains("<script>"), "notice.html must stay free of inline scripts");
        assert!(js.contains("URLSearchParams") && js.contains("textContent"));
        assert!(!js.contains("innerHTML"));
        // The page's only native call is closing itself.
        assert_eq!(js.matches("invoke(").count(), 1);
        assert!(js.contains("invoke('notice_close')"));
    }
    #[test]
    fn the_notice_window_may_close_itself_and_nothing_else() {
        let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/notice.json")).unwrap();
        assert_eq!(capability["windows"], serde_json::json!([NOTICE_WINDOW]));
        assert_eq!(capability["permissions"], serde_json::json!(["allow-notice-close"]));
        for other in ["main", "pair", "join", "review", "approvals", "control"] {
            let text = match other {
                "main" => include_str!("../capabilities/home.json"),
                "pair" => include_str!("../capabilities/pair.json"),
                "join" => include_str!("../capabilities/join.json"),
                "review" => include_str!("../capabilities/review.json"),
                "control" => include_str!("../capabilities/control.json"),
                _ => include_str!("../capabilities/approvals.json"),
            };
            let capability: serde_json::Value = serde_json::from_str(text).unwrap();
            assert!(!capability["windows"].as_array().unwrap().iter().any(|w| w == NOTICE_WINDOW), "{other}");
        }
    }
    #[test]
    fn an_open_link_names_a_room_or_one_of_the_apps_windows_and_nothing_else() {
        use crate::notify::{open_link, Target};
        // What a notification's Open button carries parses back into the same target.
        for target in [Target::Room(ROOM.into()), Target::Review, Target::Approvals, Target::Home] {
            assert!(matches!(parse(&open_link(&target).unwrap()), Ok(Request::Open(parsed)) if parsed == target), "{target:?}");
        }
        // No link raises the Remote control window, whose switches let browsers prompt this computer's agents.
        assert_eq!(open_link(&Target::Remote), None);
        assert!(parse("meshrooms://open?v=1&window=remote").is_err());
        assert!(parse("meshrooms://open/?v=1&window=remote").is_err());
        // As the Windows shell hands it over, with a slash after the action.
        assert!(matches!(parse(&format!("meshrooms://open/?v=1&room={ROOM}")), Ok(Request::Open(Target::Room(room))) if room == ROOM));
        for bad in [
            format!("meshrooms://open?room={ROOM}"),
            format!("meshrooms://open?v=2&room={ROOM}"),
            "meshrooms://open?v=1&room=../../etc".to_string(),
            "meshrooms://open?v=1&room=00000000-0000-4000-8000-00000000000G".to_string(),
            "meshrooms://open?v=1&window=settings".to_string(),
            "meshrooms://open?v=1&window=review&window=approvals".to_string(),
            format!("meshrooms://open?v=1&room={ROOM}&window=review"),
            format!("meshrooms://open?v=1&room={ROOM}&origin=https://rooms.example"),
            "meshrooms://open?v=1&url=https://example.com".to_string(),
            format!("meshrooms://open?v=1&room={ROOM}{}", "&x=1".repeat(40)),
        ] {
            assert!(parse(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn join_is_typed() {
        let request = parse(&join("https://rooms.example")).expect("valid join");
        match &request {
            Request::Join { origin, room, proof } => {
                assert_eq!(origin, "https://rooms.example");
                assert_eq!(room, ROOM);
                assert_eq!(proof, &LinkProof::default());
            }
            _ => panic!("a join link is a join"),
        }
    }
    #[test]
    fn a_join_link_as_the_hosted_page_builds_it() {
        // src/browser/desktop-join.ts: URLSearchParams of origin and room, the origin's slashes and colon escaped.
        for (origin, encoded) in [
            ("https://meshrooms.wormdb.dev", "https%3A%2F%2Fmeshrooms.wormdb.dev"),
            ("http://127.0.0.1:4317", "http%3A%2F%2F127.0.0.1%3A4317"),
        ] {
            match parse(&format!("meshrooms://join?origin={encoded}&room={ROOM}")) {
                Ok(Request::Join { origin: parsed, room, .. }) => assert_eq!((parsed.as_str(), room.as_str()), (origin, ROOM)),
                _ => panic!("{origin}"),
            }
        }
        // Fields in either order; anything more, or a room in another shape, is refused.
        assert!(parse(&format!("meshrooms://join?room={ROOM}&origin=https%3A%2F%2Frooms.example")).is_ok());
        assert_eq!(parse(&format!("meshrooms://join?origin=https%3A%2F%2Frooms.example&room={ROOM}&name=x")).err(), Some(Invalid::Query));
        assert_eq!(parse("meshrooms://join?origin=https%3A%2F%2Frooms.example&room=0000000A-0000-4000-8000-000000000001").err(), Some(Invalid::Room));
        assert_eq!(parse(&format!("meshrooms://join?origin=https%3A%2F%2Frooms.example%2F&room={ROOM}")).err(), Some(Invalid::Origin));
    }
    #[test]
    fn a_join_link_keeps_the_room_links_secret_and_host_pin_and_refuses_them_in_any_other_shape() {
        let key = "A".repeat(42) + "w";
        let pin = "ab".repeat(16);
        let base = format!("meshrooms://join?origin=https%3A%2F%2Frooms.example&room={ROOM}");
        match parse(&format!("{base}&k={key}&h={pin}")) {
            Ok(Request::Join { proof, .. }) => {
                assert_eq!(proof, LinkProof { key: Some(key.clone()), pin: Some(pin.clone()) });
                assert_eq!(proof.fragment().as_deref(), Some(format!("k={key}&h={pin}").as_str()));
                // Never the secret in a debug print.
                assert!(!format!("{proof:?}").contains(&key));
            }
            _ => panic!("a join link with its proof"),
        }
        // Either alone, in any order.
        assert!(matches!(parse(&format!("meshrooms://join?h={pin}&room={ROOM}&origin=https%3A%2F%2Frooms.example")), Ok(Request::Join { proof: LinkProof { key: None, pin: Some(_) }, .. })));
        assert!(matches!(parse(&format!("{base}&k={key}")), Ok(Request::Join { proof: LinkProof { key: Some(_), pin: None }, .. })));
        assert!(matches!(parse(&format!("{base}&h={}", "c".repeat(64))), Ok(Request::Join { .. })));
        for bad in [
            format!("{base}&k={key}&k={key}"),
            format!("{base}&h={pin}&h={pin}"),
            format!("{base}&k={key}&h={pin}&h={}", "cd".repeat(16)),
            format!("{base}&k="),
            format!("{base}&h="),
            format!("{base}&k={}", &key[1..]),
            format!("{base}&k={key}x"),
            format!("{base}&k={}", "A".repeat(42) + "%2B"),
            format!("{base}&h={}", &pin[..16]),
            format!("{base}&h={}", &pin[..31]),
            format!("{base}&h={}", "AB".repeat(16)),
            format!("{base}&h={}g", &pin[..31]),
            format!("{base}&h={}", "a".repeat(65)),
            format!("{base}&k={key}%26h%3D{pin}"),
        ] {
            assert!(parse(&bad).is_err(), "{bad}");
        }
    }
    #[test]
    fn an_add_link_as_the_hosted_page_builds_it() {
        // src/browser/pairing.ts addLink: URLSearchParams of v, origin, room, device, at and mac.
        let device = "d".repeat(64);
        let mac = "0123456789abcdef".repeat(4);
        let link = |at: &str, mac: &str, device: &str| format!("meshrooms://add?v=1&origin=https%3A%2F%2Frooms.example&room={ROOM}&device={device}&at={at}&mac={mac}");
        match parse(&link("1764460800000", &mac, &device)) {
            Ok(Request::Add(parsed)) => assert_eq!(parsed, crate::add::Link {
                origin: "https://rooms.example".into(), room: ROOM.into(), device: device.clone(), at: "1764460800000".into(), mac: mac.clone(),
            }),
            _ => panic!("an add link is an add"),
        }
        // The Windows shell's slash after the host is the same link.
        assert!(matches!(parse(&link("1764460800000", &mac, &device).replacen("add?", "add/?", 1)), Ok(Request::Add(_))));
        for at in ["", "0", "01764460800000", "17644608000000000", "1764460800000.5", "-1", "1e12"] {
            assert!(parse(&link(at, &mac, &device)).is_err(), "{at}");
        }
        for bad in [mac.to_uppercase(), mac[..63].to_string(), format!("{mac}0"), "g".repeat(64)] {
            assert_eq!(parse(&link("1764460800000", &bad, &device)).err(), Some(Invalid::Secret), "{bad}");
        }
        assert_eq!(parse(&link("1764460800000", &mac, &device.to_uppercase())).err(), Some(Invalid::Device));
        assert_eq!(parse(&link("1764460800000", &mac, &device[1..])).err(), Some(Invalid::Device));
        // Another version, a missing or extra field, or a room in another shape is refused.
        assert_eq!(parse(&link("1764460800000", &mac, &device).replace("v=1", "v=2")).err(), Some(Invalid::Version));
        assert_eq!(parse(&link("1764460800000", &mac, &device).replace("v=1&", "")).err(), Some(Invalid::Query));
        assert_eq!(parse(&format!("{}&name=x", link("1764460800000", &mac, &device))).err(), Some(Invalid::Query));
        assert_eq!(parse(&link("1764460800000", &mac, &device).replace(ROOM, "0000000A-0000-4000-8000-000000000001")).err(), Some(Invalid::Room));
        assert_eq!(parse(&format!("{}&pad={}", link("1764460800000", &mac, &device), "x".repeat(1024))).err(), Some(Invalid::Length));
    }
    #[test]
    fn canonical_origins_and_loopback_only_plain_http() {
        for good in [
            "https://rooms.example",
            "https://rooms.example:8443",
            "http://localhost:4310",
            "http://127.0.0.1:4310",
            "http://[::1]:4310",
        ] {
            assert!(parse(&join(good)).is_ok());
            assert!(parse(&with(&[("origin", Some(good.into()))])).is_ok(), "{good}");
        }
        for bad in [
            "http://rooms.example",
            "file:///tmp",
            "https://user:pass@rooms.example",
            "https://rooms.example/path",
            "https://rooms.example?nonce=fixture",
            "https://rooms.example#fixture",
            "https://rooms.example/",
            "https://rooms.example:443",
            "https://ROOMS.example",
            "http://127.1:4310",
            "http://localhost.evil:4310",
            "https://rooms.example/../",
            "https://rooms.example%2f.evil",
        ] {
            assert!(parse(&join(bad)).is_err());
            assert!(parse(&with(&[("origin", Some(bad.into()))])).is_err(), "{bad}");
        }
    }
    #[test]
    fn unsupported_authorities_paths_and_fragments() {
        for bad in [
            "https://join?x=y",
            "meshrooms:join?x=y",
            "meshrooms:///join?x=y",
            "meshrooms://JOIN?x=y",
            "meshrooms://user@join?x=y",
            "meshrooms://join:1?x=y",
            "meshrooms://join//?x=y",
            "meshrooms://join/x?x=y",
            "meshrooms://other/?x=y",
            "meshrooms://other?x=y",
            "meshrooms://join?x=y#fragment",
            "meshrooms://join?x=\n",
            "meshrooms://join?x=\\",
            "meshrooms://join?x=é",
            "meshrooms://pair//?v=2",
            "meshrooms://PAIR?v=2",
            "meshrooms://PAIR/?v=2",
        ] {
            assert!(parse(bad).is_err(), "{bad}");
        }
        for bad in [join("https://rooms.example").replace("://join?", "://join//?"), with(&[]).replace("://pair?", "://pair//?")] {
            assert!(parse(&bad).is_err(), "{bad}");
        }
    }
    /// Windows' shell passes `meshrooms://pair?…` on as `meshrooms://pair/?…` (seen with a logging handler for a
    /// throwaway scheme): both spellings are the same link, for pairing and for joining.
    #[test]
    fn the_slash_windows_adds_after_the_action_is_the_same_link() {
        let joined = join("https://rooms.example");
        let slashed = joined.replace("://join?", "://join/?");
        assert!(matches!(parse(&slashed), Ok(Request::Join { ref room, .. }) if room == ROOM), "{slashed}");
        assert!(matches!((parse(&joined), parse(&slashed)), (Ok(Request::Join { origin: a, .. }), Ok(Request::Join { origin: b, .. })) if a == b));
        let paired = with(&[]).replace("://pair?", "://pair/?");
        match parse(&paired) {
            Ok(Request::Pair { origin, name, device, rooms, secret, .. }) => {
                assert_eq!((origin.as_str(), name.as_str(), device.as_str()), ("https://rooms.example", "Robin Lee", DEVICE));
                assert_eq!(rooms, vec![ROOM.to_string(), ROOM2.to_string()]);
                assert_eq!(secret, [0u8; 32]);
            }
            other => panic!("{paired}: {}", other.is_ok()),
        }
    }
    #[test]
    fn duplicate_unknown_empty_and_bad_encoding_fields() {
        let valid = join("https://rooms.example");
        for suffix in [
            "&origin=https://evil.example",
            "&room=other",
            "&nonce=fixture",
            "&%72oom=other",
            "&",
            "&origin",
            "&room=%",
            "&room=%GG",
            "&room=%FF",
            "&room=%00",
        ] {
            assert!(parse(&format!("{valid}{suffix}")).is_err());
        }
        for bad in [
            "meshrooms://join?origin=",
            "meshrooms://join?room=",
            "meshrooms://join?origin=https%3A%2F%2Frooms.example",
            "meshrooms://join?room=not-a-room&origin=https%3A%2F%2Frooms.example",
        ] {
            assert!(parse(bad).is_err());
        }
        let valid = with(&[]);
        for suffix in ["&v=2", "&device=x", "&secret=AAAA", "&nonce=x", "&%76=1", "&", "&name", "&name=%FF", "&rooms=%"] {
            assert!(parse(&format!("{valid}{suffix}")).is_err(), "{suffix}");
        }
    }
    #[test]
    fn lengths_and_room_shape() {
        assert_eq!(parse(&"x".repeat(MAX_LINK + 1)).err(), Some(Invalid::Length));
        assert!(parse(&join(&format!("https://{}.example", "a".repeat(MAX_ORIGIN)))).is_err());
        let valid = join("https://rooms.example");
        for room in [
            "",
            "../fixture",
            "000000000000400080000000000000000001",
            "00000000-0000-4000-8000-00000000000G",
            "00000000-0000-4000-8000-00000000000A",
        ] {
            assert!(parse(&valid.replace(ROOM, room)).is_err());
        }
    }
    #[test]
    fn a_pair_link_is_typed_with_its_rooms_deduplicated_and_its_secret_decoded() {
        let link = with(&[("rooms", Some(format!("{ROOM},{ROOM2},{ROOM}")))]);
        match parse(&link).expect("valid pair") {
            Request::Pair { origin, name, device, rooms, secret, sync } => {
                assert_eq!(sync, None, "a v=2 link has no sync key");
                assert_eq!(device, DEVICE);
                assert_eq!(origin, "https://rooms.example");
                assert_eq!(name, "Robin Lee");
                assert_eq!(rooms, vec![ROOM.to_string(), ROOM2.to_string()]);
                assert_eq!(secret, [0u8; 32]);
            }
            _ => panic!("a pair link is a pair"),
        }
        // The browser's encoding of 0..31 (src/browser/pairing.test.ts).
        match parse(&with(&[("secret", Some("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8".into()))])).expect("valid") {
            Request::Pair { secret, .. } => assert_eq!(secret.to_vec(), (0u8..32).collect::<Vec<_>>()),
            _ => panic!("a pair link is a pair"),
        }
    }
    #[test]
    fn a_pair_link_refuses_other_versions_secrets_and_room_lists() {
        let refused = |changes: &[(&'static str, Option<String>)]| parse(&with(changes)).err();
        assert_eq!(refused(&[("v", Some("1".into()))]), Some(Invalid::Version));
        assert_eq!(refused(&[("v", Some("4".into()))]), Some(Invalid::Version));
        // v=3 is v=2 with the sync key, and only with it; v=2 takes no sync key.
        assert_eq!(refused(&[("v", Some("3".into()))]), Some(Invalid::Query));
        assert_eq!(refused(&[("sync", Some(ZERO.into()))]), Some(Invalid::Query));
        for sync in [&ZERO[1..], "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB"] {
            assert_eq!(refused(&[("v", Some("3".into())), ("sync", Some(sync.into()))]), Some(Invalid::Secret), "{sync}");
        }
        let sync = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
        match parse(&with(&[("v", Some("3".into())), ("sync", Some(sync.into()))])) {
            Ok(Request::Pair { secret, sync: Some(key), .. }) => {
                assert_eq!(secret, [0u8; 32]);
                assert_eq!(key.to_vec(), (0u8..32).collect::<Vec<_>>());
            }
            _ => panic!("a v=3 pair link carries its sync key"),
        }
        assert_eq!(parse(&pair(&[("v", "1"), ("origin", "https://rooms.example"), ("name", "Robin"), ("rooms", ROOM), ("secret", ZERO)])).err(), Some(Invalid::Version), "a v=1 link is refused");
        for device in ["", "b", &"B".repeat(64), &"b".repeat(63), &"g".repeat(64)] {
            assert!(refused(&[("device", Some(device.to_string()))]).is_some(), "{device}");
        }
        for missing in ["v", "origin", "name", "device", "rooms", "secret"] {
            assert_eq!(refused(&[(missing, None)]), Some(Invalid::Query), "{missing}");
        }
        for secret in [&ZERO[1..], &format!("{ZERO}A")[..], "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA+", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="] {
            assert!(refused(&[("secret", Some(secret.into()))]).is_some(), "{secret}");
        }
        assert_eq!(refused(&[("rooms", Some(format!("{ROOM},not-a-room")))]), Some(Invalid::Room));
        assert_eq!(refused(&[("rooms", Some(format!("{ROOM},")))]), Some(Invalid::Room));
        let many: Vec<String> = (0..=MAX_PAIR_ROOMS).map(|i| format!("00000000-0000-4000-8000-{i:012x}")).collect();
        assert_eq!(refused(&[("rooms", Some(many.join(",")))]), Some(Invalid::Room));
        let most: Vec<String> = (0..MAX_PAIR_ROOMS).map(|i| format!("00000000-0000-4000-8000-{i:012x}")).collect();
        assert!(parse(&with(&[("rooms", Some(most.join(",")))])).is_ok(), "64 rooms fit in a pairing link");
        assert_eq!(refused(&[("name", Some(format!("{}x", "y".repeat(5000))))]), Some(Invalid::Length));
    }
    #[test]
    fn a_pair_name_loses_controls_and_bidi_overrides_and_is_capped() {
        let rlo = char::from_u32(0x202E).unwrap();
        let bell = char::from_u32(7).unwrap();
        let name = |raw: String| match parse(&with(&[("name", Some(raw))])) {
            Ok(Request::Pair { name, .. }) => Ok(name),
            Ok(_) => panic!("a pair link is a pair"),
            Err(error) => Err(error),
        };
        assert_eq!(name(format!("Ro{rlo}bin{bell}\n Lee")).unwrap(), "Robin Lee");
        assert_eq!(name("Zoë Ångström".into()).unwrap(), "Zoë Ångström");
        assert_eq!(name("é".repeat(100)).unwrap().chars().count(), MAX_NAME);
        assert_eq!(name(format!("{rlo}{bell}")).err(), Some(Invalid::Name));
    }
    /// A browser's key (0x04, then 0..63) and its device id, as control-client.ts exports them.
    const SIGN: &str = "BAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4fICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=";
    fn control_link(changes: &[(&str, Option<String>)]) -> String {
        let device = crate::control::hex(&sha2::Sha256::digest(crate::control::base64_bytes(SIGN).unwrap()));
        let mut fields: Vec<(&str, String)> = vec![
            ("v", "2".into()), ("origin", "https://rooms.example".into()), ("name", "Laptop browser".into()), ("device", device),
            ("sign", SIGN.into()), ("enc", SIGN.into()), ("encVersion", "1".into()), ("encSig", format!("{}==", "A".repeat(86))), ("secret", ZERO.into()),
        ];
        for (key, value) in changes {
            match value { Some(v) => fields.iter_mut().find(|(k, _)| k == key).unwrap().1 = v.clone(), None => fields.retain(|(k, _)| k != key) }
        }
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        for (key, value) in &fields { query.append_pair(key, value); }
        format!("meshrooms://control?{}", query.finish())
    }
    #[test]
    fn a_control_link_carries_a_browser_whose_device_is_its_key() {
        match parse(&control_link(&[])) {
            Ok(Request::Control(link)) => {
                assert_eq!(link.origin, "https://rooms.example");
                assert_eq!(link.name, "Laptop browser");
                assert_eq!(link.sign, SIGN);
                assert_eq!(link.enc_version, 1);
                assert_eq!(link.secret, [0; 32]);
            }
            _ => panic!("a control link is a control link"),
        }
        // As the Windows shell hands it over.
        assert!(matches!(parse(&control_link(&[]).replacen("control?", "control/?", 1)), Ok(Request::Control(_))));
        let refused = |changes: &[(&str, Option<String>)]| parse(&control_link(changes)).err();
        assert_eq!(refused(&[("device", Some("b".repeat(64)))]), Some(Invalid::Device));
        assert_eq!(refused(&[("sign", Some("A".repeat(88)))]), Some(Invalid::Key));
        assert_eq!(refused(&[("enc", Some("not a key".into()))]), Some(Invalid::Key));
        assert_eq!(refused(&[("encSig", Some("AAAA".into()))]), Some(Invalid::Key));
        assert_eq!(refused(&[("encVersion", Some("0".into()))]), Some(Invalid::Key));
        assert_eq!(refused(&[("encVersion", Some("01".into()))]), Some(Invalid::Key));
        // v=1's words came from the link alone: refused, as any other version.
        assert_eq!(refused(&[("v", Some("1".into()))]), Some(Invalid::Version));
        assert_eq!(refused(&[("v", Some("3".into()))]), Some(Invalid::Version));
        assert_eq!(refused(&[("origin", Some("http://rooms.example".into()))]), Some(Invalid::Origin));
        assert_eq!(refused(&[("secret", Some("short".into()))]), Some(Invalid::Secret));
        assert_eq!(refused(&[("name", Some("x".repeat(300)))]), Some(Invalid::Name));
        for control in ["Laptop\u{0}", "Lap\ntop", "Lap\u{7}top", "\u{85}Laptop"] {
            assert_eq!(refused(&[("name", Some(control.into()))]), Some(Invalid::Name), "{control:?}");
        }
        for missing in ["v", "origin", "name", "device", "sign", "enc", "encVersion", "encSig", "secret"] {
            assert_eq!(refused(&[(missing, None)]), Some(Invalid::Query), "{missing}");
        }
        // The name stays as the link carries it (the words bind it); the window shows it cleaned.
        match parse(&control_link(&[("name", Some("  Zoë  Laptop ".into()))])) {
            Ok(Request::Control(link)) => assert_eq!(link.name, "  Zoë  Laptop "),
            _ => panic!("a control link is a control link"),
        }
    }

    /// What `person status` lists for an app paired at a self-hosted service.
    fn paired_at(origin: &str) -> Vec<String> {
        vec!["https://meshrooms.ai".into(), "https://meshrooms.wormdb.dev".into(), origin.into()]
    }
    /// A pair or control link at `origin`, parsed, then checked as pair.rs and control.rs check it before a window opens.
    fn opens(origin: &str, services: &[String], dev: bool) -> bool {
        let control = parse(&control_link(&[("origin", Some(origin.into()))]));
        let pair = parse(&with(&[("origin", Some(origin.into()))]));
        assert_eq!(control.is_ok(), pair.is_ok(), "{origin}");
        match control {
            Ok(Request::Control(link)) => {
                let opened = known_service(&link.origin, services, dev);
                if let Ok(Request::Pair { origin: paired, .. }) = pair {
                    assert_eq!(known_service(&paired, services, dev), opened, "{origin}");
                }
                opened
            }
            _ => false,
        }
    }
    #[test]
    fn pair_and_control_links_open_a_window_only_for_a_service_this_app_already_uses() {
        let none: Vec<String> = Vec::new();
        let paired = paired_at("https://rooms.example");
        // The public service, by either address, even when the bridge can't say what else.
        for official in crate::join::PUBLIC_ROOM_SERVICES {
            assert!(opens(official, &none, false), "{official}");
        }
        // The paired (or configured) service, as `person status` lists it.
        assert!(opens("https://rooms.example", &paired, false));
        // Any other https origin a page names is refused, paired or not.
        for (origin, services) in [("https://rooms.example", &none), ("https://evil.example", &paired), ("https://meshrooms-app.ai", &paired)] {
            assert!(!opens(origin, services, false), "{origin}");
        }
        // Tricks on a known name: refused when parsed (not canonical) or not the same origin, never matched loosely.
        for trick in [
            "http://meshrooms.ai",                 // Plain http.
            "https://meshrooms.ai@evil.example",   // Userinfo: the host is evil.example.
            "https://meshrooms.ai:pw@evil.example",
            "https://evil.example#@meshrooms.ai",
            "https://meshrooms.ai.evil.example",   // A subdomain of another site.
            "https://evil.example/meshrooms.ai",
            "https://meshrooms.ai.",               // A trailing dot is another origin.
            "https://meshrooms.ai:443",            // Not canonical.
            "https://meshrooms.ai:8443",           // Another port is another origin.
            "https://MESHROOMS.AI",                // Upper case: not canonical.
            "https://Meshrooms.ai",
            "https://xn--meshrooms-9ja.ai",        // Punycode look-alikes are other names.
            "https://xn--mshrooms-z2a.ai",
            "https://meshrooms.ai/",
            "https://meshrooms.ai%2f@evil.example",
        ] {
            assert!(!opens(trick, &paired, false), "{trick}");
            assert!(!opens(trick, &paired, true), "{trick} (development)");
        }
        // A look-alike with non-ASCII letters never even parses: links are ASCII only.
        assert!(parse("meshrooms://control?v=2&origin=https://meshrооms.ai").is_err());
        // Loopback: development builds only, whatever `person status` lists.
        for local in ["http://127.0.0.1:4310", "http://localhost:4310", "http://[::1]:4310"] {
            assert!(!opens(local, &paired_at(local), false), "{local}");
            assert!(opens(local, &none, true), "{local}");
        }
        // Exact strings: a listed service never matches a longer or shorter one.
        assert!(!known_service("https://rooms.example.org", &paired, false));
        assert!(!known_service("https://ooms.example", &paired, false));
    }
}
