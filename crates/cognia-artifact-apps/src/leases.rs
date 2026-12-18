//! Run leases: the second half of the authorisation state machine (ADR-0261
//! §5, plan §4 `RunLease`).
//!
//! A lease binds one app window (label `artifact-app-<opaque>`) to one
//! install, the publication the main window approved, and the account
//! session it was approved under. It lives only in memory. At most
//! [`MAX_APP_WINDOWS`] exist at once, and an install has at most one.
//!
//! ```text
//!   grant ──▶ Opening ── shell_bootstrap ──▶ Bootstrapped ── shell_ready(shell) ──▶ Shown
//!                │                               │                                  │
//!                │                               └──── shell_ready(runtime) ───┐    │ shell_ready(runtime)
//!                │                                                             ▼    ▼
//!                │                                                          RuntimeReady
//!                └─ Opening / Bootstrapped past the handshake deadline ──▶ ended (window closed)
//!   any stage ── window destroyed / close / uninstall / lock / switch / purge / exit ──▶ ended
//! ```
//!
//! The bootstrap the main window handed over is taken once: a reloaded shell
//! cannot read the launch materials again. Ending a lease revokes its bridge,
//! so every storage request still waiting is answered `scope_revoked`.

use std::time::{Duration, Instant};

use cognia_desktop_entries::AccountId;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::bridge::Bridge;
use crate::error::{ArtifactAppError, Result};
use crate::ids::{AppWindowLabel, InstallId, PublicationId};
use crate::limits::{LAUNCH_HANDSHAKE_DEADLINE, MAX_APP_WINDOWS};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LeaseStage {
    /// The main window approved; the hidden window is being built.
    Opening,
    /// The shell took its bootstrap.
    Bootstrapped,
    /// The shell rendered; the window is visible.
    Shown,
    /// The Artifact runtime reported ready on the leased publication.
    RuntimeReady,
}

/// What `shell_ready` reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ReadyStage {
    /// The trusted shell rendered (its frame or its error state): show it.
    Shell,
    /// The Artifact runtime inside the frame reported ready.
    Runtime,
}

/// What a `shell_ready` call changed. Both are `true` at most once per lease.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyTransition {
    /// Show the window now.
    pub show: bool,
    /// Tell the main window the publication reached runtime ready.
    pub runtime_ready: bool,
}

/// A lease as the host and the main window see it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseSummary {
    pub label: AppWindowLabel,
    pub install_id: InstallId,
    pub publication_id: PublicationId,
    pub stage: LeaseStage,
    /// Increases with every lease this host grants.
    pub generation: u64,
}

/// What the main window approved, for [`LeaseTable::grant`].
#[derive(Clone, Debug)]
pub struct LeaseGrant {
    pub install_id: InstallId,
    pub publication_id: PublicationId,
    pub local_account_id: AccountId,
    pub session_generation: String,
    /// Opaque to Rust; handed to the shell once.
    pub bootstrap: Value,
}

#[derive(Debug, PartialEq, Eq)]
pub enum GrantOutcome {
    /// A new lease; build its window.
    Granted(LeaseSummary),
    /// The install already has a window; focus it.
    Running(LeaseSummary),
}

pub struct Lease {
    label: AppWindowLabel,
    install_id: InstallId,
    publication_id: PublicationId,
    local_account_id: AccountId,
    session_generation: String,
    generation: u64,
    stage: LeaseStage,
    opened_at: Instant,
    bootstrap: Option<Value>,
    bridge: Bridge,
}

impl Lease {
    pub fn summary(&self) -> LeaseSummary {
        LeaseSummary {
            label: self.label.clone(),
            install_id: self.install_id.clone(),
            publication_id: self.publication_id.clone(),
            stage: self.stage,
            generation: self.generation,
        }
    }

    pub fn label(&self) -> &AppWindowLabel {
        &self.label
    }

    pub fn install_id(&self) -> &InstallId {
        &self.install_id
    }

    pub fn publication_id(&self) -> &PublicationId {
        &self.publication_id
    }

    pub fn local_account_id(&self) -> &AccountId {
        &self.local_account_id
    }

    pub fn session_generation(&self) -> &str {
        &self.session_generation
    }

    pub fn stage(&self) -> LeaseStage {
        self.stage
    }

    pub fn bridge(&self) -> &Bridge {
        &self.bridge
    }

    pub fn bridge_mut(&mut self) -> &mut Bridge {
        &mut self.bridge
    }

    fn end(mut self) -> LeaseSummary {
        self.bridge.revoke();
        self.summary()
    }
}

