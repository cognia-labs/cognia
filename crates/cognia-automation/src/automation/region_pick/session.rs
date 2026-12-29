//! Single machine-wide picker session lifecycle slot and result store.
//!
//! One machine-wide slot: there is one pointer and one screen, so a second
//! picker could only fight the first for both. States:
//!
//! ```text
//!   Freezing ──install──► Selecting ⇄ Confirming ──finish──► (result stored, slot free)
//!      │                     │             │
//!      └──────── cancel / revoke ──────────┴──► slot free
//! ```
//!
//! Every transition is checked against the session id and its generation, so
//! a late reply from a cancelled session (a freeze that finished after `Esc`,
//! a confirm that raced a cancel) is discarded instead of resurrecting it.
//! Results live in memory only, are taken once, and expire.
//!
//! Pure apart from the clock, which is injected, so every transition is
//! unit-tested without a display.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;

use super::frame::{EncodedImage, FrozenFrame};
use super::geometry::{DisplayGeometry, PixelRect, WindowSnapshot};
use super::reference::DesktopElementReference;
use super::{PickError, PickSource};

/// How long a confirmed result waits for the main window to take it.
pub const RESULT_TTL: Duration = Duration::from_secs(5 * 60);

/// What a live session holds once its display is frozen.
#[derive(Debug, Clone)]
pub struct FrozenState {
    pub display: DisplayGeometry,
    pub windows: Vec<WindowSnapshot>,
    pub frame: FrozenFrame,
    /// Whether control-level snapping was available at freeze time (the
    /// accessibility permission). Fixed for the session so the overlay's
    /// affordances do not change under the user.
    pub element_snap: bool,
    pub frozen_at: Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Freezing,
    Selecting,
    Confirming,
}

#[derive(Debug, Clone)]
struct Slot {
    session_id: String,
    generation: u64,
    source: PickSource,
    account_epoch: u64,
    phase: Phase,
    /// Bumped by every re-freeze (the pointer moved to another display). A
    /// hover answer computed against the old display is stale.
    display_generation: u64,
    frozen: Option<FrozenState>,
    started_at: Instant,
}

/// Proof that the caller reserved the slot. Carries what every later step is
/// checked against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ticket {
    pub session_id: String,
    pub generation: u64,
    pub source: PickSource,
    pub account_epoch: u64,
}

/// A consistent read of the live session for one operation.
#[derive(Debug, Clone)]
pub struct SessionSnapshot {
    pub ticket: Ticket,
    pub phase: Phase,
    pub display_generation: u64,
    pub frozen: FrozenState,
    pub started_at: Instant,
}

/// A confirmed selection, waiting to be taken by the main window.
#[derive(Debug, Clone)]
pub struct StoredResult {
    pub meta: ResultMeta,
    image: Option<EncodedImage>,
    created_at: Instant,
    account_epoch: u64,
}

/// What the main window reads first. The image follows in a second, binary
/// call so a 10 MiB PNG never goes through JSON.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultMeta {
    pub result_id: String,
    pub session_id: String,
    pub source: PickSource,
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub byte_length: usize,
    pub display_id: String,
    pub rect: PixelRect,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub element: Option<DesktopElementReference>,
    pub captured_at: i64,
}

/// How a cancel request landed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CancelOutcome {
    /// The session was live and is now gone.
    Cancelled(Ticket),
    /// Nothing to cancel: never existed, already finished or already
    /// cancelled. Not an error — `Esc` racing a confirm is ordinary.
    AlreadyEnded,
}

#[derive(Default)]
struct Inner {
    slot: Option<Slot>,
    results: HashMap<String, StoredResult>,
    next_generation: u64,
}

/// The slot and the results. Cheap to clone; all clones share state.
#[derive(Clone, Default)]
pub struct PickStore {
    inner: Arc<Mutex<Inner>>,
}

