//! macOS notifications with a click that reaches the app, through mac-notification-sys (the library the notification
//! plugin shows them with, used here directly because the plugin gives no click). Only std and that crate are used.
//!
//! The library hears a click only by waiting for it, so each notification waits on a thread of its own, which ends
//! when the person clicks it, dismisses it, or it leaves the Notification Center. It offers no way to replace one
//! notification with another or to take one down, so neither is done here.

use mac_notification_sys::{Notification, NotificationResponse};

/// Shows a notification as the app `bundle` and calls `clicked` if the person clicks it. Returns at once.
pub fn show(bundle: &str, title: String, body: String, silent: bool, clicked: impl FnOnce() + Send + 'static) {
    // Set once for the process; saying it again is refused, which is fine.
    let _ = mac_notification_sys::set_application(bundle);
    std::thread::spawn(move || {
        let mut notification = Notification::new();
        notification.title(&title).message(&body).wait_for_click(true);
        if !silent {
            notification.default_sound();
        }
        if let Ok(NotificationResponse::Click) = notification.send() {
            clicked();
        }
    });
}
