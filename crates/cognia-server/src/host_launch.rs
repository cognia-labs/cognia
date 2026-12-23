//! The first thing `serve` does on a native host: decide which installed
//! version this service start runs (ADR-0224).
//!
//! The service manager always starts the version `install/current` names, which
//! has proven itself. While an update is pending that version counts the
//! attempt and replaces itself with the one on trial, keeping its pid, so
//! systemd's notify and watchdog contracts go on unchanged. A trial that cannot
//! be executed is given up in the same start. One that dies early leaves its
//! attempt counted; one that hangs before its supervisor runs is ended at the
//! update's deadline, because launchd watches no liveness.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use cognia_host_service::install_home::{InstallHome, Launch, PendingUpdate, VERSIONS_DIR};
use cognia_host_service::server::{replace_process, version_env, HostLayout};

/// How long past its deadline a trial has to settle itself: its supervisor
/// rolls back in order, this only ends a process where nothing does.
const HANG_GRACE: Duration = Duration::from_secs(60);

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The install home and version directory `exe` runs from.
fn installed_as(exe: &Path) -> Option<(InstallHome, String)> {
    let home = InstallHome::of_server_binary(exe)?;
    let root = std::fs::canonicalize(HostLayout::from_server_binary(exe)?.root).ok()?;
    if root.parent()?.file_name()? != VERSIONS_DIR {
        return None;
    }
    Some((home, root.file_name()?.to_str()?.to_owned()))
}

/// Returns in the version that serves: this process, or the one that took it
/// over.
pub fn settle_version(service_managed: bool) {
    if !service_managed {
        return;
    }
    let Some((home, running)) = std::env::current_exe()
        .ok()
        .as_deref()
        .and_then(installed_as)
    else {
        return;
    };
    settle(&home, &running, now_ms(), replace_process);
    if let Ok(Some(trial)) = home.trial_of(&running) {
        end_a_hung_trial(home, running, trial);
    }
}

/// `replace` starts the command in place of this process and returns only when
/// it could not.
fn settle(
    home: &InstallHome,
    running: &str,
    now_ms: i64,
    replace: impl FnOnce(Command) -> std::io::Error,
) {
    let decision = home.launch(running, now_ms);
    if let Some(note) = decision.note {
        log::warn!("host update: {note}");
    }
    let Launch::Version(version) = decision.launch else {
        return;
    };
    let target = HostLayout::new(home.version_dir(&version));
    let mut command = Command::new(target.server_binary());
    command.args(std::env::args_os().skip(1)).envs(version_env(
        &HostLayout::new(home.version_dir(running)),
        &target,
        |name| std::env::var_os(name),
    ));
    let error = replace(command);
    log::error!("host update: {version} could not be started ({error}); staying on {running}");
    if let Err(error) = home.roll_back(&format!("it could not be started: {error}"), now_ms) {
        log::error!("host update: could not record that: {error}");
    }
}

/// Whether ending this process at the deadline brings the proven version back:
/// the same update is still unsettled and `current` does not name `running`.
fn still_unsettled(home: &InstallHome, running: &str, trial: &PendingUpdate) -> bool {
    home.current_version()
        .is_some_and(|current| current != running)
        && match home.trial_of(running) {
            Ok(pending) => pending.is_some_and(|now| now.attempt_id == trial.attempt_id),
            Err(_) => true,
        }
}

