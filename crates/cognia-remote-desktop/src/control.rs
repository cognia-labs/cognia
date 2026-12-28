//! In-memory principal-bound leases and single-use frame proofs.
//! Callers own authorization, target identity, quiescence and error mapping.
use crate::sketch::{self, FrameSketch};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const LEASE_MS: i64 = 15_000;
pub const FRAME_MS: i64 = 5_000;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlLease {
    pub token: String,
    pub fence: u64,
    pub expires_at: i64,
}

#[derive(Clone, Debug)]
pub struct Lease {
    pub dto: ControlLease,
    pub principal: String,
    pub deadline: Instant,
    pub epoch: u64,
}

#[derive(Clone, Debug)]
pub struct Frame {
    pub id: String,
    pub fence: u64,
    pub deadline: Instant,
    pub shown: Arc<FrameSketch>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameProof {
    pub frame_id: String,
    pub fence: u64,
    pub expires_at: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ControlError {
    LeaseExpired,
    StaleFrame,
    ObserverLimit,
    FrameLimit,
    /// Control changed hands or an input went out while the frame was captured.
    Overtaken,
}

pub struct ControlStatus<'a> {
    pub fence: u64,
    pub lease: Option<&'a Lease>,
}

/// Unexpired proofs one principal may hold. At 1 Hz polling a five-second
/// window needs at most six, so eight covers one viewer per principal.
pub const FRAMES_PER_PRINCIPAL: usize = 8;

pub struct ControlLeaseCore {
    pub lease: Option<Lease>,
    pub frames: BTreeMap<String, Vec<Frame>>,
    pub fence: u64,
    pub revoked: Arc<AtomicU64>,
    revision: u64,
    frames_per_principal: usize,
}

impl Default for ControlLeaseCore {
    fn default() -> Self {
        Self::with_frame_limit(FRAMES_PER_PRINCIPAL)
    }
}

impl ControlLeaseCore {
    /// A Host whose several viewers share one principal (the client-local
    /// desktop owner) raises the per-principal cap instead of letting one
    /// viewer's polling refuse another's.
    pub fn with_frame_limit(frames_per_principal: usize) -> Self {
        Self {
            lease: None,
            frames: BTreeMap::new(),
            fence: 0,
            revoked: Arc::new(AtomicU64::new(0)),
            revision: 0,
            frames_per_principal: frames_per_principal.max(1),
        }
    }

    pub fn invalidate(&mut self) {
        self.fence = self.fence.saturating_add(1);
        self.lease = None;
        self.discard_frames();
    }

    /// End every outstanding proof, also those of captures still on their way.
    pub fn discard_frames(&mut self) {
        self.frames.clear();
        self.revision += 1;
    }

    /// Read this before a capture and hand it to [`Self::register_frame`], so
    /// that the desktop need not be held while the picture is taken.
    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// Return the invalidated lease so the Host can audit observed expiry.
    pub fn expire(&mut self) -> Option<Lease> {
        if self.lease.as_ref().is_some_and(|lease| {
            Instant::now() >= lease.deadline || self.revoked.load(Ordering::SeqCst) != lease.epoch
        }) {
            let expired = self.lease.take();
            self.invalidate();
            expired
        } else {
            None
        }
    }

    /// `ttl_cap` is the resource's absolute wall-clock deadline in milliseconds.
    pub fn issue(&mut self, principal: &str, now: i64, ttl_cap: i64) -> ControlLease {
        self.invalidate();
        let ttl = LEASE_MS.min(ttl_cap.saturating_sub(now)).max(0);
        let dto = ControlLease {
            token: Uuid::new_v4().to_string(),
            fence: self.fence,
            expires_at: now.saturating_add(ttl),
        };
        self.lease = Some(Lease {
            dto: dto.clone(),
            principal: principal.into(),
            deadline: Instant::now() + Duration::from_millis(ttl as u64),
            epoch: self.revoked.load(Ordering::SeqCst),
        });
        dto
    }

