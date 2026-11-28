//! What the hooks runtime needs from the binary it runs in (ADR-0196 P6c).
//!
//! Two things vary by host: where a packaged build ships `hooks/builtin/`
//! (the desktop's resource dir; the headless server has none), and which
//! plugin runtime contributes `commandHooks`. The desktop installs its host at
//! boot beside the crash handler's `AppHandle`; `cognia-server` installs one
//! with its headless services. A process that installs none — a unit test —
//! resolves the dev fallback for built-ins and merges no plugin scope.

use std::path::PathBuf;

use cognia_core::installed::Replaceable;

use crate::sources::HookLayer;

/// The binary's side of the hooks runtime.
pub trait HooksHost: Send + Sync + 'static {
    /// The install root a packaged build ships `hooks/builtin/` under: the
    /// Tauri resource dir on desktop, the brain layout dir on a headless Host.
    fn resource_dir(&self) -> Option<PathBuf>;

    /// Enabled plugins' `commandHooks`, one scope per plugin
    /// ([`HookLayer::plugin`]), in a stable order. The merge places them after
    /// every settings scope.
    fn plugin_hook_layers(&self) -> Vec<HookLayer>;
}

/// The installed host. Replaceable so a test can install and clear one.
pub static HOST: Replaceable<dyn HooksHost> = Replaceable::new("cognia_hooks::host::HOST");

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    struct FixedHost;

    impl HooksHost for FixedHost {
        fn resource_dir(&self) -> Option<PathBuf> {
            Some(PathBuf::from("/app/Resources"))
        }

        fn plugin_hook_layers(&self) -> Vec<HookLayer> {
            vec![HookLayer::plugin("p1", serde_json::Map::new())]
        }
    }

    #[test]
    fn an_installed_host_answers_and_clearing_it_empties_the_slot() {
        // The only test in this crate that touches the slot, so no lock.
        assert!(HOST.try_get().is_none());
        HOST.set(Arc::new(FixedHost));
        let host = HOST.get().unwrap();
        assert_eq!(host.resource_dir(), Some(PathBuf::from("/app/Resources")));
        let layers = host.plugin_hook_layers();
        assert_eq!(layers.len(), 1);
        assert_eq!(layers[0].origin, "p1");
        HOST.clear();
        assert!(HOST.try_get().is_none());
    }
}
