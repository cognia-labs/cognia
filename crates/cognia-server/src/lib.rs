//! The headless Host's own modules (ADR-0196).
//!
//! Everything else `cognia-server` runs lives in the companion crates; these
//! exist only for this binary: [`brain`] supervises the Node brain
//! (`cognia-agent serve`), [`recovery_admin`] is its out-of-band recovery
//! entry, and [`tenant_lease`] keeps one server per tenant-owned data volume.

pub mod brain;
/// A production deployment starts only on digest-pinned images.
pub mod deployment_images;
pub mod host_launch;
/// `cognia-server recovery` and the server's recovery socket (ADR-0260 §7).
pub mod recovery_admin;
pub mod tenant_lease;

/// P5 server-only person lifecycle; companion owns the dispatch boundary.
pub mod persons;
