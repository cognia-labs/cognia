//! What the server's recent runs went through: when each could first take
//! work, when and why it could not, and how it ended. A pid says nothing about
//! why a Host was away last night; this does.
//!
//! One small file in the data dir, written by the server and read by
//! `cognia-server service status`. It holds times, versions and reason codes
//! only, never tokens or message text.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::install_home::write_json;

const FILE: &str = "host-runs.json";
const MAX_RUNS: usize = 20;
const MAX_OUTAGES: usize = 20;
/// How stale [`HostRun::last_seen_at_ms`] may get while nothing changes. A run
/// that dies without a word is dated to within this.
const SEEN_EVERY_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunEnd {
    Stopped,
    /// Ended on purpose, so the service manager starts the updated version.
    RestartedForUpdate,
    /// The run never said it was ending: a crash, a kill or a power loss.
    Crashed,
}

/// A stretch in which the Host could not take work.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Outage {
    pub from_ms: i64,
    /// Absent while it lasts, or when the run ended during it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_ms: Option<i64>,
    pub cause: String,
    /// Tasks that were accepted and not started when it began.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRun {
    /// The `bootId` the run's `/readyz` answers with.
    pub boot_id: String,
    pub version: String,
    pub started_at_ms: i64,
    /// When it could first take work.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready_at_ms: Option<i64>,
    /// What holds a run back that was never ready.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_for: Option<String>,
    pub last_seen_at_ms: i64,
    /// The latest outages after the first ready.
    #[serde(default)]
    pub outages: Vec<Outage>,
    #[serde(default)]
    pub outage_count: u32,
    /// Tasks accepted and not started, as last counted. A count only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_work: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<RunEnd>,
}

fn file_in(data_dir: &Path) -> PathBuf {
    data_dir.join(FILE)
}

/// Recent runs, latest first. A file that is missing or cannot be read is no
/// history, never an error: nothing decides anything from it.
pub fn recent_runs(data_dir: &Path) -> Vec<HostRun> {
    std::fs::read(file_in(data_dir))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default()
}

/// Records the run of this process. Held by the one server of a data dir.
pub struct RunRecorder {
    file: PathBuf,
    runs: Vec<HostRun>,
    written_at_ms: i64,
}

impl RunRecorder {
    pub fn begin(data_dir: &Path, boot_id: &str, version: &str, now_ms: i64) -> Self {
        let mut runs = recent_runs(data_dir);
        for run in &mut runs {
            run.end.get_or_insert(RunEnd::Crashed);
        }
        runs.insert(
            0,
            HostRun {
                boot_id: boot_id.to_owned(),
                version: version.to_owned(),
                started_at_ms: now_ms,
                ready_at_ms: None,
                waiting_for: None,
                last_seen_at_ms: now_ms,
                outages: Vec::new(),
                outage_count: 0,
                queued_work: None,
                end: None,
            },
        );
        runs.truncate(MAX_RUNS);
        let mut recorder = Self {
            file: file_in(data_dir),
            runs,
            written_at_ms: now_ms,
        };
        recorder.write(now_ms);
        recorder
    }

    /// Note whether the Host can take work now, or what stops it, and how much
    /// waits. Cheap when nothing changed, so callers may poll. The count alone
    /// is no reason to write: it is saved with the next change or sign of life.
    pub fn observe(&mut self, blocked: Option<&str>, queued: Option<u32>, now_ms: i64) {
        let run = &mut self.runs[0];
        run.queued_work = queued;
        let ongoing = run
            .outages
            .last_mut()
            .filter(|outage| outage.to_ms.is_none());
        let changed = match (blocked, run.ready_at_ms, ongoing) {
            (None, None, _) => {
                run.ready_at_ms = Some(now_ms);
                run.waiting_for = None;
                true
            }
            (Some(cause), None, _) => {
                let changed = run.waiting_for.as_deref() != Some(cause);
                run.waiting_for = Some(cause.to_owned());
                changed
            }
            (None, Some(_), Some(outage)) => {
                outage.to_ms = Some(now_ms);
                true
            }
            (None, Some(_), None) => false,
            // The latest cause explains an outage best: a brain first
            // disconnects and is parked later.
            (Some(cause), Some(_), Some(outage)) => {
                let changed = outage.cause != cause;
                outage.cause = cause.to_owned();
                changed
            }
            (Some(cause), Some(_), None) => {
                run.outage_count += 1;
                run.outages.push(Outage {
                    from_ms: now_ms,
                    to_ms: None,
                    cause: cause.to_owned(),
                    queued,
                });
                if run.outages.len() > MAX_OUTAGES {
                    run.outages.remove(0);
                }
                true
            }
        };
        if changed || now_ms - self.written_at_ms >= SEEN_EVERY_MS {
            self.write(now_ms);
        }
    }

