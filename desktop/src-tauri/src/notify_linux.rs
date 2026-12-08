//! Linux notifications, over D-Bus (org.freedesktop.Notifications) through notify-rust. Only std and that crate are
//! used here, so this file is checked on its own for a Linux target wherever the whole app can't be built.
//!
//! A notification carries the `default` action where the server offers actions, so a click on it reaches the app;
//! servers without them show it all the same. One with the same tag replaces the one before it (the server's
//! `replaces_id`), and `hide` closes it.

use notify_rust::{ActionResponse, Hint, Notification, NotificationHandle, Timeout, Urgency};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// One notification to show.
pub struct Shown {
    /// The app's desktop entry, without `.desktop`: the server groups by it and applies the person's per-app settings.
    pub desktop_entry: String,
    pub tag: String,
    pub title: String,
    pub body: String,
    /// Stays until dismissed.
    pub urgent: bool,
    pub silent: bool,
    /// The label of the default action, for servers that show one.
    pub open: String,
}

/// What is on screen under each tag: the server's id, the handle that can close it, and which showing it is, so a
/// click heard for an id that was since reused by a newer showing is acted on once.
struct Live {
    id: u32,
    generation: u64,
    handle: NotificationHandle,
}

static LIVE: Mutex<Option<HashMap<String, Live>>> = Mutex::new(None);
static GENERATION: Mutex<u64> = Mutex::new(0);

fn live() -> std::sync::MutexGuard<'static, Option<HashMap<String, Live>>> {
    LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Whether the notification server offers actions, so a click can reach the app. Asked once.
pub fn actions() -> bool {
    static OFFERED: Mutex<Option<bool>> = Mutex::new(None);
    let mut offered = OFFERED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *offered.get_or_insert_with(|| notify_rust::get_capabilities().is_ok_and(|list| list.iter().any(|capability| capability == "actions")))
}

/// Shows `note`, replacing what its tag showed before, and calls `clicked` if the person clicks it. Returns at once:
/// the wait for the click is on a thread of its own, which ends when the notification is closed.
pub fn show(note: Shown, clicked: impl FnOnce() + Send + 'static) {
    std::thread::spawn(move || {
        let clickable = actions();
        let mut notification = Notification::new();
        notification
            .appname("Meshrooms")
            .summary(&note.title)
            .body(&note.body)
            .icon(&note.desktop_entry)
            .hint(Hint::DesktopEntry(note.desktop_entry.clone()))
            .hint(Hint::Category("im.received".to_string()))
            .hint(Hint::Urgency(if note.urgent { Urgency::Critical } else { Urgency::Normal }))
            .timeout(if note.urgent { Timeout::Never } else { Timeout::Default });
        if note.silent {
            notification.hint(Hint::SuppressSound(true));
        }
        if clickable {
            notification.action("default", &note.open);
        }
        let replaced = live().as_ref().and_then(|shown| shown.get(&note.tag)).map(|shown| shown.id);
        if let Some(id) = replaced {
            notification.id(id);
        }
        let Ok(handle) = notification.show() else { return };
        let id = handle.id();
        let generation = {
            let mut next = GENERATION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            *next += 1;
            *next
        };
        live().get_or_insert_with(HashMap::new).insert(note.tag.clone(), Live { id, generation, handle });
        if !clickable {
            return;
        }
        // Blocks until the person acts on the notification or it is closed.
        let (tag, default_action) = (note.tag, Arc::new(AtomicBool::new(false)));
        let heard = default_action.clone();
        let _ = notify_rust::handle_action(id, move |response| {
            if matches!(response, ActionResponse::Custom("default")) {
                heard.store(true, Ordering::Relaxed);
            }
        });
        // A showing that was replaced since has a waiter of its own for the same id: only the current one acts.
        let current = live().as_ref().and_then(|shown| shown.get(&tag)).is_some_and(|shown| shown.generation == generation);
        if current && default_action.load(Ordering::Relaxed) {
            clicked();
        }
    });
}

/// Closes the notification shown under `tag`.
pub fn hide(tag: &str) {
    let shown = live().as_mut().and_then(|shown| shown.remove(tag));
    if let Some(shown) = shown {
        shown.handle.close();
    }
}