fn end_a_hung_trial(home: InstallHome, running: String, trial: PendingUpdate) {
    let left = u64::try_from(trial.deadline_ms - now_ms()).unwrap_or(0);
    let guard = std::thread::Builder::new()
        .name("host-trial-deadline".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_millis(left) + HANG_GRACE);
            if still_unsettled(&home, &running, &trial) {
                log::error!("host update: {running} never settled its trial; exiting");
                std::process::exit(1);
            }
        });
    if let Err(error) = guard {
        log::warn!("host update: no deadline guard for this trial: {error}");
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use cognia_host_service::install_home::{UpdateResult, MAX_TRIAL_BOOTS};
    use cognia_host_service::test_support::write_install;

    fn updating() -> (tempfile::TempDir, InstallHome) {
        let tmp = tempfile::tempdir().unwrap();
        let home = InstallHome::in_data_dir(tmp.path());
        for version in ["1.4.0", "1.5.0"] {
            write_install(&home.version_dir(version), version, "linux-x64");
        }
        home.point_current_at("1.4.0").unwrap();
        home.begin_switch("1.5.0", 1_000, 60_000, Vec::new())
            .unwrap();
        (tmp, home)
    }

    #[test]
    fn a_binary_knows_its_version_through_current_and_on_its_own_path() {
        let (tmp, home) = updating();
        let through_current = home.current_layout().server_binary();
        assert_eq!(installed_as(&through_current).unwrap().1, "1.4.0");
        let on_trial = HostLayout::new(home.version_dir("1.5.0")).server_binary();
        assert_eq!(installed_as(&on_trial), Some((home, "1.5.0".into())));
        let loose = tmp.path().join("loose");
        write_install(&loose, "1.4.0", "linux-x64");
        assert_eq!(installed_as(&loose.join("bin/cognia-server")), None);
    }

    /// H01: a binary the kernel refuses costs one attempt and no restart.
    #[test]
    fn a_version_that_cannot_be_executed_is_given_up_in_the_same_start() {
        let (_tmp, home) = updating();
        // The fixture's server is a text file without the execute bit.
        settle(&home, "1.4.0", 2_000, replace_process);
        assert_eq!(home.pending(), None);
        assert_eq!(home.current_version().as_deref(), Some("1.4.0"));
        let outcome = home.last_outcome().unwrap();
        assert_eq!(outcome.result, UpdateResult::RolledBack);
        assert!(outcome.reason.unwrap().contains("could not be started"));
    }

    /// H01/H09: a version that dies before any of its own code can settle the
    /// update is tried a fixed number of times by real processes, and the
    /// start after that one runs the old version itself.
    #[test]
    fn a_version_that_dies_at_once_leaves_the_old_one_running() {
        use std::os::unix::fs::PermissionsExt as _;
        let (tmp, home) = updating();
        let started = tmp.path().join("started");
        let server = HostLayout::new(home.version_dir("1.5.0")).server_binary();
        std::fs::write(
            &server,
            format!("#!/bin/sh\necho x >> '{}'\nexit 78\n", started.display()),
        )
        .unwrap();
        std::fs::set_permissions(&server, std::fs::Permissions::from_mode(0o755)).unwrap();

        for _ in 0..MAX_TRIAL_BOOTS {
            // A child stands in for the process the exec replaces.
            let mut taken_over = false;
            let start = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                settle(&home, "1.4.0", 2_000, |mut command| {
                    assert_eq!(command.status().unwrap().code(), Some(78));
                    taken_over = true;
                    // `exec` does not return here.
                    std::panic::resume_unwind(Box::new(()))
                });
            }));
            assert!(start.is_err() && taken_over);
            assert_eq!(home.current_version().as_deref(), Some("1.4.0"));
        }
        settle(&home, "1.4.0", 2_000, |_| panic!("tried once too often"));
        assert_eq!(
            std::fs::read_to_string(&started).unwrap().lines().count(),
            MAX_TRIAL_BOOTS as usize
        );
        assert_eq!(home.pending(), None);
        assert_eq!(
            home.last_outcome().unwrap().result,
            UpdateResult::RolledBack
        );
    }

    const REAL_START_HOME: &str = "COGNIA_TEST_REAL_START_HOME";

    /// Run by the next test in a process of its own, which this replaces.
    #[test]
    fn real_start_child() {
        if let Some(home) = std::env::var_os(REAL_START_HOME) {
            settle(&InstallHome::new(home), "1.4.0", 2_000, replace_process);
            panic!("the version on trial did not take over");
        }
    }

    /// systemd follows the main pid: the trial must be the same process, with
    /// the service's arguments and its own brain.
    #[test]
    fn the_version_on_trial_takes_over_the_same_process() {
        use std::os::unix::fs::PermissionsExt as _;
        let (_tmp, home) = updating();
        let trial = HostLayout::new(home.version_dir("1.5.0"));
        std::fs::write(
            trial.server_binary(),
            "#!/bin/sh\necho \"took over $$ $COGNIA_BRAIN_ENTRY $*\"\n",
        )
        .unwrap();
        std::fs::set_permissions(
            trial.server_binary(),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "host_launch::tests::real_start_child",
                "--nocapture",
            ])
            .env(REAL_START_HOME, home.root())
            .env("COGNIA_BRAIN_ENTRY", home.current_layout().brain_entry())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id();
        let output = child.wait_with_output().unwrap();
        let said = String::from_utf8_lossy(&output.stdout).into_owned();
        let expected = format!("took over {pid} {} --exact", trial.brain_entry().display());
        assert!(
            output.status.success() && said.contains(&expected),
            "{said}"
        );
        assert_eq!(home.pending().unwrap().boots, 1);
    }

    #[test]
    fn only_an_unsettled_trial_is_ended_at_its_deadline() {
        let (_tmp, home) = updating();
        let trial = home.trial_of("1.5.0").unwrap().unwrap();
        assert!(still_unsettled(&home, "1.5.0", &trial));
        home.commit(2_000).unwrap();
        assert!(!still_unsettled(&home, "1.5.0", &trial));
    }
}
