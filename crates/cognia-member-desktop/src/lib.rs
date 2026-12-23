//! Member desktops on the organization's own Host (ADR-0276).
//!
//! - [`engine`] provisions, freezes, connects to and releases a desktop;
//! - [`journal`] remembers which disk is whose and what each desktop used;
//! - [`idle`] decides when an unused desktop is paused and shut down;
//! - [`port`] reaches the desktop Docker proxy, the volume service and the
//!   desktop gateway.
//!
//! Two rules hold throughout. What exists is read from Docker and the volume
//! service, never from the journal. And nothing is reported stopped, removed or
//! closed because a request to do so was answered: it is looked at afterwards.
//!
//! Who may have a desktop, and what it counts against, is not decided here.

#[cfg(unix)]
pub mod engine;
pub mod idle;
#[cfg(unix)]
pub mod journal;
#[cfg(unix)]
pub mod port;