impl PickStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reserve the slot. `Busy` while another session is live — the caller
    /// cancels it explicitly first if replacing is what the user meant.
    pub fn begin(
        &self,
        source: PickSource,
        account_epoch: u64,
        now: Instant,
    ) -> Result<Ticket, PickError> {
        let mut inner = self.inner.lock();
        if inner.slot.is_some() {
            return Err(PickError::Busy);
        }
        inner.next_generation += 1;
        let ticket = Ticket {
            session_id: uuid::Uuid::new_v4().to_string(),
            generation: inner.next_generation,
            source,
            account_epoch,
        };
        inner.slot = Some(Slot {
            session_id: ticket.session_id.clone(),
            generation: ticket.generation,
            source,
            account_epoch,
            phase: Phase::Freezing,
            display_generation: 0,
            frozen: None,
            started_at: now,
        });
        Ok(ticket)
    }

    /// Attach the frozen display. Fails `Stale` when the session was
    /// cancelled while the capture ran.
    pub fn install(&self, ticket: &Ticket, frozen: FrozenState) -> Result<u64, PickError> {
        let mut inner = self.inner.lock();
        let slot = live_slot(&mut inner, &ticket.session_id, ticket.generation)?;
        if slot.phase != Phase::Freezing {
            return Err(PickError::Stale);
        }
        slot.phase = Phase::Selecting;
        slot.display_generation = 1;
        slot.frozen = Some(frozen);
        Ok(slot.display_generation)
    }

    /// Swap in a re-frozen display while selecting.
    pub fn replace_display(
        &self,
        session_id: &str,
        generation: u64,
        frozen: FrozenState,
    ) -> Result<u64, PickError> {
        let mut inner = self.inner.lock();
        let slot = live_slot(&mut inner, session_id, generation)?;
        if slot.phase != Phase::Selecting {
            return Err(PickError::Stale);
        }
        slot.display_generation += 1;
        slot.frozen = Some(frozen);
        Ok(slot.display_generation)
    }

    /// A consistent read of the live session.
    pub fn snapshot(&self, session_id: &str) -> Result<SessionSnapshot, PickError> {
        let inner = self.inner.lock();
        let slot = inner
            .slot
            .as_ref()
            .filter(|slot| slot.session_id == session_id)
            .ok_or(PickError::Stale)?;
        let frozen = slot.frozen.clone().ok_or(PickError::Stale)?;
        Ok(SessionSnapshot {
            ticket: Ticket {
                session_id: slot.session_id.clone(),
                generation: slot.generation,
                source: slot.source,
                account_epoch: slot.account_epoch,
            },
            phase: slot.phase,
            display_generation: slot.display_generation,
            frozen,
            started_at: slot.started_at,
        })
    }

    /// The live session's ticket, whatever its phase.
    pub fn current(&self) -> Option<Ticket> {
        let inner = self.inner.lock();
        inner.slot.as_ref().map(|slot| Ticket {
            session_id: slot.session_id.clone(),
            generation: slot.generation,
            source: slot.source,
            account_epoch: slot.account_epoch,
        })
    }

    /// Selecting → Confirming. Only one confirmation at a time: a double
    /// click on "Add" must not produce two results.
    pub fn begin_confirm(&self, session_id: &str) -> Result<SessionSnapshot, PickError> {
        {
            let mut inner = self.inner.lock();
            let slot = inner
                .slot
                .as_mut()
                .filter(|slot| slot.session_id == session_id)
                .ok_or(PickError::Stale)?;
            match slot.phase {
                Phase::Selecting => slot.phase = Phase::Confirming,
                Phase::Confirming => return Err(PickError::Busy),
                Phase::Freezing => return Err(PickError::Stale),
            }
        }
        self.snapshot(session_id)
    }

    /// Confirming → Selecting, after a recoverable refusal (`targetChanged`,
    /// a selection too small). The overlay stays up.
    pub fn abort_confirm(&self, session_id: &str, generation: u64) {
        let mut inner = self.inner.lock();
        if let Ok(slot) = live_slot(&mut inner, session_id, generation) {
            if slot.phase == Phase::Confirming {
                slot.phase = Phase::Selecting;
            }
        }
    }

    /// Store the result and free the slot in one step, so there is no moment
    /// where the session is gone but its result not yet takeable.
    #[allow(clippy::too_many_arguments)]
    pub fn finish(
        &self,
        ticket: &Ticket,
        image: EncodedImage,
        display_id: String,
        rect: PixelRect,
        element: Option<DesktopElementReference>,
        captured_at: i64,
        now: Instant,
    ) -> Result<ResultMeta, PickError> {
        let mut inner = self.inner.lock();
        let slot = live_slot(&mut inner, &ticket.session_id, ticket.generation)?;
        if slot.phase != Phase::Confirming {
            return Err(PickError::Stale);
        }
        let meta = ResultMeta {
            result_id: uuid::Uuid::new_v4().to_string(),
            session_id: ticket.session_id.clone(),
            source: ticket.source,
            mime: image.mime.to_string(),
            width: image.width,
            height: image.height,
            byte_length: image.bytes.len(),
            display_id,
            rect,
            element,
            captured_at,
        };
        inner.slot = None;
        inner.results.insert(
            meta.result_id.clone(),
            StoredResult {
                meta: meta.clone(),
                image: Some(image),
                created_at: now,
                account_epoch: ticket.account_epoch,
            },
        );
        Ok(meta)
    }

    /// Free the slot of a confirmed session that hands over no image.
    pub fn finish_without_result(&self, ticket: &Ticket) -> Result<(), PickError> {
        let mut inner = self.inner.lock();
        let slot = live_slot(&mut inner, &ticket.session_id, ticket.generation)?;
        if slot.phase != Phase::Confirming {
            return Err(PickError::Stale);
        }
        inner.slot = None;
        Ok(())
    }

    /// Store a result that bypassed the overlay (`Freezing` → done), used by
    /// system-managed selectors such as the Linux Wayland screenshot portal.
    /// Still enforces exact session id, generation, and account epoch so a
    /// late response after cancel or account switch is discarded.
    #[allow(clippy::too_many_arguments)]
    pub fn finish_direct(
        &self,
        ticket: &Ticket,
        image: EncodedImage,
        display_id: String,
        rect: PixelRect,
        captured_at: i64,
        now: Instant,
    ) -> Result<ResultMeta, PickError> {
        let mut inner = self.inner.lock();
        let slot = live_slot(&mut inner, &ticket.session_id, ticket.generation)?;
        if slot.phase != Phase::Freezing || slot.account_epoch != ticket.account_epoch {
            return Err(PickError::Stale);
        }
        let meta = ResultMeta {
            result_id: uuid::Uuid::new_v4().to_string(),
            session_id: ticket.session_id.clone(),
            source: ticket.source,
            mime: image.mime.to_string(),
            width: image.width,
            height: image.height,
            byte_length: image.bytes.len(),
            display_id,
            rect,
            element: None,
            captured_at,
        };
        inner.slot = None;
        inner.results.insert(
            meta.result_id.clone(),
            StoredResult {
                meta: meta.clone(),
                image: Some(image),
                created_at: now,
                account_epoch: ticket.account_epoch,
            },
        );
        Ok(meta)
    }

    /// Cancel by id. Idempotent.
    pub fn cancel(&self, session_id: &str) -> CancelOutcome {
        let mut inner = self.inner.lock();
        match inner.slot.as_ref() {
            Some(slot) if slot.session_id == session_id => {
                let slot = inner.slot.take().expect("checked above");
                CancelOutcome::Cancelled(Ticket {
                    session_id: slot.session_id,
                    generation: slot.generation,
                    source: slot.source,
                    account_epoch: slot.account_epoch,
                })
            }
            _ => CancelOutcome::AlreadyEnded,
        }
    }

    /// Cancel whatever is live. Used by the kill switch, an account change and
    /// shutdown — paths that do not know the session id.
    pub fn cancel_any(&self) -> Option<Ticket> {
        let mut inner = self.inner.lock();
        inner.slot.take().map(|slot| Ticket {
            session_id: slot.session_id,
            generation: slot.generation,
            source: slot.source,
            account_epoch: slot.account_epoch,
        })
    }

    /// Drop every untaken result. Account change, kill switch, shutdown.
    pub fn revoke_results(&self) -> usize {
        let mut inner = self.inner.lock();
        let count = inner.results.len();
        inner.results.clear();
        count
    }

    /// Read a result's metadata. The image stays until [`Self::take_image`].
    /// Expired results and results from another account read as `Stale`.
    pub fn result_meta(
        &self,
        result_id: &str,
        account_epoch: u64,
        now: Instant,
    ) -> Result<ResultMeta, PickError> {
        let mut inner = self.inner.lock();
        purge_expired(&mut inner, now);
        let stored = inner.results.get(result_id).ok_or(PickError::Stale)?;
        if stored.account_epoch != account_epoch {
            inner.results.remove(result_id);
            return Err(PickError::Stale);
        }
        Ok(stored.meta.clone())
    }

    /// Every result the main window has not taken yet and may still take,
    /// oldest first: what it reads once on mount in case it missed the
    /// notification. Results bound to another account are dropped.
    pub fn pending_results(&self, account_epoch: u64, now: Instant) -> Vec<ResultMeta> {
        let mut inner = self.inner.lock();
        purge_expired(&mut inner, now);
        inner
            .results
            .retain(|_, stored| stored.account_epoch == account_epoch);
        let mut pending: Vec<(Instant, ResultMeta)> = inner
            .results
            .values()
            .map(|stored| (stored.created_at, stored.meta.clone()))
            .collect();
        pending.sort_by_key(|(created_at, _)| *created_at);
        pending.into_iter().map(|(_, meta)| meta).collect()
    }

    /// Take the image. Once: the result is gone afterwards.
    pub fn take_image(
        &self,
        result_id: &str,
        account_epoch: u64,
        now: Instant,
    ) -> Result<EncodedImage, PickError> {
        let mut inner = self.inner.lock();
        purge_expired(&mut inner, now);
        let stored = inner.results.remove(result_id).ok_or(PickError::Stale)?;
        if stored.account_epoch != account_epoch {
            return Err(PickError::Stale);
        }
        stored.image.ok_or(PickError::Stale)
    }

    #[cfg(test)]
    fn result_count(&self) -> usize {
        self.inner.lock().results.len()
    }
}

