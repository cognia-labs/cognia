//! Direct insertion at a collapsed caret. There is no fallback to simulated
//! keys or selection replacement, and no read of the text being edited.
use super::{
    checked_window_facts, has_focus, insert_at_caret, raw, wait_for_focus, AxElement,
    PREFLIGHT_TIMEOUT_SECONDS,
};
use crate::automation::{background::WindowFacts, PermissionGate};

pub(crate) struct Caret {
    facts: WindowFacts,
    window: AxElement,
    field: AxElement,
    offset: usize,
}

fn enabled(gate: &PermissionGate) -> bool {
    !gate.kill_switch_engaged() && gate.settings().enabled && raw::is_trusted()
}

fn safe_field(role: Option<&str>, subrole: Option<&str>) -> bool {
    matches!(role, Some("AXTextField" | "AXTextArea")) && subrole != Some("AXSecureTextField")
}

fn handoff_allowed(pid: u32, foreground: Option<u32>, live: bool) -> bool {
    live && (foreground == Some(std::process::id()) || foreground == Some(pid))
}

fn inspect(pid: u32, window: &AxElement, field: &AxElement) -> Option<WindowFacts> {
    if raw::element_pid(window) != Some(pid)
        || raw::element_pid(field) != Some(pid)
        || !raw::belongs_to_window(field, window)
        || !safe_field(field.role().as_deref(), field.subrole().as_deref())
        || raw::read_bool(field, "AXEnabled") != Some(true)
        || field.selected_text_writable() != Ok(true)
    {
        return None;
    }
    // This is a user-confirmed foreground handoff, independent of the
    // background automation allowlist. All hard target rules apply.
    checked_window_facts(pid, Some(window), Some(field), |_| true).ok()
}

impl Caret {
    pub fn app_name(&self) -> &str {
        &self.facts.process_name
    }

    pub fn bundle_id(&self) -> &str {
        &self.facts.bundle_id
    }

    pub fn foreground(gate: &PermissionGate) -> Option<u32> {
        if !enabled(gate) {
            return None;
        }
        raw::system_wide_focused_pid().filter(|pid| *pid != std::process::id())
    }

    pub fn capture(pid: u32, gate: &PermissionGate) -> Option<Self> {
        if Self::foreground(gate) != Some(pid) {
            return None;
        }
        let application = AxElement::application(pid);
        raw::set_messaging_timeout(&application, PREFLIGHT_TIMEOUT_SECONDS);
        let window = raw::focused_window(&application)?;
        let field = raw::focused_ui_element(&application)?;
        raw::set_messaging_timeout(&window, PREFLIGHT_TIMEOUT_SECONDS);
        raw::set_messaging_timeout(&field, PREFLIGHT_TIMEOUT_SECONDS);
        let facts = inspect(pid, &window, &field)?;
        let offset = raw::insertion_point(&field)?;
        (has_focus(pid, &window, &field) && Self::foreground(gate) == Some(pid)).then_some(Self {
            facts,
            window,
            field,
            offset,
        })
    }

    fn matches(&self) -> bool {
        inspect(self.facts.process_id, &self.window, &self.field).as_ref() == Some(&self.facts)
    }

    pub fn insert(self, text: &str, gate: &PermissionGate, live: impl Fn() -> bool) -> bool {
        // A background app may stop reporting focus. Validate the retained
        // objects before activation and require the exact focused pair after
        // it. Never raise a stale window or force focus onto another field.
        let pid = self.facts.process_id;
        if !live()
            || !enabled(gate)
            || !self.matches()
            || raw::insertion_point(&self.field) != Some(self.offset)
            || raw::system_wide_focused_pid() != Some(std::process::id())
            || !live()
            || raw::activate_application(&AxElement::application(pid)).is_err()
            || wait_for_focus(pid, &self.window, &self.field, |foreground| {
                handoff_allowed(pid, foreground, live()) && enabled(gate)
            })
            .is_err()
        {
            return false;
        }
        self.matches()
            && has_focus(pid, &self.window, &self.field)
            && Self::foreground(gate) == Some(pid)
            && live()
            && insert_at_caret(&self.field, self.offset, text, PREFLIGHT_TIMEOUT_SECONDS)
                == Some(Ok(()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn focus_handoff_never_waits_through_a_different_app() {
        let host = std::process::id();
        assert!(!handoff_allowed(42, None, true));
        assert!(handoff_allowed(42, Some(host), true));
        assert!(handoff_allowed(42, Some(42), true));
        assert!(!handoff_allowed(42, Some(host + 100), true));
    }

    #[test]
    fn expiry_during_focus_handoff_aborts_even_with_the_right_foreground_app() {
        assert!(!handoff_allowed(42, Some(42), false));
        assert!(!handoff_allowed(42, Some(std::process::id()), false));
    }

    #[test]
    fn accepts_only_normal_editable_roles() {
        assert!(safe_field(Some("AXTextArea"), None));
        assert!(safe_field(Some("AXTextField"), None));
        assert!(!safe_field(Some("AXButton"), None));
        assert!(!safe_field(Some("AXTextField"), Some("AXSecureTextField")));
    }
}
