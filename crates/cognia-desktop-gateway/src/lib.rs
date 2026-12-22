//! The member desktop gateway (ADR-0276 §6).
//!
//! Each member desktop sits on its own isolated Docker network, and this
//! process is the only other thing on it:
//!
//! - [`outbound`] is an HTTPS proxy for the desktops. It admits the domains the
//!   organization allows and refuses a name whose address is not public;
//! - [`control`] is a Unix socket for `cognia-server`: change the domains, read
//!   what was decided, and reach a desktop's screen;
//! - [`domains`] keeps the allowed domains and [`ledger`] what was decided;
//! - [`config`] reads the operator's configuration.
//!
//! The gateway starts with no allowed domain, so a new Host's desktops have no
//! internet until an administrator says otherwise.

pub mod config;
#[cfg(unix)]
pub mod control;
pub mod domains;
pub mod ledger;
pub mod outbound;