pub struct LeaseTable {
    leases: Vec<Lease>,
    max_windows: usize,
    handshake: Duration,
    next_generation: u64,
}

impl Default for LeaseTable {
    fn default() -> Self {
        Self::new()
    }
}

impl LeaseTable {
    /// The table with decision D7's window limit and the 10 s handshake.
    pub fn new() -> Self {
        Self::with_limits(MAX_APP_WINDOWS, LAUNCH_HANDSHAKE_DEADLINE)
    }

    pub fn with_limits(max_windows: usize, handshake: Duration) -> Self {
        Self {
            leases: Vec::new(),
            max_windows,
            handshake,
            next_generation: 1,
        }
    }

    pub fn len(&self) -> usize {
        self.leases.len()
    }

    pub fn is_empty(&self) -> bool {
        self.leases.is_empty()
    }

    pub fn max_windows(&self) -> usize {
        self.max_windows
    }

    pub fn get(&self, label: &str) -> Option<&Lease> {
        self.leases
            .iter()
            .find(|lease| lease.label.as_str() == label)
    }

    pub fn get_mut(&mut self, label: &str) -> Option<&mut Lease> {
        self.leases
            .iter_mut()
            .find(|lease| lease.label.as_str() == label)
    }

    pub fn by_install(&self, install: &InstallId) -> Option<&Lease> {
        self.leases
            .iter()
            .find(|lease| &lease.install_id == install)
    }

    pub fn iter(&self) -> impl Iterator<Item = &Lease> {
        self.leases.iter()
    }

    pub fn iter_mut(&mut self) -> impl Iterator<Item = &mut Lease> {
        self.leases.iter_mut()
    }

    pub fn summaries(&self) -> Vec<LeaseSummary> {
        self.leases.iter().map(Lease::summary).collect()
    }

    /// Grant a lease for an approved launch. An install that already runs
    /// keeps its window; a full table refuses.
    pub fn grant(&mut self, grant: LeaseGrant, now: Instant) -> Result<GrantOutcome> {
        if let Some(running) = self.by_install(&grant.install_id) {
            return Ok(GrantOutcome::Running(running.summary()));
        }
        if self.leases.len() >= self.max_windows {
            return Err(ArtifactAppError::WindowLimit {
                limit: self.max_windows,
            });
        }
        let lease = Lease {
            label: AppWindowLabel::generate(),
            install_id: grant.install_id,
            publication_id: grant.publication_id,
            local_account_id: grant.local_account_id,
            session_generation: grant.session_generation,
            generation: self.next_generation,
            stage: LeaseStage::Opening,
            opened_at: now,
            bootstrap: Some(grant.bootstrap),
            bridge: Bridge::new(),
        };
        self.next_generation += 1;
        let summary = lease.summary();
        self.leases.push(lease);
        Ok(GrantOutcome::Granted(summary))
    }

    /// The shell takes its launch materials, once.
    pub fn take_bootstrap(&mut self, label: &str) -> Result<(PublicationId, Value)> {
        let lease = self
            .get_mut(label)
            .ok_or(ArtifactAppError::ForbiddenCaller)?;
        if lease.stage != LeaseStage::Opening {
            return Err(ArtifactAppError::BootstrapConsumed);
        }
        let bootstrap = lease
            .bootstrap
            .take()
            .ok_or(ArtifactAppError::BootstrapConsumed)?;
        lease.stage = LeaseStage::Bootstrapped;
        Ok((lease.publication_id.clone(), bootstrap))
    }

    /// The shell reports a ready stage.
    pub fn ready(&mut self, label: &str, stage: ReadyStage) -> Result<ReadyTransition> {
        let lease = self
            .get_mut(label)
            .ok_or(ArtifactAppError::ForbiddenCaller)?;
        if lease.stage == LeaseStage::Opening {
            return Err(ArtifactAppError::NotBootstrapped);
        }
        let before = lease.stage;
        let after = match stage {
            ReadyStage::Shell => before.max(LeaseStage::Shown),
            ReadyStage::Runtime => LeaseStage::RuntimeReady,
        };
        lease.stage = after;
        Ok(ReadyTransition {
            show: before < LeaseStage::Shown && after >= LeaseStage::Shown,
            runtime_ready: before < LeaseStage::RuntimeReady && after == LeaseStage::RuntimeReady,
        })
    }

    fn end_where(&mut self, mut ends: impl FnMut(&Lease) -> bool) -> Vec<LeaseSummary> {
        let (ended, kept): (Vec<_>, Vec<_>) = self.leases.drain(..).partition(|lease| ends(lease));
        self.leases = kept;
        ended.into_iter().map(Lease::end).collect()
    }