    pub fn require_lease(
        &mut self,
        principal: &str,
        token: &str,
        fence: u64,
    ) -> Result<(), ControlError> {
        self.expire();
        if self.lease.as_ref().is_some_and(|lease| {
            lease.principal == principal
                && crate::bridge::constant_time_eq(lease.dto.token.as_bytes(), token.as_bytes())
                && lease.dto.fence == fence
                && self.fence == fence
        }) {
            Ok(())
        } else {
            Err(ControlError::LeaseExpired)
        }
    }

    pub fn renew(
        &mut self,
        principal: &str,
        token: &str,
        fence: u64,
        now: i64,
        ttl_cap: i64,
    ) -> Result<ControlLease, ControlError> {
        self.require_lease(principal, token, fence)?;
        let ttl = LEASE_MS.min(ttl_cap.saturating_sub(now)).max(0);
        let lease = self.lease.as_mut().expect("validated lease");
        lease.deadline = Instant::now() + Duration::from_millis(ttl as u64);
        lease.dto.expires_at = now.saturating_add(ttl);
        Ok(lease.dto.clone())
    }

    /// `since` is the revision at which the capture began.
    pub fn register_frame(
        &mut self,
        principal: &str,
        now: i64,
        ttl_cap: i64,
        shown: Arc<FrameSketch>,
        since: u64,
    ) -> Result<FrameProof, ControlError> {
        if since != self.revision {
            return Err(ControlError::Overtaken);
        }
        self.frames.retain(|_, frames| {
            frames.retain(|frame| Instant::now() < frame.deadline);
            !frames.is_empty()
        });
        if self.frames.len() >= 32 && !self.frames.contains_key(principal) {
            return Err(ControlError::ObserverLimit);
        }
        let frames = self.frames.entry(principal.into()).or_default();
        // Keep visible prior frames until expiry. Excess polling must not evict them.
        if frames.len() >= self.frames_per_principal {
            return Err(ControlError::FrameLimit);
        }
        let ttl = FRAME_MS.min(ttl_cap.saturating_sub(now)).max(0);
        let frame_id = Uuid::new_v4().to_string();
        frames.push(Frame {
            id: frame_id.clone(),
            fence: self.fence,
            deadline: Instant::now() + Duration::from_millis(ttl as u64),
            shown,
        });
        Ok(FrameProof {
            frame_id,
            fence: self.fence,
            expires_at: now.saturating_add(ttl),
        })
    }

    /// Inspect before validation; invalid input must not consume a valid proof.
    pub fn frame(
        &self,
        principal: &str,
        frame_id: &str,
        fence: u64,
    ) -> Result<&Frame, ControlError> {
        self.frames
            .get(principal)
            .and_then(|frames| {
                frames.iter().find(|frame| {
                    frame.id == frame_id
                        && frame.fence == fence
                        && self.fence == fence
                        && Instant::now() < frame.deadline
                })
            })
            .ok_or(ControlError::StaleFrame)
    }

    pub fn newest_frame(&self, principal: &str) -> Option<&Frame> {
        self.frames.get(principal)?.last()
    }

    /// Whether the places an input aims at in `frame` look the same in
    /// `current`. Ask before [`Self::take_frame`], which forgets the frames.
    pub fn still_aims(
        &self,
        principal: &str,
        frame: &Frame,
        current: &FrameSketch,
        targets: &[(i32, i32)],
    ) -> bool {
        let frames = self.frames.get(principal).map_or(&[][..], Vec::as_slice);
        let at = frames
            .iter()
            .position(|known| known.id == frame.id)
            .unwrap_or(0);
        let earlier: Vec<&FrameSketch> = frames[at.saturating_sub(sketch::MOVING_LOOKS)..at]
            .iter()
            .map(|frame| &*frame.shown)
            .collect();
        sketch::still_aims(&earlier, &frame.shown, current, targets)
    }

