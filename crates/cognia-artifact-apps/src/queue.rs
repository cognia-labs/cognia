//! The launch queue and the first half of the authorisation state machine
//! (plan decision D3, D7; ADR-0261 §5).
//!
//! Every launch request lands here first: a URL from `RunEvent::Opened`
//! (which on a cold launch arrives before `Ready`, evidence O14/O15), the
//! `deep_link().get_current()` backstop read once in setup, or the main
//! window's in-app Open. The queue holds at most [`LAUNCH_QUEUE_CAPACITY`]
//! distinct installs, de-duplicates by install id, and drops a request
//! [`LAUNCH_QUEUE_TTL`] after it was last made.
//!
//! ```text
//!            push (new install)                 session present
//!   ─────────────────────────────▶ Waiting ─────────────────────────▶ Authorizing{launch, session}
//!                                     ▲                                   │
//!                                     └──────── session changed ──────────┘
//!   Waiting / Authorizing ── ttl ──▶ expired      Authorizing ── answer ──▶ taken (lease or refusal)
//!   Waiting / Authorizing ── uninstall / close / purge ──▶ removed
//! ```
//!
//! A repeated request for a queued install merges into it: it keeps its
//! place and its stage, and its expiry restarts, because the latest click is
//! what the person is waiting for.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::error::ArtifactAppError;
use crate::ids::{InstallId, LaunchId};
use crate::limits::{LAUNCH_QUEUE_CAPACITY, LAUNCH_QUEUE_TTL};

