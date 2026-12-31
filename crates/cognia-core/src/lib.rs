//! Foundation utilities shared across cognia subsystem crates (ADR-0067).
//!
//! Each module was extracted so subsystem crates can depend on it without an
//! upward edge into `app_lib`; `app_lib` re-aliases every one of them
//! (`pub use cognia_core::fs_atomic`, …) so existing `crate::fs_atomic::…`
//! call sites — in fleet, ccswitch, automation and the top-level modules —
//! are unchanged.
//!
//! Nothing here may take a `tauri` dependency: eight crates link `cognia-core`,
//! several of them deliberately headless.

#[cfg(feature = "bounded-lines")]
pub mod bounded_lines;
pub mod command_error;
#[cfg(feature = "deployment")]
pub mod deployment;
pub mod fs_atomic;
pub mod home;
pub mod host_runtime;
pub mod installed;
pub mod node_runtime;
pub mod plain_path;
#[cfg(feature = "process-group")]
pub mod process_group;
pub mod process_probe;
pub mod process_starts;
#[cfg(feature = "rt")]
pub mod rt;
pub mod sandbox_home;
#[cfg(feature = "signal")]
pub mod shutdown_signal;
#[cfg(feature = "sqlite")]
pub mod sqlite;
#[cfg(feature = "stderr-log")]
pub mod stderr_log;
pub mod supervision_backoff;
pub mod workspace_env;