    /// The window `label` is gone or is being closed.
    pub fn end(&mut self, label: &str) -> Option<LeaseSummary> {
        self.end_where(|lease| lease.label.as_str() == label).pop()
    }

    pub fn end_install(&mut self, install: &InstallId) -> Option<LeaseSummary> {
        self.end_where(|lease| &lease.install_id == install).pop()
    }

    /// Every lease of `account` (its data is being purged).
    pub fn end_account(&mut self, account: &AccountId) -> Vec<LeaseSummary> {
        self.end_where(|lease| &lease.local_account_id == account)
    }

    /// Every lease not granted under `session_generation` (a lock, a switch
    /// or a re-unlock happened).
    pub fn end_outside_session(&mut self, session_generation: Option<&str>) -> Vec<LeaseSummary> {
        self.end_where(|lease| Some(lease.session_generation.as_str()) != session_generation)
    }

    pub fn end_all(&mut self) -> Vec<LeaseSummary> {
        self.end_where(|_| true)
    }

    /// Leases whose shell has not rendered within the handshake deadline.
    pub fn end_stalled(&mut self, now: Instant) -> Vec<LeaseSummary> {
        let handshake = self.handshake;
        self.end_where(|lease| {
            lease.stage < LeaseStage::Shown
                && now.saturating_duration_since(lease.opened_at) >= handshake
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn install(n: u8) -> InstallId {
        InstallId::parse(&format!("00000000-0000-4000-8000-0000000000{n:02x}")).unwrap()
    }

    fn grant(n: u8, session: &str) -> LeaseGrant {
        LeaseGrant {
            install_id: install(n),
            publication_id: PublicationId::parse(&format!("pub-{n}")).unwrap(),
            local_account_id: AccountId::parse("acct").unwrap(),
            session_generation: session.into(),
            bootstrap: json!({ "content": n }),
        }
    }

    fn granted(outcome: GrantOutcome) -> LeaseSummary {
        match outcome {
            GrantOutcome::Granted(summary) => summary,
            GrantOutcome::Running(_) => panic!("expected a new lease"),
        }
    }

    #[test]
    fn at_most_four_windows_and_one_per_install() {
        let now = Instant::now();
        let mut table = LeaseTable::new();
        assert_eq!(table.max_windows(), 4);
        let first = granted(table.grant(grant(1, "g"), now).unwrap());
        assert!(first.label.as_str().starts_with("artifact-app-"));
        assert_eq!(first.stage, LeaseStage::Opening);
        for n in 2..=4 {
            granted(table.grant(grant(n, "g"), now).unwrap());
        }
        assert_eq!(
            table.grant(grant(5, "g"), now).unwrap_err().code(),
            "artifact_app_window_limit"
        );
        // A running install is focused, not refused, even when the table is full.
        assert_eq!(
            table.grant(grant(1, "g"), now).unwrap(),
            GrantOutcome::Running(first.clone())
        );
        let labels: std::collections::HashSet<_> =
            table.summaries().into_iter().map(|s| s.label).collect();
        assert_eq!(labels.len(), 4, "labels are unique");
        assert!(table.end(first.label.as_str()).is_some());
        granted(table.grant(grant(5, "g"), now).unwrap());
    }

    #[test]
    fn generations_increase_per_grant() {
        let now = Instant::now();
        let mut table = LeaseTable::new();
        let a = granted(table.grant(grant(1, "g"), now).unwrap());
        table.end_install(&install(1));
        let b = granted(table.grant(grant(1, "g"), now).unwrap());
        assert!(b.generation > a.generation);
        assert_ne!(a.label, b.label, "a relaunch gets a fresh label");
    }

    #[test]
    fn the_bootstrap_is_taken_once_and_ready_follows_it() {
        let now = Instant::now();
        let mut table = LeaseTable::new();
        let lease = granted(table.grant(grant(1, "g"), now).unwrap());
        let label = lease.label.as_str();
        assert_eq!(
            table.ready(label, ReadyStage::Shell).unwrap_err().code(),
            "artifact_app_not_bootstrapped"
        );
        let (publication, bootstrap) = table.take_bootstrap(label).unwrap();
        assert_eq!(publication.as_str(), "pub-1");
        assert_eq!(bootstrap, json!({ "content": 1 }));
        assert_eq!(
            table.take_bootstrap(label).unwrap_err().code(),
            "artifact_app_bootstrap_consumed"
        );
        assert_eq!(
            table.ready(label, ReadyStage::Shell).unwrap(),
            ReadyTransition {
                show: true,
                runtime_ready: false
            }
        );
        assert_eq!(
            table.ready(label, ReadyStage::Shell).unwrap(),
            ReadyTransition::default()
        );
        assert_eq!(
            table.ready(label, ReadyStage::Runtime).unwrap(),
            ReadyTransition {
                show: false,
                runtime_ready: true
            }
        );
        assert_eq!(
            table.ready(label, ReadyStage::Runtime).unwrap(),
            ReadyTransition::default()
        );
        // Runtime ready never steps back to Shown.
        table.ready(label, ReadyStage::Shell).unwrap();
        assert_eq!(table.get(label).unwrap().stage(), LeaseStage::RuntimeReady);
    }

    #[test]
    fn runtime_ready_straight_after_bootstrap_also_shows() {
        let now = Instant::now();
        let mut table = LeaseTable::new();
        let label = granted(table.grant(grant(1, "g"), now).unwrap()).label;
        table.take_bootstrap(label.as_str()).unwrap();
        assert_eq!(
            table.ready(label.as_str(), ReadyStage::Runtime).unwrap(),
            ReadyTransition {
                show: true,
                runtime_ready: true
            }
        );
    }

    #[test]
    fn unknown_labels_are_refused() {
        let mut table = LeaseTable::new();
        assert_eq!(
            table.take_bootstrap("artifact-app-x").unwrap_err().code(),
            "artifact_app_forbidden_caller"
        );
        assert!(table.ready("main", ReadyStage::Shell).is_err());
        assert!(table.end("main").is_none());
    }

    #[test]
    fn stalled_handshakes_end_after_ten_seconds() {
        let start = Instant::now();
        let mut table = LeaseTable::new();
        let opening = granted(table.grant(grant(1, "g"), start).unwrap());
        let bootstrapped = granted(table.grant(grant(2, "g"), start).unwrap());
        let shown = granted(table.grant(grant(3, "g"), start).unwrap());
        table.take_bootstrap(bootstrapped.label.as_str()).unwrap();
        table.take_bootstrap(shown.label.as_str()).unwrap();
        table
            .ready(shown.label.as_str(), ReadyStage::Shell)
            .unwrap();
        assert!(table.end_stalled(start + Duration::from_secs(9)).is_empty());
        let ended = table.end_stalled(start + Duration::from_secs(10));
        let mut labels: Vec<_> = ended.into_iter().map(|s| s.label).collect();
        labels.sort();
        let mut expected = vec![opening.label, bootstrapped.label];
        expected.sort();
        assert_eq!(labels, expected);
        assert_eq!(table.len(), 1);
    }

    #[test]
    fn leases_end_by_session_account_and_all() {
        let now = Instant::now();
        let mut table = LeaseTable::new();
        granted(table.grant(grant(1, "old"), now).unwrap());
        granted(table.grant(grant(2, "new"), now).unwrap());
        let ended = table.end_outside_session(Some("new"));
        assert_eq!(ended.len(), 1);
        assert_eq!(ended[0].install_id, install(1));
        assert_eq!(
            table.end_outside_session(None).len(),
            1,
            "a lock ends everything"
        );
        granted(table.grant(grant(3, "s"), now).unwrap());
        assert!(table
            .end_account(&AccountId::parse("other").unwrap())
            .is_empty());
        assert_eq!(
            table.end_account(&AccountId::parse("acct").unwrap()).len(),
            1
        );
        granted(table.grant(grant(4, "s"), now).unwrap());
        assert_eq!(table.end_all().len(), 1);
        assert!(table.is_empty());
    }

    #[test]
    fn ending_a_lease_revokes_its_bridge() {
        let now = Instant::now();
        let mut table = LeaseTable::new();
        let label = granted(table.grant(grant(1, "g"), now).unwrap()).label;
        let request = crate::storage::parse_request(
            &json!({ "requestId": "r", "method": "storage.get", "params": { "key": "k" } }),
        )
        .unwrap();
        let lease = table.get_mut(label.as_str()).unwrap();
        let crate::bridge::Submit::Dispatch {
            host_request_id, ..
        } = lease.bridge_mut().submit(request, now)
        else {
            panic!("expected a dispatch");
        };
        assert!(table
            .get(label.as_str())
            .unwrap()
            .bridge()
            .owns(&host_request_id));
        table.end(label.as_str());
        assert!(table.get(label.as_str()).is_none());
    }
}
