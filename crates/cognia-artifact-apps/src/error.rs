//! Typed refusals. Each variant has a stable `artifact_app_*` code; the Tauri
//! commands answer with the code alone, and the main window maps it to a
//! message through i18n. An entry-crate failure keeps its own
//! `desktop_entries_*` code. The `Display` text is for logs only.

use cognia_desktop_entries::EntryError;

pub type Result<T> = std::result::Result<T, ArtifactAppError>;

#[derive(Debug, thiserror::Error)]
pub enum ArtifactAppError {
    /// The calling window may not use this command: not the main window, or
    /// not an app window holding a live lease.
    #[error("this window may not call the command")]
    ForbiddenCaller,
    #[error("install id must be a lowercase hyphenated UUID")]
    InvalidInstallId,
    #[error("invalid request: {0}")]
    InvalidRequest(&'static str),
    /// No account is unlocked, so nothing can be created or launched.
    #[error("no account is unlocked")]
    AccountLocked,
    /// The request names another account than the unlocked one.
    #[error("the request names another account than the unlocked one")]
    AccountMismatch,
    /// The entry's receipt belongs to another account.
    #[error("the entry belongs to another account")]
    EntryOtherAccount,
    /// No receipt exists for the install: the entry was never created here.
    #[error("no entry is known for this install")]
    EntryUnknown,
    /// The install is being removed or was removed; it never launches again.
    #[error("the install is removed or being removed")]
    InstallRevoked,
    #[error("the account already has {limit} installs")]
    InstallLimit { limit: usize },
    #[error("{limit} app windows are already open")]
    WindowLimit { limit: usize },
    #[error("{limit} launches are already waiting")]
    LaunchQueueFull { limit: usize },
    /// `launch_respond` names a launch that is not waiting for an answer
    /// (answered, expired, or asked under another account session).
    #[error("no launch is waiting for this answer")]
    UnknownLaunch,
    /// `host_respond` names a request no lease is waiting for.
    #[error("no storage request is waiting for this answer")]
    UnknownHostRequest,
    /// The main window's storage answer does not have the protocol's shape.
    #[error("invalid storage response: {0}")]
    InvalidResponse(&'static str),
    /// The shell asked for its bootstrap a second time; a reloaded shell is
    /// relaunched, never handed the launch materials again.
    #[error("the launch bootstrap was already taken")]
    BootstrapConsumed,
    /// `shell_ready` before `shell_bootstrap`.
    #[error("the shell has not bootstrapped")]
    NotBootstrapped,
    /// This build has no managed entries on this platform, or the locator
    /// is not attached yet.
    #[error("artifact app entries are not available: {0}")]
    Unavailable(&'static str),
    /// The host could not build the app window for a granted lease.
    #[error("the app window could not be opened: {0}")]
    WindowFailed(String),
    #[error(transparent)]
    Entries(#[from] EntryError),
    /// A blocking worker or the host failed in a way the request cannot fix.
    #[error("internal failure: {0}")]
    Internal(String),
}

impl ArtifactAppError {
    /// The stable code a caller maps to a message. Never changes for a variant.
    pub fn code(&self) -> &'static str {
        match self {
            Self::ForbiddenCaller => "artifact_app_forbidden_caller",
            Self::InvalidInstallId => "artifact_app_invalid_install_id",
            Self::InvalidRequest(_) => "artifact_app_invalid_request",
            Self::AccountLocked => "artifact_app_account_locked",
            Self::AccountMismatch => "artifact_app_account_mismatch",
            Self::EntryOtherAccount => "artifact_app_entry_other_account",
            Self::EntryUnknown => "artifact_app_entry_unknown",
            Self::InstallRevoked => "artifact_app_install_revoked",
            Self::InstallLimit { .. } => "artifact_app_install_limit",
            Self::WindowLimit { .. } => "artifact_app_window_limit",
            Self::LaunchQueueFull { .. } => "artifact_app_launch_queue_full",
            Self::UnknownLaunch => "artifact_app_unknown_launch",
            Self::UnknownHostRequest => "artifact_app_unknown_host_request",
            Self::InvalidResponse(_) => "artifact_app_invalid_response",
            Self::BootstrapConsumed => "artifact_app_bootstrap_consumed",
            Self::NotBootstrapped => "artifact_app_not_bootstrapped",
            Self::Unavailable(_) => "artifact_app_unavailable",
            Self::WindowFailed(_) => "artifact_app_window_failed",
            Self::Entries(error) => error.code(),
            Self::Internal(_) => "artifact_app_internal",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_stable_and_prefixed() {
        let samples = [
            ArtifactAppError::ForbiddenCaller,
            ArtifactAppError::WindowLimit { limit: 4 },
            ArtifactAppError::LaunchQueueFull { limit: 16 },
            ArtifactAppError::InstallLimit { limit: 20 },
            ArtifactAppError::BootstrapConsumed,
        ];
        let codes: Vec<_> = samples.iter().map(ArtifactAppError::code).collect();
        assert_eq!(
            codes,
            [
                "artifact_app_forbidden_caller",
                "artifact_app_window_limit",
                "artifact_app_launch_queue_full",
                "artifact_app_install_limit",
                "artifact_app_bootstrap_consumed",
            ]
        );
        assert_eq!(samples[1].to_string(), "4 app windows are already open");
    }

    #[test]
    fn entry_failures_keep_their_own_code() {
        let error = ArtifactAppError::from(EntryError::InvalidEntryId);
        assert_eq!(error.code(), "desktop_entries_invalid_entry_id");
    }
}