    pub fn end(mut self, end: RunEnd, now_ms: i64) {
        self.runs[0].end = Some(end);
        self.write(now_ms);
    }

    /// Best effort: a full disk must not take the Host down with it.
    fn write(&mut self, now_ms: i64) {
        self.runs[0].last_seen_at_ms = now_ms;
        self.written_at_ms = now_ms;
        let _ = write_json(&self.file, &self.runs);
    }
}

fn duration(ms: i64) -> String {
    let seconds = ms.max(0) / 1000;
    match (seconds / 3600, seconds / 60 % 60, seconds % 60) {
        (0, 0, seconds) => format!("{seconds}s"),
        (0, minutes, seconds) => format!("{minutes}m{seconds:02}s"),
        (hours, minutes, _) => format!("{hours}h{minutes:02}m"),
    }
}

/// One line on how a run went. `running` is the boot id of the server that
/// answers now: any other run without an ending crashed.
pub fn describe(run: &HostRun, running: Option<&str>, now_ms: i64) -> String {
    let live = run.end.is_none() && running == Some(run.boot_id.as_str());
    let until = if live { now_ms } else { run.last_seen_at_ms };
    let mut line = format!(
        "{} {} {}",
        run.version,
        match run.end {
            _ if live => "running for",
            Some(RunEnd::Stopped) => "stopped after",
            Some(RunEnd::RestartedForUpdate) => "restarted for an update after",
            Some(RunEnd::Crashed) | None => "died without a shutdown after",
        },
        duration(until - run.started_at_ms),
    );
    line += &match (run.ready_at_ms, &run.waiting_for) {
        (Some(ready), _) => format!(", ready in {}", duration(ready - run.started_at_ms)),
        (None, Some(cause)) => format!(", never ready ({cause})"),
        (None, None) => ", never ready".to_owned(),
    };
    if let Some(outage) = run.outages.last() {
        line += &format!(
            ", {} outage{}, the last {} ({}{})",
            run.outage_count,
            if run.outage_count == 1 { "" } else { "s" },
            duration(outage.to_ms.unwrap_or(until) - outage.from_ms),
            outage.cause,
            match outage.queued {
                Some(queued) if queued > 0 => format!(", {queued} queued"),
                _ => String::new(),
            },
        );
    }
    if let Some(queued) = run.queued_work.filter(|queued| *queued > 0) {
        line += &format!(
            ", {queued} {} {}",
            if queued == 1 { "task" } else { "tasks" },
            if live { "queued" } else { "left queued" },
        );
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_records_its_start_outages_and_end() {
        let dir = tempfile::tempdir().unwrap();
        let mut run = RunRecorder::begin(dir.path(), "boot-a", "1.4.0", 1_000);
        run.observe(Some("brain"), None, 2_000);
        assert_eq!(
            recent_runs(dir.path())[0].waiting_for.as_deref(),
            Some("brain")
        );
        run.observe(None, None, 5_000);
        run.observe(Some("brain"), None, 10_000);
        run.observe(Some("brain-parked:refused"), None, 12_000);
        run.observe(None, None, 20_000);
        run.end(RunEnd::Stopped, 30_000);

        let runs = recent_runs(dir.path());
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].ready_at_ms, Some(5_000));
        assert_eq!(runs[0].waiting_for, None);
        assert_eq!(runs[0].outage_count, 1);
        assert_eq!(
            runs[0].outages,
            vec![Outage {
                from_ms: 10_000,
                to_ms: Some(20_000),
                cause: "brain-parked:refused".into(),
                queued: None,
            }]
        );
        assert_eq!(
            describe(&runs[0], None, 99_000),
            "1.4.0 stopped after 29s, ready in 4s, 1 outage, the last 10s (brain-parked:refused)"
        );
    }

    #[test]
    fn a_run_that_never_said_goodbye_crashed_and_is_dated_by_its_last_sign_of_life() {
        let dir = tempfile::tempdir().unwrap();
        let mut dead = RunRecorder::begin(dir.path(), "boot-a", "1.4.0", 0);
        dead.observe(None, None, 1_000);
        dead.observe(None, None, 30_000);
        assert_eq!(recent_runs(dir.path())[0].last_seen_at_ms, 1_000);
        dead.observe(None, None, 90_000);
        assert!(
            describe(&recent_runs(dir.path())[0], Some("boot-a"), 7_200_000)
                .starts_with("1.4.0 running for 2h00m")
        );
        assert!(describe(&recent_runs(dir.path())[0], None, 7_200_000)
            .starts_with("1.4.0 died without a shutdown after 1m30s"));

        drop(dead);
        RunRecorder::begin(dir.path(), "boot-b", "1.5.0", 200_000);
        let runs = recent_runs(dir.path());
        assert_eq!(runs[0].boot_id, "boot-b");
        assert_eq!(runs[1].end, Some(RunEnd::Crashed));
        assert_eq!(runs[1].last_seen_at_ms, 90_000);
    }

    #[test]
    fn history_stays_bounded_and_survives_an_unreadable_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(file_in(dir.path()), "not json").unwrap();
        for boot in 0..25 {
            let mut run = RunRecorder::begin(dir.path(), &format!("boot-{boot}"), "1.4.0", 0);
            run.observe(None, None, 0);
            for at in 0..30 {
                run.observe(Some("brain"), None, at * 2 + 1);
                run.observe(None, None, at * 2 + 2);
            }
            run.end(RunEnd::RestartedForUpdate, 100);
        }
        let runs = recent_runs(dir.path());
        assert_eq!(runs.len(), MAX_RUNS);
        assert_eq!(runs[0].boot_id, "boot-24");
        assert_eq!(
            (runs[0].outages.len(), runs[0].outage_count),
            (MAX_OUTAGES, 30)
        );
    }

    #[test]
    fn a_backlog_is_counted_where_an_outage_began_and_as_it_stands() {
        let dir = tempfile::tempdir().unwrap();
        let mut run = RunRecorder::begin(dir.path(), "boot-a", "1.4.0", 0);
        run.observe(None, Some(0), 0);
        // The brain counts before it goes; the count stays while it is away.
        run.observe(None, Some(4), 1_000);
        assert_eq!(
            recent_runs(dir.path())[0].queued_work,
            Some(0),
            "a count alone is not written"
        );
        run.observe(Some("brain-disconnected"), Some(4), 2_000);
        run.observe(None, Some(1), 5_000);
        let runs = recent_runs(dir.path());
        assert_eq!(runs[0].outages[0].queued, Some(4));
        assert_eq!(runs[0].queued_work, Some(1));
        assert_eq!(
            describe(&runs[0], Some("boot-a"), 9_000),
            "1.4.0 running for 9s, ready in 0s, 1 outage, the last 3s \
             (brain-disconnected, 4 queued), 1 task queued"
        );
        run.observe(None, Some(2), 6_000);
        run.end(RunEnd::Stopped, 7_000);
        assert!(
            describe(&recent_runs(dir.path())[0], None, 9_000).ends_with(", 2 tasks left queued")
        );
    }

    #[test]
    fn a_history_written_before_counts_existed_still_reads() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            file_in(dir.path()),
            r#"[{"bootId":"a","version":"1.4.0","startedAtMs":0,"readyAtMs":0,"lastSeenAtMs":9000,
                "outages":[{"fromMs":1000,"toMs":2000,"cause":"brain"}],"outageCount":1,"end":"stopped"}]"#,
        )
        .unwrap();
        assert_eq!(
            describe(&recent_runs(dir.path())[0], None, 0),
            "1.4.0 stopped after 9s, ready in 0s, 1 outage, the last 1s (brain)"
        );
    }
}
