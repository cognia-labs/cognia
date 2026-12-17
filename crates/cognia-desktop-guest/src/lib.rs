//! Shared, platform-independent source proof for Host preparation and guest
//! promotion. This library has no process-launch or provider authority.

/// Canonical SHA-256 source-tree proof builder and path validator.
pub mod source_tree;

/// Kernel namespace, credential, network, and descriptor boundary observation schemas.
pub mod observation;

/// Root-collected sandbox confinement qualification report types and validators.
pub mod qualification;

// Exercise portable framing/dirfd policies on macOS without exposing an
// unconfined production execution API from the shared proof library.
#[cfg(all(test, target_os = "macos"))]
mod operations;

/// Versioned Darwin VM guest framing, driver identity verification, and workspace packing.
pub mod lume;
