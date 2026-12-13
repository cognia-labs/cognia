//! Signing a staged entry. The spike measured that an ad-hoc signature is not
//! needed to launch (docs/evidence/2026-12-13-artifact-app-macos-shim-spike.md
//! O11, decision D2), but it costs 13–35 ms and keeps `codesign --verify`
//! usable as an integrity check, so every build is signed once, before it is
//! published. A failure is recorded in the receipt and never fails the
//! operation: the entry still launches.

use std::path::Path;

use serde::{Deserialize, Serialize};

/// What signing a build did, as recorded in the receipt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SigningOutcome {
    Signed,
    Failed { detail: String },
}

/// Signs a complete staged entry in place. Injectable so tests and other
/// platforms can supply their own; the macOS default is [`CodesignSigner`].
pub trait Signer: Send + Sync {
    /// Sign the entry at `entry`. `Err` carries a short reason for the
    /// receipt; it never aborts the build.
    fn sign(&self, entry: &Path) -> Result<(), String>;
}

/// Runs a signer and turns its answer into the recorded outcome.
pub(crate) fn sign_entry(signer: &dyn Signer, entry: &Path) -> SigningOutcome {
    match signer.sign(entry) {
        Ok(()) => SigningOutcome::Signed,
        Err(reason) => {
            let detail = crate::error::bounded_detail(&reason);
            log::warn!(
                "desktop entries: signing {} failed: {detail}",
                entry.display()
            );
            SigningOutcome::Failed { detail }
        }
    }
}

/// `/usr/bin/codesign -s - --force <entry>`: an ad-hoc signature over the
/// whole bundle, replacing the linker's signature on the copied launcher.
#[cfg(target_os = "macos")]
#[derive(Clone, Debug)]
pub struct CodesignSigner {
    program: std::path::PathBuf,
    timeout: std::time::Duration,
}

#[cfg(target_os = "macos")]
impl Default for CodesignSigner {
    fn default() -> Self {
        Self {
            program: std::path::PathBuf::from("/usr/bin/codesign"),
            // The spike measured tens of milliseconds; the deadline only
            // bounds a codesign stuck behind a busy security daemon, so the
            // manager's lock is never held forever.
            timeout: std::time::Duration::from_secs(30),
        }
    }
}

#[cfg(target_os = "macos")]
impl Signer for CodesignSigner {
    fn sign(&self, entry: &Path) -> Result<(), String> {
        use std::process::Stdio;
        let mut command = cognia_core::process_probe::background_command(&self.program);
        command
            .args(["-s", "-", "--force"])
            .arg(entry)
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let output = cognia_core::process_probe::run_probe(command, self.timeout)
            .map_err(|error| format!("codesign {error}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!(
                "codesign exited with {}: {}",
                output.status,
                String::from_utf8_lossy(&output.stderr)
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Answer(Result<(), String>);

    impl Signer for Answer {
        fn sign(&self, _entry: &Path) -> Result<(), String> {
            self.0.clone()
        }
    }

    #[test]
    fn failures_are_recorded_with_a_bounded_detail() {
        assert_eq!(
            sign_entry(&Answer(Ok(())), Path::new("/x.app")),
            SigningOutcome::Signed
        );
        let failed = sign_entry(
            &Answer(Err(format!("busy\n{}", "y".repeat(400)))),
            Path::new("/x.app"),
        );
        let SigningOutcome::Failed { detail } = failed else {
            panic!("expected a failure");
        };
        assert!(detail.starts_with("busy y"));
        assert_eq!(detail.chars().count(), 301);
    }

    #[test]
    fn outcomes_serialize_with_a_status_tag() {
        assert_eq!(
            serde_json::to_string(&SigningOutcome::Signed).unwrap(),
            r#"{"status":"signed"}"#
        );
        assert_eq!(
            serde_json::to_string(&SigningOutcome::Failed { detail: "x".into() }).unwrap(),
            r#"{"status":"failed","detail":"x"}"#
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn codesign_failure_is_an_error_not_a_panic() {
        let dir = tempfile::tempdir().unwrap();
        let error = CodesignSigner::default()
            .sign(&dir.path().join("missing.app"))
            .unwrap_err();
        assert!(error.starts_with("codesign exited with"), "{error}");
    }
}