/// Where a launch request came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LaunchSource {
    /// `RunEvent::Opened`: an OS entry or any other `cognia://` opener.
    Opened,
    /// `deep_link().get_current()`, read once in setup (D3's backstop).
    CurrentUrl,
    /// The main window's Open button.
    InApp,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LaunchStage {
    /// Waiting for an unlocked account (the lock screen, a cold boot).
    Waiting,
    /// Asked the main window under `launch_id`; the answer counts only while
    /// the account session is still `session_generation`.
    Authorizing {
        launch_id: LaunchId,
        session_generation: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QueuedLaunch {
    pub install_id: InstallId,
    pub source: LaunchSource,
    /// When the request was last made; the expiry counts from here.
    pub requested_at: Instant,
    pub stage: LaunchStage,
}

impl QueuedLaunch {
    pub fn launch_id(&self) -> Option<&LaunchId> {
        match &self.stage {
            LaunchStage::Authorizing { launch_id, .. } => Some(launch_id),
            LaunchStage::Waiting => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PushOutcome {
    /// A new entry at the back of the queue.
    Queued,
    /// The install was already queued; its expiry restarted.
    Merged,
}

pub struct LaunchQueue {
    entries: VecDeque<QueuedLaunch>,
    capacity: usize,
    ttl: Duration,
}

impl Default for LaunchQueue {
    fn default() -> Self {
        Self::new()
    }
}

impl LaunchQueue {
    /// The queue with decision D7's limits.
    pub fn new() -> Self {
        Self::with_limits(LAUNCH_QUEUE_CAPACITY, LAUNCH_QUEUE_TTL)
    }

    pub fn with_limits(capacity: usize, ttl: Duration) -> Self {
        Self {
            entries: VecDeque::with_capacity(capacity),
            capacity,
            ttl,
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn contains(&self, install: &InstallId) -> bool {
        self.entries
            .iter()
            .any(|entry| &entry.install_id == install)
    }

    pub fn get(&self, install: &InstallId) -> Option<&QueuedLaunch> {
        self.entries
            .iter()
            .find(|entry| &entry.install_id == install)
    }

    /// Queue a request, or merge it into the queued one for the same install.
    /// A full queue refuses a new install: the earlier clicks keep their
    /// places, and the caller tells the person.
    pub fn push(
        &mut self,
        install: InstallId,
        source: LaunchSource,
        now: Instant,
    ) -> Result<PushOutcome, ArtifactAppError> {
        self.expire(now);
        if let Some(entry) = self.entries.iter_mut().find(|e| e.install_id == install) {
            entry.requested_at = now;
            entry.source = source;
            return Ok(PushOutcome::Merged);
        }
        if self.entries.len() >= self.capacity {
            return Err(ArtifactAppError::LaunchQueueFull {
                limit: self.capacity,
            });
        }
        self.entries.push_back(QueuedLaunch {
            install_id: install,
            source,
            requested_at: now,
            stage: LaunchStage::Waiting,
        });
        Ok(PushOutcome::Queued)
    }

    /// Drop and return every request older than the ttl.
    pub fn expire(&mut self, now: Instant) -> Vec<QueuedLaunch> {
        let ttl = self.ttl;
        let (kept, expired): (VecDeque<_>, VecDeque<_>) = self
            .entries
            .drain(..)
            .partition(|entry| now.saturating_duration_since(entry.requested_at) < ttl);
        self.entries = kept;
        expired.into()
    }

    /// Drop the request for `install`, whatever its stage.
    pub fn remove(&mut self, install: &InstallId) -> Option<QueuedLaunch> {
        let index = self.entries.iter().position(|e| &e.install_id == install)?;
        self.entries.remove(index)
    }

    /// Move every waiting request to `Authorizing` under `session_generation`,
    /// each with a fresh launch id, and return the moved ones in queue order.
    pub fn begin_authorizing(&mut self, session_generation: &str) -> Vec<(LaunchId, InstallId)> {
        let mut asked = Vec::new();
        for entry in &mut self.entries {
            if entry.stage == LaunchStage::Waiting {
                let launch_id = LaunchId::generate();
                asked.push((launch_id.clone(), entry.install_id.clone()));
                entry.stage = LaunchStage::Authorizing {
                    launch_id,
                    session_generation: session_generation.to_owned(),
                };
            }
        }
        asked
    }

    /// Every request the main window has been asked about, in queue order.
    pub fn authorizing(&self) -> Vec<(LaunchId, InstallId)> {
        self.entries
            .iter()
            .filter_map(|entry| {
                entry
                    .launch_id()
                    .map(|launch| (launch.clone(), entry.install_id.clone()))
            })
            .collect()
    }

    /// The install a pending question is about.
    pub fn authorizing_install(&self, launch: &LaunchId) -> Option<&InstallId> {
        self.entries
            .iter()
            .find(|entry| entry.launch_id() == Some(launch))
            .map(|entry| &entry.install_id)
    }

    /// Take the request answered by `launch`, but only while it was asked
    /// under `session_generation`. An answer to an older question, or one
    /// asked under another session, takes nothing.
    pub fn take_authorizing(
        &mut self,
        launch: &LaunchId,
        session_generation: &str,
    ) -> Option<QueuedLaunch> {
        let index = self.entries.iter().position(|entry| {
            matches!(&entry.stage, LaunchStage::Authorizing { launch_id, session_generation: asked }
                if launch_id == launch && asked == session_generation)
        })?;
        self.entries.remove(index)
    }

    /// The session changed: every question asked so far is void, and the
    /// requests wait to be asked again.
    pub fn reset_authorizing(&mut self) {
        for entry in &mut self.entries {
            entry.stage = LaunchStage::Waiting;
        }
    }

    /// Drop everything (host exit).
    pub fn clear(&mut self) -> Vec<QueuedLaunch> {
        self.entries.drain(..).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u8) -> InstallId {
        InstallId::parse(&format!("00000000-0000-4000-8000-0000000000{n:02x}")).unwrap()
    }

    #[test]
    fn holds_at_most_sixteen_distinct_installs() {
        let now = Instant::now();
        let mut queue = LaunchQueue::new();
        assert_eq!(queue.capacity(), 16);
        for n in 0..16 {
            assert_eq!(
                queue.push(id(n), LaunchSource::Opened, now).unwrap(),
                PushOutcome::Queued
            );
        }
        let refused = queue.push(id(16), LaunchSource::Opened, now).unwrap_err();
        assert_eq!(refused.code(), "artifact_app_launch_queue_full");
        assert_eq!(queue.len(), 16);
        // A repeat of a queued install still merges when the queue is full.
        assert_eq!(
            queue.push(id(3), LaunchSource::InApp, now).unwrap(),
            PushOutcome::Merged
        );
        assert_eq!(queue.len(), 16);
    }

    #[test]
    fn dedupes_by_install_keeping_place_and_restarting_the_expiry() {
        let start = Instant::now();
        let mut queue = LaunchQueue::new();
        queue.push(id(1), LaunchSource::Opened, start).unwrap();
        queue.push(id(2), LaunchSource::Opened, start).unwrap();
        let later = start + Duration::from_secs(100);
        assert_eq!(
            queue.push(id(1), LaunchSource::CurrentUrl, later).unwrap(),
            PushOutcome::Merged
        );
        let first = queue.get(&id(1)).unwrap();
        assert_eq!(first.requested_at, later);
        assert_eq!(first.source, LaunchSource::CurrentUrl);
        // 2 min after the first request id(2) expires, the re-clicked id(1) does not.
        let expired = queue.expire(start + Duration::from_secs(120));
        assert_eq!(
            expired
                .iter()
                .map(|e| e.install_id.clone())
                .collect::<Vec<_>>(),
            [id(2)]
        );
        assert!(queue.contains(&id(1)));
        assert_eq!(queue.expire(later + Duration::from_secs(120)).len(), 1);
        assert!(queue.is_empty());
    }

    #[test]
    fn expires_two_minutes_after_the_request() {
        let start = Instant::now();
        let mut queue = LaunchQueue::new();
        queue.push(id(1), LaunchSource::Opened, start).unwrap();
        assert!(queue.expire(start + Duration::from_secs(119)).is_empty());
        assert_eq!(queue.expire(start + Duration::from_secs(120)).len(), 1);
        // An expired slot is free again for a new install.
        let mut full = LaunchQueue::with_limits(1, Duration::from_secs(1));
        full.push(id(1), LaunchSource::Opened, start).unwrap();
        assert!(full.push(id(2), LaunchSource::Opened, start).is_err());
        assert_eq!(
            full.push(id(2), LaunchSource::Opened, start + Duration::from_secs(1))
                .unwrap(),
            PushOutcome::Queued
        );
    }

    #[test]
    fn authorisation_answers_count_only_for_their_question_and_session() {
        let now = Instant::now();
        let mut queue = LaunchQueue::new();
        queue.push(id(1), LaunchSource::Opened, now).unwrap();
        queue.push(id(2), LaunchSource::InApp, now).unwrap();
        let asked = queue.begin_authorizing("gen-a");
        assert_eq!(asked.len(), 2);
        assert_eq!(asked[0].1, id(1));
        // Asking again asks nothing new.
        assert!(queue.begin_authorizing("gen-a").is_empty());
        assert_eq!(queue.authorizing(), asked);
        assert_eq!(queue.authorizing_install(&asked[1].0), Some(&id(2)));

        // Another session's answer, or an unknown launch, takes nothing.
        assert!(queue.take_authorizing(&asked[0].0, "gen-b").is_none());
        assert!(queue
            .take_authorizing(&LaunchId::generate(), "gen-a")
            .is_none());
        let taken = queue.take_authorizing(&asked[0].0, "gen-a").unwrap();
        assert_eq!(taken.install_id, id(1));
        assert!(queue.take_authorizing(&asked[0].0, "gen-a").is_none());

        // A session change voids the open question; a new one is asked.
        queue.reset_authorizing();
        assert_eq!(queue.get(&id(2)).unwrap().stage, LaunchStage::Waiting);
        assert!(queue.take_authorizing(&asked[1].0, "gen-a").is_none());
        let again = queue.begin_authorizing("gen-c");
        assert_eq!(again.len(), 1);
        assert_ne!(again[0].0, asked[1].0);
    }

    #[test]
    fn a_merge_keeps_an_open_question() {
        let now = Instant::now();
        let mut queue = LaunchQueue::new();
        queue.push(id(1), LaunchSource::Opened, now).unwrap();
        let asked = queue.begin_authorizing("gen");
        queue.push(id(1), LaunchSource::Opened, now).unwrap();
        assert_eq!(queue.authorizing(), asked);
    }

    #[test]
    fn remove_and_clear_drop_requests_in_any_stage() {
        let now = Instant::now();
        let mut queue = LaunchQueue::new();
        queue.push(id(1), LaunchSource::Opened, now).unwrap();
        queue.push(id(2), LaunchSource::Opened, now).unwrap();
        queue.begin_authorizing("gen");
        assert_eq!(queue.remove(&id(1)).unwrap().install_id, id(1));
        assert!(queue.remove(&id(1)).is_none());
        assert_eq!(queue.clear().len(), 1);
        assert!(queue.is_empty());
    }
}
