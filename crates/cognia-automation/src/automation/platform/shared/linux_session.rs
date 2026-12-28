//! Which display server a Linux session runs on, and what that leaves readable.
//!
//! Both reads this back-end has — monitors and the window under the pointer —
//! are answered by an X server. Under Wayland that is XWayland, which knows only
//! the applications that use it.
use crate::automation::types::LinuxSession;

pub fn detect(session_type: &str, wayland_display: &str, x_display: &str) -> LinuxSession {
    let wayland = session_type.eq_ignore_ascii_case("wayland") || !wayland_display.is_empty();
    match (wayland, !x_display.is_empty()) {
        (true, true) => LinuxSession::Xwayland,
        (true, false) => LinuxSession::Wayland,
        (false, true) => LinuxSession::X11,
        (false, false) => LinuxSession::Headless,
    }
}

pub fn has_x11(session: LinuxSession) -> bool {
    matches!(session, LinuxSession::X11 | LinuxSession::Xwayland)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_is_named_by_the_display_servers_it_has() {
        for (kind, wayland, x, expected) in [
            ("x11", "", ":0", LinuxSession::X11),
            ("", "", ":0", LinuxSession::X11),
            ("wayland", "wayland-0", ":0", LinuxSession::Xwayland),
            // A terminal started by a service manager loses the session type.
            ("tty", "wayland-1", ":1", LinuxSession::Xwayland),
            ("wayland", "wayland-0", "", LinuxSession::Wayland),
            ("Wayland", "", "", LinuxSession::Wayland),
            ("tty", "", "", LinuxSession::Headless),
        ] {
            assert_eq!(
                detect(kind, wayland, x),
                expected,
                "{kind:?} {wayland:?} {x:?}"
            );
        }
    }

    #[test]
    fn pure_wayland_and_headless_sessions_answer_no_x11_question() {
        assert!(has_x11(LinuxSession::X11));
        assert!(has_x11(LinuxSession::Xwayland));
        assert!(!has_x11(LinuxSession::Wayland));
        assert!(!has_x11(LinuxSession::Headless));
    }
}
