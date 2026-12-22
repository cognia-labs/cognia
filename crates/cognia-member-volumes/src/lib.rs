//! Encrypted member volumes (ADR-0276 §5).
//!
//! Each member desktop keeps its files on one LUKS volume of fixed size. This
//! crate is the root service that owns those volumes:
//!
//! - [`journal`] records what each volume is and seals its key under the Host's
//!   master key;
//! - [`disk`] runs the few system tools a volume needs;
//! - [`service`] creates, opens, closes and destroys, one operation at a time,
//!   and finishes what a crash interrupted;
//! - [`socket`] serves it to `cognia-server`, which may name a volume and
//!   nothing else;
//! - [`config`] reads the operator's configuration.
//!
//! Whether a volume is open is never recorded. It is read from the system, so
//! a restart of this service or of the Host cannot leave a wrong answer.

pub mod config;
pub mod disk;
pub mod journal;
pub mod service;
#[cfg(unix)]
pub mod socket;