fn live_slot<'a>(
    inner: &'a mut Inner,
    session_id: &str,
    generation: u64,
) -> Result<&'a mut Slot, PickError> {
    inner
        .slot
        .as_mut()
        .filter(|slot| slot.session_id == session_id && slot.generation == generation)
        .ok_or(PickError::Stale)
}

fn purge_expired(inner: &mut Inner, now: Instant) {
    inner
        .results
        .retain(|_, stored| now.saturating_duration_since(stored.created_at) < RESULT_TTL);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::types::Rect;

    fn frozen() -> FrozenState {
        let image = image::RgbaImage::new(4, 4);
        FrozenState {
            display: DisplayGeometry {
                id: "1".into(),
                desktop_bounds: Rect {
                    x: 0,
                    y: 0,
                    width: 4,
                    height: 4,
                },
                css_per_desktop_unit: 1.0,
                pixel_width: 4,
                pixel_height: 4,
            },
            windows: Vec::new(),
            frame: FrozenFrame::from_rgba(image),
            element_snap: false,
            frozen_at: Instant::now(),
        }
    }

    fn encoded() -> EncodedImage {
        EncodedImage {
            bytes: vec![1, 2, 3],
            mime: "image/png",
            width: 2,
            height: 2,
        }
    }

    fn rect() -> PixelRect {
        PixelRect {
            x: 0,
            y: 0,
            width: 2,
            height: 2,
        }
    }

    #[test]
    fn a_second_session_is_busy_until_the_first_ends() {
        let store = PickStore::new();
        let now = Instant::now();
        let first = store.begin(PickSource::Shortcut, 1, now).unwrap();
        assert_eq!(
            store.begin(PickSource::Composer, 1, now),
            Err(PickError::Busy)
        );
        assert!(matches!(
            store.cancel(&first.session_id),
            CancelOutcome::Cancelled(_)
        ));
        assert!(store.begin(PickSource::Composer, 1, now).is_ok());
    }

    #[test]
    fn a_freeze_that_finishes_after_cancel_is_discarded() {
        let store = PickStore::new();
        let ticket = store
            .begin(PickSource::Shortcut, 1, Instant::now())
            .unwrap();
        store.cancel(&ticket.session_id);
        assert_eq!(store.install(&ticket, frozen()), Err(PickError::Stale));
        assert!(store.current().is_none());
    }

    #[test]
    fn a_reused_session_id_with_an_old_generation_is_stale() {
        let store = PickStore::new();
        let ticket = store
            .begin(PickSource::Shortcut, 1, Instant::now())
            .unwrap();
        let forged = Ticket {
            generation: ticket.generation + 1,
            ..ticket.clone()
        };
        assert_eq!(store.install(&forged, frozen()), Err(PickError::Stale));
        assert!(store.install(&ticket, frozen()).is_ok());
    }

    #[test]
    fn confirm_is_single_flight_and_recoverable() {
        let store = PickStore::new();
        let ticket = store
            .begin(PickSource::Shortcut, 1, Instant::now())
            .unwrap();
        store.install(&ticket, frozen()).unwrap();
        let snapshot = store.begin_confirm(&ticket.session_id).unwrap();
        assert_eq!(snapshot.phase, Phase::Confirming);
        assert_eq!(
            store.begin_confirm(&ticket.session_id).unwrap_err(),
            PickError::Busy
        );
        store.abort_confirm(&ticket.session_id, ticket.generation);
        assert!(store.begin_confirm(&ticket.session_id).is_ok());
    }

    #[test]
    fn re_freezing_bumps_the_display_generation() {
        let store = PickStore::new();
        let ticket = store
            .begin(PickSource::Shortcut, 1, Instant::now())
            .unwrap();
        assert_eq!(store.install(&ticket, frozen()).unwrap(), 1);
        assert_eq!(
            store
                .replace_display(&ticket.session_id, ticket.generation, frozen())
                .unwrap(),
            2
        );
        store.begin_confirm(&ticket.session_id).unwrap();
        // No re-freeze while a confirmation is running.
        assert_eq!(
            store.replace_display(&ticket.session_id, ticket.generation, frozen()),
            Err(PickError::Stale)
        );
    }

    #[test]
    fn finish_frees_the_slot_and_stores_a_take_once_result() {
        let store = PickStore::new();
        let now = Instant::now();
        let ticket = store.begin(PickSource::Composer, 7, now).unwrap();
        store.install(&ticket, frozen()).unwrap();
        store.begin_confirm(&ticket.session_id).unwrap();
        let meta = store
            .finish(&ticket, encoded(), "1".into(), rect(), None, 42, now)
            .unwrap();
        assert!(store.current().is_none());
        assert_eq!(meta.byte_length, 3);
        assert_eq!(meta.source, PickSource::Composer);
        assert_eq!(store.result_meta(&meta.result_id, 7, now).unwrap(), meta);
        assert_eq!(
            store.take_image(&meta.result_id, 7, now).unwrap(),
            encoded()
        );
        assert_eq!(
            store.take_image(&meta.result_id, 7, now),
            Err(PickError::Stale)
        );
    }

    #[test]
    fn finish_after_cancel_produces_nothing() {
        let store = PickStore::new();
        let now = Instant::now();
        let ticket = store.begin(PickSource::Composer, 1, now).unwrap();
        store.install(&ticket, frozen()).unwrap();
        store.begin_confirm(&ticket.session_id).unwrap();
        store.cancel(&ticket.session_id);
        assert_eq!(
            store.finish(&ticket, encoded(), "1".into(), rect(), None, 0, now),
            Err(PickError::Stale)
        );
        assert_eq!(store.result_count(), 0);
    }

    #[test]
    fn results_are_bound_to_the_account_and_expire() {
        let store = PickStore::new();
        let now = Instant::now();
        let ticket = store.begin(PickSource::Composer, 1, now).unwrap();
        store.install(&ticket, frozen()).unwrap();
        store.begin_confirm(&ticket.session_id).unwrap();
        let meta = store
            .finish(&ticket, encoded(), "1".into(), rect(), None, 0, now)
            .unwrap();
        // Another account cannot read it, and the attempt destroys it.
        assert_eq!(
            store.result_meta(&meta.result_id, 2, now),
            Err(PickError::Stale)
        );
        assert_eq!(
            store.result_meta(&meta.result_id, 1, now),
            Err(PickError::Stale)
        );

        let ticket = store.begin(PickSource::Composer, 1, now).unwrap();
        store.install(&ticket, frozen()).unwrap();
        store.begin_confirm(&ticket.session_id).unwrap();
        let meta = store
            .finish(&ticket, encoded(), "1".into(), rect(), None, 0, now)
            .unwrap();
        let later = now + RESULT_TTL + Duration::from_secs(1);
        assert_eq!(
            store.result_meta(&meta.result_id, 1, later),
            Err(PickError::Stale)
        );
    }

    #[test]
    fn pending_results_list_untaken_results_for_this_account_only() {
        let store = PickStore::new();
        let now = Instant::now();
        let mut ids = Vec::new();
        for offset in 0..2 {
            let ticket = store.begin(PickSource::Shortcut, 1, now).unwrap();
            store.install(&ticket, frozen()).unwrap();
            store.begin_confirm(&ticket.session_id).unwrap();
            let at = now + Duration::from_millis(offset);
            ids.push(
                store
                    .finish(&ticket, encoded(), "1".into(), rect(), None, 0, at)
                    .unwrap()
                    .result_id,
            );
        }
        let pending: Vec<_> = store
            .pending_results(1, now)
            .into_iter()
            .map(|meta| meta.result_id)
            .collect();
        assert_eq!(pending, ids);

        store.take_image(&ids[0], 1, now).unwrap();
        assert_eq!(store.pending_results(1, now).len(), 1);
        // Another account sees nothing, and the look destroys them.
        assert!(store.pending_results(2, now).is_empty());
        assert!(store.pending_results(1, now).is_empty());
    }

    #[test]
    fn cancel_is_idempotent_and_revoke_clears_results() {
        let store = PickStore::new();
        let now = Instant::now();
        assert_eq!(store.cancel("nope"), CancelOutcome::AlreadyEnded);
        let ticket = store.begin(PickSource::Shortcut, 1, now).unwrap();
        assert!(matches!(
            store.cancel(&ticket.session_id),
            CancelOutcome::Cancelled(_)
        ));
        assert_eq!(
            store.cancel(&ticket.session_id),
            CancelOutcome::AlreadyEnded
        );

        let ticket = store.begin(PickSource::Shortcut, 1, now).unwrap();
        store.install(&ticket, frozen()).unwrap();
        store.begin_confirm(&ticket.session_id).unwrap();
        store
            .finish(&ticket, encoded(), "1".into(), rect(), None, 0, now)
            .unwrap();
        assert_eq!(store.revoke_results(), 1);
        assert!(store.cancel_any().is_none());
    }

    #[test]
    fn finish_direct_stores_a_portal_result_and_rejects_cancelled_tickets() {
        let store = PickStore::new();
        let now = Instant::now();
        let ticket = store.begin(PickSource::Composer, 7, now).unwrap();
        let meta = store
            .finish_direct(
                &ticket,
                encoded(),
                "wayland-portal".into(),
                rect(),
                1234,
                now,
            )
            .unwrap();
        assert!(store.current().is_none());
        assert_eq!(meta.display_id, "wayland-portal");
        assert!(meta.element.is_none());
        assert_eq!(store.result_meta(&meta.result_id, 7, now).unwrap(), meta);
        assert_eq!(
            store.take_image(&meta.result_id, 7, now).unwrap(),
            encoded()
        );

        // A session cancelled while the portal was open cannot deliver late.
        let cancelled = store.begin(PickSource::Shortcut, 7, now).unwrap();
        store.cancel(&cancelled.session_id);
        assert_eq!(
            store.finish_direct(
                &cancelled,
                encoded(),
                "wayland-portal".into(),
                rect(),
                1235,
                now,
            ),
            Err(PickError::Stale)
        );
    }
}
