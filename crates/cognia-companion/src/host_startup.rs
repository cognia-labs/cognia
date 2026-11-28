//! What a paired client reads about this Host's start (ADR-0260 §8).
//!
//! A paired client mirrors the Host's `plugins` rows, but what the Host holds
//! back at start lives in its startup policy, which no sync table carries.
//! Each Host installs one [`StartupStatusSource`]: the desktop its recovery
//! controller, the headless server its Brain supervisor, which still answers
//! while the Brain is parked. `recovery_startup_status` answers from it, and
//! every change publishes [`STARTUP_CHANGED_EVENT`], so an open plugin page
//! reads it again. The read is read-only on purpose: releasing a plugin from
//! a paired client is not part of M1.
//!
//! What leaves the Host is trimmed to what the page shows: no boot ids or
//! claim markers, no package digests, no operator names, nothing from an
//! untrusted file's reason (it can carry a path or an account's uid), and no
//! audit trail.

use std::collections::BTreeMap;
use std::sync::Arc;

use parking_lot::RwLock;
use serde::Serialize;

use cognia_host_service::recovery_socket::BrainParkReason;
use cognia_observability::startup_policy::{PluginHoldState, PolicyEntry, StartupDecision};
use cognia_observability::startup_policy_store::StartupStatus;

use crate::event_bus::EventBus;

/// Published when what this Host's start holds changed; carries nothing, so
/// a client reads [`HostStartupStatus`] again.
pub const STARTUP_CHANGED_EVENT: &str = "recovery://startup-changed";

/// `recovery_startup_status`: this start and the next, for a paired client.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostStartupStatus {
    /// The policy's revision; 0 before it was first written.
    pub revision: u64,
    /// The policy file cannot be trusted: starts hold every user plugin and
    /// all interrupted work until someone moves it aside on the Host.
    pub untrusted: bool,
    /// What this start holds, fixed when its plugins started. Absent before
    /// the Host's plugin runtime began (a desktop window still loading, a
    /// Brain not yet spawned or parked before it claimed one).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<StartupDecision>,
    /// What the next start would hold, as the policy stands now.
    pub next: StartupDecision,
    /// Every plugin the policy holds, by id.
    pub plugins: BTreeMap<String, HostPluginHold>,
    /// The headless Host's Brain; absent on a desktop.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brain: Option<HostBrainStartup>,
}

/// One plugin's hold in the policy, as the plugin page reads it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostPluginHold {
    pub state: PluginHoldState,
    pub set_at: i64,
    pub entry: PolicyEntry,
    pub reason_code: String,
    /// The version the hold names, to notice a newer one is installed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// The headless Host's Brain, as its supervisor sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostBrainStartup {
    /// The supervisor stopped respawning it; plugins and tasks wait for an
    /// operator on the Host.
    pub parked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parked_reason: Option<BrainParkReason>,
    /// Plugins and interrupted work the running Brain reports it holds.
    pub held_plugins: u64,
    pub held_replays: u64,
}

/// What this Host reports; set once by the Host process. `None` when the
/// owner of the policy is gone (a supervisor dropped at shutdown).
pub type StartupStatusSource = Arc<dyn Fn() -> Option<HostStartupStatus> + Send + Sync>;

static SOURCE: RwLock<Option<StartupStatusSource>> = RwLock::new(None);

/// Install this Host's source; a later call replaces it.
pub fn install(source: StartupStatusSource) {
    *SOURCE.write() = Some(source);
}

/// This Host's start, or `None` when nothing installed a source.
pub fn read() -> Option<HostStartupStatus> {
    let source = SOURCE.read().clone()?;
    source()
}

/// Tell paired clients this Host's start changed.
pub fn publish_changed(bus: &EventBus) {
    bus.publish(STARTUP_CHANGED_EVENT.to_string(), serde_json::json!({}));
}

/// Build the paired view from the policy's status, the decision the running
/// start claimed and, on a headless Host, its Brain.
pub fn startup_status_view(
    status: &StartupStatus,
    current: Option<&StartupDecision>,
    brain: Option<HostBrainStartup>,
) -> HostStartupStatus {
    let plugins = status
        .policy
        .iter()
        .flat_map(|policy| policy.plugins.iter())
        .filter_map(|(id, entry)| {
            let hold = entry.hold.as_ref()?;
            Some((
                id.clone(),
                HostPluginHold {
                    state: hold.state,
                    set_at: hold.set_at,
                    entry: hold.entry,
                    reason_code: hold.reason_code.clone(),
                    version: hold.version.clone(),
                },
            ))
        })
        .collect();
    HostStartupStatus {
        revision: status
            .policy
            .as_ref()
            .map_or(status.decision.revision, |policy| policy.revision),
        untrusted: status.unreadable.is_some(),
        current: current.map(trimmed),
        next: trimmed(&status.decision),
        plugins,
        brain,
    }
}