    /// Every mutation consumes all outstanding proofs, even if its outcome is uncertain.
    pub fn take_frame(
        &mut self,
        principal: &str,
        frame_id: &str,
        fence: u64,
    ) -> Result<Frame, ControlError> {
        let frame = self.frame(principal, frame_id, fence)?.clone();
        self.discard_frames();
        Ok(frame)
    }

    pub fn status(&self) -> ControlStatus<'_> {
        ControlStatus {
            fence: self.fence,
            lease: self.lease.as_ref().filter(|lease| {
                Instant::now() < lease.deadline
                    && self.revoked.load(Ordering::SeqCst) == lease.epoch
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown() -> Arc<FrameSketch> {
        Arc::new(FrameSketch::new(100, 80, 3, &[0; 24000]))
    }
    fn register(core: &mut ControlLeaseCore, principal: &str) -> Result<FrameProof, ControlError> {
        let since = core.revision();
        core.register_frame(principal, 1000, 60000, shown(), since)
    }

    #[test]
    fn leases_bind_principal_token_fence_epoch_and_expire() {
        let mut core = ControlLeaseCore::default();
        let lease = core.issue("human", 1000, 60000);
        assert_eq!(lease.expires_at, 16000);
        assert_eq!(
            core.require_lease("other", &lease.token, lease.fence),
            Err(ControlError::LeaseExpired)
        );
        assert_eq!(
            core.require_lease("human", "wrong", lease.fence),
            Err(ControlError::LeaseExpired)
        );
        assert_eq!(
            core.require_lease("human", &lease.token, lease.fence + 1),
            Err(ControlError::LeaseExpired)
        );
        core.revoked.fetch_add(1, Ordering::SeqCst);
        assert!(core.status().lease.is_none());
        assert_eq!(core.expire().unwrap().principal, "human");
        assert!(core.fence > lease.fence);
        assert_eq!(
            core.require_lease("human", &lease.token, lease.fence),
            Err(ControlError::LeaseExpired)
        );
        core.issue("human", 1000, 2000);
        core.lease.as_mut().unwrap().deadline = Instant::now();
        assert!(core.expire().is_some());
        assert!(core.expire().is_none());
    }

    #[test]
    fn renewal_caps_lifetime_without_extending_or_consuming_frame() {
        let mut core = ControlLeaseCore::default();
        let lease = core.issue("human", 1000, 2000);
        assert_eq!(lease.expires_at, 2000);
        let proof = register(&mut core, "human").unwrap();
        assert_eq!(proof.expires_at, 6000);
        let deadline = core
            .frame("human", &proof.frame_id, proof.fence)
            .unwrap()
            .deadline;
        let renewed = core
            .renew("human", &lease.token, lease.fence, 1500, 3000)
            .unwrap();
        assert_eq!(renewed.expires_at, 3000);
        assert_eq!(renewed.token, lease.token);
        assert_eq!(renewed.fence, lease.fence);
        assert_eq!(
            core.frame("human", &proof.frame_id, proof.fence)
                .unwrap()
                .deadline,
            deadline
        );
        core.issue("human", 4000, 3000);
        assert!(core.expire().is_some());
    }

    #[test]
    fn frames_are_principal_and_fence_bound_and_single_use_globally() {
        let mut core = ControlLeaseCore::default();
        let proof = register(&mut core, "human").unwrap();
        let other = register(&mut core, "other").unwrap();
        assert!(core.frame("other", &proof.frame_id, proof.fence).is_err());
        assert!(core
            .frame("human", &proof.frame_id, proof.fence + 1)
            .is_err());
        assert_eq!(
            core.take_frame("human", &proof.frame_id, proof.fence)
                .unwrap()
                .shown
                .dimensions(),
            (100, 80)
        );
        assert!(core
            .take_frame("human", &proof.frame_id, proof.fence)
            .is_err());
        assert!(core.frame("other", &other.frame_id, other.fence).is_err());
        let proof = register(&mut core, "human").unwrap();
        core.invalidate();
        assert!(core.frame("human", &proof.frame_id, proof.fence).is_err());
    }

    #[test]
    fn a_capture_overtaken_by_an_input_or_a_handover_authorizes_nothing() {
        let mut core = ControlLeaseCore::default();
        let began = core.revision();
        let proof = core
            .register_frame("human", 1000, 60000, shown(), began)
            .unwrap();
        core.take_frame("human", &proof.frame_id, proof.fence)
            .unwrap();
        assert_eq!(
            core.register_frame("human", 1000, 60000, shown(), began)
                .unwrap_err(),
            ControlError::Overtaken
        );
        let began = core.revision();
        core.issue("human", 1000, 60000);
        assert_eq!(
            core.register_frame("human", 1000, 60000, shown(), began)
                .unwrap_err(),
            ControlError::Overtaken
        );
        assert!(core.frames.is_empty());
    }

    #[test]
    fn the_frames_before_the_one_aimed_at_tell_a_moving_place_from_a_new_one() {
        let grey = |grey| Arc::new(FrameSketch::new(100, 80, 3, &[grey; 24000]));
        let mut core = ControlLeaseCore::default();
        let mut look = |shown: &Arc<FrameSketch>| {
            let since = core.revision();
            let proof = core
                .register_frame("human", 1000, 60000, shown.clone(), since)
                .unwrap();
            core.frame("human", &proof.frame_id, proof.fence)
                .unwrap()
                .clone()
        };
        let still = [look(&grey(0)), look(&grey(0)), look(&grey(0))];
        let video = [look(&grey(60)), look(&grey(120))];
        let target = [(50, 40)];
        assert!(core.still_aims("human", &still[2], &grey(0), &target));
        assert!(!core.still_aims("human", &still[2], &grey(200), &target));
        // One change may be a dialog that opened, two in a row are a video.
        assert!(!core.still_aims("human", &video[0], &grey(200), &target));
        assert!(core.still_aims("human", &video[1], &grey(200), &target));
    }

    #[test]
    fn a_raised_frame_cap_admits_several_viewers_of_one_principal() {
        let mut core = ControlLeaseCore::with_frame_limit(16);
        for _ in 0..16 {
            register(&mut core, "local-owner").unwrap();
        }
        assert_eq!(
            register(&mut core, "local-owner").unwrap_err(),
            ControlError::FrameLimit
        );
        let mut floor = ControlLeaseCore::with_frame_limit(0);
        register(&mut floor, "p").unwrap();
        assert_eq!(
            register(&mut floor, "p").unwrap_err(),
            ControlError::FrameLimit
        );
        assert_eq!(
            ControlLeaseCore::default().frames_per_principal,
            FRAMES_PER_PRINCIPAL
        );
    }

    #[test]
    fn frame_limits_preserve_existing_proofs_and_expired_slots_are_reused() {
        let mut core = ControlLeaseCore::default();
        for n in 0..32 {
            register(&mut core, &n.to_string()).unwrap();
        }
        assert!(matches!(
            register(&mut core, "excess"),
            Err(ControlError::ObserverLimit)
        ));
        for _ in 1..8 {
            register(&mut core, "0").unwrap();
        }
        let oldest = core.frames["0"][0].id.clone();
        assert!(matches!(
            register(&mut core, "0"),
            Err(ControlError::FrameLimit)
        ));
        assert!(core.frame("0", &oldest, core.fence).is_ok());
        for frame in core.frames.get_mut("0").unwrap() {
            frame.deadline = Instant::now();
        }
        assert!(core.frame("0", &oldest, core.fence).is_err());
        register(&mut core, "excess").unwrap();
        assert_eq!(core.frames.len(), 32);
        assert!(!core.frames.contains_key("0"));
    }
}