/// A decision with nothing in it a paired client has no use for.
fn trimmed(decision: &StartupDecision) -> StartupDecision {
    let mut decision = decision.clone();
    decision.boot_id.clear();
    decision.unreadable = None;
    if let Some(safe_boot) = decision.safe_boot.as_mut() {
        safe_boot.actor = None;
    }
    for plugin in &mut decision.plugins {
        plugin.package_digest = None;
    }
    decision
}

#[cfg(test)]
mod tests {
    use super::*;
    use cognia_observability::startup_policy::{
        LaunchOverrides, PolicyActor, StartupMode, StartupPolicyRequest,
    };
    use cognia_observability::startup_policy_store::StartupPolicyRuntime;

    const T0: i64 = 1_790_000_000_000;

    fn operator() -> PolicyActor {
        PolicyActor::new(PolicyEntry::Socket, Some("ops@example.com".into()), T0)
    }

    #[test]
    fn the_view_keeps_both_starts_apart_and_trims_what_a_client_has_no_use_for() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = StartupPolicyRuntime::new(dir.path());
        runtime
            .apply(
                &operator(),
                StartupPolicyRequest::Quarantine {
                    plugin_id: "fault".into(),
                    version: Some("1.2.0".into()),
                    package_digest: Some("sha256:abc".into()),
                },
                None,
            )
            .unwrap();
        let current = runtime.begin_boot("boot-1", &LaunchOverrides::default(), T0);
        runtime
            .apply(&operator(), StartupPolicyRequest::EnterSafeBoot, None)
            .unwrap();

        let status = runtime.status(None, &LaunchOverrides::default());
        let view = startup_status_view(&status, Some(&current), None);
        assert_eq!(view.revision, 2);
        assert!(!view.untrusted);
        let current = view.current.as_ref().unwrap();
        assert_eq!(
            current.mode,
            StartupMode::Normal,
            "this start began before safe boot"
        );
        assert!(current.boot_id.is_empty());
        assert_eq!(current.plugins[0].plugin_id, "fault");
        assert!(current.plugins[0].package_digest.is_none());
        assert_eq!(view.next.mode, StartupMode::Safe);
        assert!(view.next.safe_boot.as_ref().unwrap().actor.is_none());
        let hold = &view.plugins["fault"];
        assert_eq!(hold.state, PluginHoldState::Quarantined);
        assert_eq!(hold.version.as_deref(), Some("1.2.0"));

        let wire = serde_json::to_value(&view).unwrap();
        let text = wire.to_string();
        for leaked in [
            "boot-1",
            "sha256:abc",
            "ops@example.com",
            "claimedBy",
            "audit",
        ] {
            assert!(!text.contains(leaked), "{leaked} left the Host: {text}");
        }
        assert!(wire.get("brain").is_none(), "a desktop has no Brain");
        assert_eq!(wire["plugins"]["fault"]["reasonCode"], hold.reason_code);
    }

    #[test]
    fn an_untrusted_file_says_so_without_its_reason() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("startup-policy.json");
        std::fs::write(&path, "nope").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let status =
            StartupPolicyRuntime::new(dir.path()).status(None, &LaunchOverrides::default());
        let view = startup_status_view(
            &status,
            None,
            Some(HostBrainStartup {
                parked: true,
                parked_reason: Some(BrainParkReason::SafeBootFailed),
                held_plugins: 0,
                held_replays: 0,
            }),
        );
        assert!(view.untrusted);
        assert_eq!(view.next.mode, StartupMode::Minimal);
        assert!(view.next.unreadable.is_none());
        let wire = serde_json::to_value(&view).unwrap();
        assert!(wire.get("current").is_none());
        assert_eq!(wire["brain"]["parkedReason"], "safeBootFailed");
        assert!(!wire.to_string().contains("not a valid policy"));
    }

    #[test]
    fn the_installed_source_answers_and_a_change_reaches_the_bus() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = StartupPolicyRuntime::new(dir.path());
        // Only this test touches the global source.
        install(Arc::new({
            let runtime = runtime.clone();
            move || {
                Some(startup_status_view(
                    &runtime.status(None, &LaunchOverrides::default()),
                    None,
                    None,
                ))
            }
        }));
        assert_eq!(read().unwrap().revision, 0);

        let bus = EventBus::new();
        runtime.observe(Arc::new({
            let bus = Arc::clone(&bus);
            move || publish_changed(&bus)
        }));
        let crate::event_bus::SubscribeResult::Ok { mut receiver, .. } = bus.subscribe(None, 0)
        else {
            panic!("subscribe");
        };
        runtime
            .apply(&operator(), StartupPolicyRequest::EnterSafeBoot, None)
            .unwrap();
        let frame = receiver.try_recv().expect("the change was published");
        assert_eq!(frame.event_type, STARTUP_CHANGED_EVENT);
        assert_eq!(frame.payload, serde_json::json!({}));
        assert_eq!(read().unwrap().next.mode, StartupMode::Safe);
    }
}
