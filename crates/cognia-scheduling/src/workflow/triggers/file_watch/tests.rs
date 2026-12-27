//! The daemon with a real watcher on real directories.

use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::json;

use super::state::Step;
use super::*;
use crate::workflow::types::{RunWriteWindow, TriggerEvent};

#[derive(Default)]
struct Recorder {
    events: Mutex<Vec<TriggerEvent>>,
    statuses: Mutex<Vec<FileWatchStatus>>,
}

impl TriggerEmitter for Recorder {
    fn emit(&self, event: TriggerEvent) {
        self.events.lock().push(event);
    }

    fn emit_file_watch_status(&self, status: FileWatchStatus) {
        self.statuses.lock().push(status);
    }
}

/// One host: its database survives [`Host::restart`], its watches do not.
struct Host {
    dir: tempfile::TempDir,
    recorder: Arc<Recorder>,
    daemon: FileWatchDaemon,
    taken: Mutex<usize>,
}

/// Long enough for a watcher that had something to say to have said it.
const QUIET: Duration = Duration::from_millis(1_500);

impl Host {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("tree")).unwrap();
        let recorder = Arc::new(Recorder::default());
        let daemon = Self::daemon(&dir, &recorder);
        Self {
            dir,
            recorder,
            daemon,
            taken: Mutex::default(),
        }
    }

    fn daemon(dir: &tempfile::TempDir, recorder: &Arc<Recorder>) -> FileWatchDaemon {
        let store = RunMirror::open(dir.path().join("workflow.sqlite")).unwrap();
        FileWatchDaemon::new(Arc::new(store), recorder.clone())
    }

    fn close(&mut self) {
        let nothing = Arc::new(RunMirror::open_in_memory().unwrap());
        self.daemon = FileWatchDaemon::new(nothing, self.recorder.clone());
    }

    fn open(&mut self) {
        self.daemon = Self::daemon(&self.dir, &self.recorder);
    }

    fn root(&self) -> PathBuf {
        self.dir.path().join("tree")
    }

    fn write(&self, rel: &str, text: &str) {
        let path = self.root().join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn input(&self, workflow: &str) -> RegisterTriggerInput {
        RegisterTriggerInput {
            workflow_id: workflow.into(),
            trigger_id: "t".into(),
            kind: "trigger.file.watch".into(),
            enabled: true,
            file_watch_root: Some(self.root().display().to_string()),
            file_watch_debounce_ms: Some(200),
            file_watch_settle_ms: Some(300),
            file_watch_catch_up_on_start: Some(false),
            ..Default::default()
        }
    }

    fn catching_up(&self) -> RegisterTriggerInput {
        RegisterTriggerInput {
            file_watch_catch_up_on_start: Some(true),
            ..self.input("wf")
        }
    }

    /// Register, and let events from before the watch began pass by.
    async fn watch(&self, input: &RegisterTriggerInput) {
        tokio::time::sleep(Duration::from_millis(300)).await;
        self.daemon.upsert(input).unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    /// The next occurrence that is not a repeated offer.
    async fn next(&self) -> TriggerEvent {
        let until = Instant::now() + Duration::from_secs(20);
        while Instant::now() < until {
            let taken = *self.taken.lock();
            let event = self.recorder.events.lock().get(taken).cloned();
            if let Some(event) = event {
                *self.taken.lock() = taken + 1;
                return event;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!(
            "nothing fired; statuses: {:?}",
            self.recorder.statuses.lock()
        );
    }

    async fn assert_quiet(&self, why: &str) {
        tokio::time::sleep(QUIET).await;
        let events = self.recorder.events.lock();
        let more = &events[*self.taken.lock()..];
        assert!(more.is_empty(), "{why}: {more:?}");
    }

    fn answer(&self, workflow: &str, answer: FileWatchAnswer) {
        self.daemon
            .answer(&FileWatchKey::new(workflow, "t"), answer)
            .unwrap();
    }

    fn admit(&self, event: &TriggerEvent, run: Option<&str>) {
        self.answer(
            &event.workflow_id,
            FileWatchAnswer::Admitted {
                occurrence_key: event.occurrence_key.clone().unwrap(),
                run_id: run.map(str::to_string),
            },
        );
    }

    fn end(&self, run: &str, writes: Option<Vec<RunWriteWindow>>) {
        self.answer(
            "wf",
            FileWatchAnswer::Ended {
                run_id: run.into(),
                writes,
            },
        );
    }

    fn problem(&self) -> Option<FileWatchProblemCode> {
        let registrations = self.daemon.registrations.lock();
        let status = registrations[&FileWatchKey::new("wf", "t")].watch.status();
        status.problem.map(|problem| problem.code)
    }

    fn running(&self) -> Arc<Watch> {
        self.daemon.registrations.lock()[&FileWatchKey::new("wf", "t")]
            .watch
            .clone()
    }

    async fn until(&self, what: &str, done: impl Fn(&Self) -> bool) {
        let until = Instant::now() + Duration::from_secs(20);
        while !done(self) {
            assert!(Instant::now() < until, "{what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn stored(&self) -> Option<StoredListing> {
        self.daemon
            .store
            .file_watch_listing(&FileWatchKey::new("wf", "t"))
            .unwrap()
    }

    /// Until the first look at the tree is on disk.
    async fn listed(&self, files: usize) {
        self.until("the tree is listed", |host| {
            host.stored().is_some_and(|it| it.entries.len() == files)
        })
        .await;
    }
}

fn paths(event: &TriggerEvent) -> Vec<&str> {
    event.payload["paths"]
        .as_array()
        .unwrap()
        .iter()
        .map(|path| path.as_str().unwrap())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_reaches_the_runtime_with_its_paths_and_counts() {
    let host = Host::new();
    host.watch(&host.input("wf")).await;
    host.write("src/a.txt", "one");
    let event = host.next().await;
    assert_eq!(event.kind, "trigger.file.watch");
    assert_eq!(event.trigger_id.as_deref(), Some("t"));
    assert_eq!(paths(&event), ["src/a.txt"]);
    assert_eq!(event.payload["eventKind"], "created");
    assert_eq!(event.payload["counts"], json!({ "created": 1 }));
    assert_eq!(event.payload["catchUp"], false);
    assert_eq!(
        event.payload["root"],
        json!(fs::canonicalize(host.root()).unwrap())
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn copies_of_a_workflow_watch_side_by_side() {
    let host = Host::new();
    host.watch(&host.input("wf")).await;
    host.watch(&host.input("copy")).await;
    assert_eq!(host.daemon.len(), 2);
    host.write("a.txt", "x");
    let (one, two) = (host.next().await, host.next().await);
    let mut fired = [one.workflow_id.as_str(), two.workflow_id.as_str()];
    fired.sort();
    assert_eq!(fired, ["copy", "wf"]);
    host.admit(&one, None);
    host.admit(&two, None);

    assert!(host.daemon.remove(&FileWatchKey::new("copy", "t")));
    assert!(!host.daemon.remove(&FileWatchKey::new("copy", "t")));
    host.write("b.txt", "x");
    assert_eq!(host.next().await.workflow_id, "wf");
    host.assert_quiet("the removed copy hears nothing").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_watch_waits_for_its_run_however_it_is_registered_again() {
    let mut host = Host::new();
    host.watch(&host.input("wf")).await;
    host.write("in.txt", "x");
    let event = host.next().await;
    host.admit(&event, Some("r1"));
    let from = now_ms();
    host.write("out.txt", "by the run");

    let slower = RegisterTriggerInput {
        file_watch_debounce_ms: Some(300),
        ..host.input("wf")
    };
    host.watch(&slower).await;
    host.write("out.txt", "by the run again");
    host.assert_quiet("registered again, the run is still going")
        .await;

    host.daemon.remove(&FileWatchKey::new("wf", "t"));
    host.watch(&slower).await;
    host.write("out.txt", "and again");
    host.assert_quiet("paused and resumed, the run is still going")
        .await;

    host.close();
    host.open();
    host.recorder.statuses.lock().clear();
    host.watch(&slower).await;
    let asked = host.recorder.statuses.lock()[0].clone();
    assert_eq!(asked.run_id.as_deref(), Some("r1"));
    host.write("out.txt", "resumed after the restart");
    host.assert_quiet("restarted, the run is still going").await;

    host.end("another run", None);
    host.assert_quiet("another run's end is not this one's")
        .await;
    let wrote = RunWriteWindow {
        from,
        to: now_ms(),
        paths: Some(vec![host.root().join("out.txt").display().to_string()]),
    };
    host.end("r1", Some(vec![wrote]));
    host.assert_quiet("everything that changed was the run's")
        .await;
    let held = host
        .daemon
        .store
        .file_watch_run(&FileWatchKey::new("wf", "t"));
    assert_eq!(held.unwrap(), None);
    host.write("in.txt", "next");
    assert_eq!(paths(&host.next().await), ["in.txt"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn what_somebody_else_changed_during_a_run_fires_once_after_it() {
    let host = Host::new();
    host.watch(&host.input("wf")).await;
    host.write("in.txt", "x");
    let event = host.next().await;
    host.admit(&event, Some("r1"));
    let from = now_ms();
    host.write("out.txt", "by the run");
    host.write("notes.txt", "by a person");
    tokio::time::sleep(Duration::from_millis(400)).await;
    host.write("in.txt", "by a person too");
    host.assert_quiet("the run is still going").await;
    let wrote = RunWriteWindow {
        from,
        to: now_ms(),
        paths: Some(vec![host.root().join("out.txt").display().to_string()]),
    };
    host.end("r1", Some(vec![wrote]));
    let event = host.next().await;
    assert_eq!(paths(&event), ["in.txt", "notes.txt"]);
    assert_eq!(event.payload["followUp"], false);
    assert_eq!(event.payload["suppressedSince"], 1);
    host.admit(&event, None);
    host.assert_quiet("merged into one").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_workflow_that_writes_what_it_watches_never_keeps_itself_going() {
    let host = Host::new();
    host.watch(&host.input("wf")).await;
    host.write("in.txt", "x");
    let event = host.next().await;
    host.admit(&event, Some("r1"));
    // A terminal step: it says when it ran and not what it wrote.
    let opaque = |from| {
        Some(vec![RunWriteWindow {
            from,
            to: now_ms(),
            paths: None,
        }])
    };
    let from = now_ms();
    host.write("out.txt", "first run");
    tokio::time::sleep(Duration::from_millis(300)).await;
    host.end("r1", opaque(from));
    let event = host.next().await;
    assert_eq!(paths(&event), ["out.txt"]);
    assert_eq!(event.payload["followUp"], true);

    host.admit(&event, Some("r2"));
    let from = now_ms();
    host.write("out.txt", "second run");
    tokio::time::sleep(Duration::from_millis(300)).await;
    host.end("r2", opaque(from));
    host.assert_quiet("a follow-up run starts no other").await;

    // A person's change afterwards fires, and the output is known by now.
    host.write("in.txt", "y");
    let event = host.next().await;
    assert_eq!(paths(&event), ["in.txt"]);
    assert_eq!(event.payload["followUp"], false);
    host.admit(&event, Some("r3"));
    let from = now_ms();
    host.write("out.txt", "third run");
    tokio::time::sleep(Duration::from_millis(300)).await;
    host.end("r3", opaque(from));
    host.assert_quiet("its own output again").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_that_cannot_say_what_it_wrote_is_followed_by_one_more() {
    let host = Host::new();
    host.watch(&host.input("wf")).await;
    host.write("in.txt", "x");
    let event = host.next().await;
    host.admit(&event, Some("r1"));
    host.write("out.txt", "x");
    tokio::time::sleep(Duration::from_millis(300)).await;
    host.end("r1", None);
    let event = host.next().await;
    assert_eq!(event.payload["followUp"], true);
    host.admit(&event, Some("r2"));
    host.end("r2", None);
    host.assert_quiet("nothing changed during the second").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_start_reports_what_was_created_modified_and_removed_meanwhile() {
    let mut host = Host::new();
    for rel in ["edited.txt", "gone.txt", "old-name.txt", "kept.txt"] {
        host.write(rel, "before");
    }
    host.watch(&host.catching_up()).await;
    host.listed(4).await;
    host.assert_quiet("the first look is a baseline").await;
    let listed_at = host.stored().unwrap().listed_at;

    host.close();
    host.write("edited.txt", "after, and longer");
    host.write("new/file.txt", "x");
    fs::remove_file(host.root().join("gone.txt")).unwrap();
    fs::rename(
        host.root().join("old-name.txt"),
        host.root().join("new-name.txt"),
    )
    .unwrap();
    host.open();
    host.watch(&host.catching_up()).await;
    let event = host.next().await;
    assert_eq!(event.payload["catchUp"], true);
    assert_eq!(event.payload["since"], json!(listed_at));
    assert_eq!(
        event.payload["counts"],
        json!({ "created": 1, "modified": 1, "removed": 1, "renamed": 2 })
    );
    assert_eq!(
        paths(&event),
        [
            "edited.txt",
            "gone.txt",
            "new/file.txt",
            "new-name.txt",
            "old-name.txt"
        ]
    );
    host.admit(&event, None);
    host.assert_quiet("one summary, not one per file").await;

    host.close();
    host.open();
    host.watch(&host.catching_up()).await;
    host.assert_quiet("nothing changed since").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_watch_for_deletions_hears_of_nothing_else() {
    let mut host = Host::new();
    for rel in ["edited.txt", "gone.txt"] {
        host.write(rel, "before");
    }
    let input = RegisterTriggerInput {
        file_watch_events: Some(vec!["removed".into()]),
        ..host.catching_up()
    };
    host.watch(&input).await;
    host.listed(2).await;

    host.close();
    host.write("edited.txt", "after, and longer");
    host.write("new.txt", "x");
    host.open();
    host.watch(&input).await;
    host.assert_quiet("edits and new files are not deletions")
        .await;

    host.close();
    fs::remove_file(host.root().join("new.txt")).unwrap();
    fs::remove_file(host.root().join("gone.txt")).unwrap();
    host.open();
    host.watch(&input).await;
    let event = host.next().await;
    // `new.txt` was listed without being reported, so its end is news.
    assert_eq!(event.payload["counts"], json!({ "removed": 2 }));
    assert_eq!(paths(&event), ["gone.txt", "new.txt"]);
    host.admit(&event, None);

    fs::remove_file(host.root().join("edited.txt")).unwrap();
    assert_eq!(host.next().await.payload["eventKind"], "removed");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_nobody_accepted_is_reported_again_after_a_crash() {
    let mut host = Host::new();
    for rel in ["edited.txt", "gone.txt"] {
        host.write(rel, "before");
    }
    host.watch(&host.catching_up()).await;
    host.listed(2).await;
    host.write("edited.txt", "after, and longer");
    fs::remove_file(host.root().join("gone.txt")).unwrap();
    let event = host.next().await;
    assert_eq!(event.payload["changedCount"], 2);

    // The process ends with the occurrence on offer.
    for _ in 0..2 {
        host.close();
        host.open();
        host.watch(&host.catching_up()).await;
        let again = host.next().await;
        assert_eq!(paths(&again), ["edited.txt", "gone.txt"]);
        assert_eq!(
            again.payload["counts"],
            json!({ "modified": 1, "removed": 1 })
        );
    }

    host.close();
    host.open();
    host.watch(&host.catching_up()).await;
    let last = host.next().await;
    host.admit(&last, None);
    host.listed(1).await;
    host.close();
    host.open();
    host.watch(&host.catching_up()).await;
    host.assert_quiet("accepted before the restart").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tree_that_is_not_the_one_listed_is_a_new_baseline() {
    let mut host = Host::new();
    for rel in ["a.md", "b.txt"] {
        host.write(rel, "x");
    }
    host.watch(&host.catching_up()).await;
    host.listed(2).await;

    // Other filters: the files they leave out were not deleted.
    host.close();
    host.open();
    let only_md = RegisterTriggerInput {
        file_watch_globs: Some(vec!["*.md".into()]),
        ..host.catching_up()
    };
    host.watch(&only_md).await;
    host.assert_quiet("the filters changed, the files did not")
        .await;
    host.listed(1).await;

    // Another directory under the same name: an empty mount point, a fresh
    // clone.
    host.close();
    fs::rename(host.root(), host.dir.path().join("elsewhere")).unwrap();
    fs::create_dir(host.root()).unwrap();
    host.open();
    host.watch(&only_md).await;
    host.assert_quiet("another directory is not a mass deletion")
        .await;
    host.listed(0).await;

    // No directory at all: an error, and the listing waits for its return.
    host.close();
    fs::remove_dir(host.root()).unwrap();
    host.open();
    let refused = host.daemon.upsert(&only_md).unwrap_err();
    assert!(refused.contains("does not exist"), "{refused}");
    assert!(host.stored().is_some());
    assert!(host.daemon.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_listing_exists_only_while_a_watch_wants_one() {
    let host = Host::new();
    host.write("a.txt", "x");
    host.watch(&host.input("wf")).await;
    host.write("b.txt", "x");
    let event = host.next().await;
    host.admit(&event, None);
    assert_eq!(host.stored(), None);

    host.watch(&host.catching_up()).await;
    host.listed(2).await;
    // Live changes reach it without another walk.
    host.write("c.txt", "x");
    let event = host.next().await;
    assert_eq!(host.stored().unwrap().entries.len(), 2);
    host.admit(&event, None);
    host.listed(3).await;

    host.daemon.upsert(&host.input("wf")).unwrap();
    assert_eq!(host.stored(), None);
    host.watch(&host.catching_up()).await;
    host.listed(3).await;
    host.daemon.remove(&FileWatchKey::new("wf", "t"));
    assert_eq!(host.stored(), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn every_spelling_of_the_root_goes_on_with_the_same_listing() {
    let mut host = Host::new();
    host.write("a.txt", "x");
    host.watch(&host.catching_up()).await;
    host.listed(1).await;
    #[cfg(unix)]
    std::os::unix::fs::symlink(host.root(), host.dir.path().join("link")).unwrap();
    let spellings = [
        format!("{}/", host.root().display()),
        host.root().join(".").display().to_string(),
        #[cfg(unix)]
        host.dir.path().join("link").display().to_string(),
    ];
    for (n, spelling) in spellings.into_iter().enumerate() {
        host.close();
        host.write(&format!("{n}.txt"), "while closed");
        host.open();
        let input = RegisterTriggerInput {
            file_watch_root: Some(spelling.clone()),
            ..host.catching_up()
        };
        host.watch(&input).await;
        let event = host.next().await;
        assert_eq!(paths(&event), [format!("{n}.txt")], "{spelling}");
        assert_eq!(event.payload["catchUp"], true);
        host.admit(&event, None);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_event_sent_before_anybody_listened_is_offered_again() {
    let host = Host::new();
    host.watch(&host.input("wf")).await;
    host.write("a.txt", "x");
    let event = host.next().await;
    let watch = host.running();
    let mut state = watch.state.lock();
    let Step::Emit(again) = state.poll(&watch.config, now_ms() + 15_000) else {
        panic!("offered again");
    };
    drop(state);
    assert_eq!(again.occurrence_key, event.occurrence_key);
    assert_eq!(again.payload, event.payload);
    host.admit(&event, None);
    host.assert_quiet("answered").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn live_changes_follow_the_ignore_rules_as_they_are_now() {
    let host = Host::new();
    host.write(".gitignore", "build/\n");
    host.write("nested/.gitignore", "artifact.txt\n");
    host.write("build/old.txt", "x");
    host.watch(&host.input("wf")).await;
    host.write("build/artifact.txt", "x");
    host.write("nested/artifact.txt", "x");
    host.write("nested/kept.txt", "x");
    let event = host.next().await;
    assert_eq!(paths(&event), ["nested/kept.txt"]);
    host.admit(&event, None);

    host.write(".gitignore", "nested/\n# longer than before\n");
    let event = host.next().await;
    assert_eq!(paths(&event), [".gitignore"]);
    host.admit(&event, None);
    host.write("nested/kept.txt", "again");
    host.write("build/artifact.txt", "again");
    let event = host.next().await;
    assert_eq!(paths(&event), ["build/artifact.txt"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tree_that_keeps_changing_fires_all_the_same() {
    let host = Host::new();
    host.watch(&host.input("wf")).await;
    let began = Instant::now();
    let mut written = 0;
    while host.recorder.events.lock().is_empty() {
        assert!(began.elapsed() < Duration::from_secs(15), "it fires");
        host.write(&format!("{written}.txt"), "x");
        written += 1;
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(began.elapsed() >= Duration::from_secs(4));
    // Collecting goes on while the occurrence is on offer, and no change is
    // left out between two batches.
    host.write("last.txt", "x");
    let mut counted = 0;
    while counted < written + 1 {
        let event = host.next().await;
        counted += event.payload["changedCount"].as_u64().unwrap();
        host.admit(&event, None);
    }
    assert_eq!(counted, written + 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_directory_moved_in_or_out_reports_its_files() {
    let host = Host::new();
    host.watch(&host.catching_up()).await;
    host.listed(0).await;
    let outside = host.dir.path().join("outside");
    fs::create_dir_all(outside.join("deep")).unwrap();
    fs::write(outside.join("deep/a.txt"), "x").unwrap();
    fs::write(outside.join("b.txt"), "x").unwrap();
    fs::rename(&outside, host.root().join("moved")).unwrap();
    let event = host.next().await;
    assert_eq!(paths(&event), ["moved/b.txt", "moved/deep/a.txt"]);
    host.admit(&event, None);
    host.listed(2).await;

    fs::rename(host.root().join("moved"), &outside).unwrap();
    let event = host.next().await;
    assert_eq!(paths(&event), ["moved/b.txt", "moved/deep/a.txt"]);
    host.admit(&event, None);
    host.listed(0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn dropped_events_are_made_up_for_by_looking_at_the_tree() {
    use notify::event::{EventKind, Flag};
    let host = Host::new();
    host.write("gone.txt", "x");
    host.write("edited.txt", "x");
    host.watch(&host.catching_up()).await;
    host.listed(2).await;
    let watch = host.running();
    // The watcher goes deaf, then says so.
    let deaf = watch.watcher.lock().take();
    drop(deaf);
    host.write("edited.txt", "after, and longer");
    host.write("new.txt", "x");
    fs::remove_file(host.root().join("gone.txt")).unwrap();
    let lost = notify::Event::new(EventKind::Other).set_flag(Flag::Rescan);
    watch.receive(Ok(lost));
    assert_eq!(
        host.problem(),
        Some(FileWatchProblemCode::EventsLost),
        "said before anything else"
    );
    let event = host.next().await;
    assert_eq!(
        event.payload["counts"],
        json!({ "created": 1, "modified": 1, "removed": 1 })
    );
    assert_eq!(event.payload["catchUp"], false);
    assert_eq!(host.problem(), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_watcher_that_failed_is_started_again() {
    let host = Host::new();
    host.watch(&host.input("wf")).await;
    let watch = host.running();
    let deaf = watch.watcher.lock().take();
    drop(deaf);
    watch.receive(Err(notify::Error::new(notify::ErrorKind::MaxFilesWatch)));
    assert_eq!(host.problem(), Some(FileWatchProblemCode::WatchFailed));
    host.write("meanwhile.txt", "x");
    let event = host.next().await;
    assert_eq!(paths(&event), ["meanwhile.txt"]);
    host.admit(&event, None);
    host.until("healthy again", |host| host.problem().is_none())
        .await;
    host.write("later.txt", "x");
    assert_eq!(paths(&host.next().await), ["later.txt"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_root_that_goes_and_comes_back_is_watched_again() {
    let host = Host::new();
    host.write("a.txt", "x");
    host.watch(&host.catching_up()).await;
    host.listed(1).await;
    let away = host.dir.path().join("away");
    fs::rename(host.root(), &away).unwrap();
    host.until("the missing root is said", |host| {
        host.problem() == Some(FileWatchProblemCode::RootMissing)
    })
    .await;
    host.assert_quiet("an unmounted tree is not a deleted one")
        .await;
    assert_eq!(host.stored().unwrap().entries.len(), 1);
    fs::rename(&away, host.root()).unwrap();
    host.until("healthy again", |host| host.problem().is_none())
        .await;
    host.write("b.txt", "x");
    assert_eq!(paths(&host.next().await), ["b.txt"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_large_tree_blocks_nobody_and_a_removal_ends_its_walk() {
    let host = Host::new();
    for n in 0..3_000 {
        fs::write(host.root().join(format!("{n}.txt")), "x").unwrap();
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let began = Instant::now();
    host.daemon.upsert(&host.catching_up()).unwrap();
    assert!(host.daemon.remove(&FileWatchKey::new("wf", "t")));
    let removed = began.elapsed();
    tokio::time::sleep(QUIET).await;
    assert_eq!(host.stored(), None, "nothing is written after the removal");
    host.daemon.upsert(&host.catching_up()).unwrap();
    host.listed(3_000).await;
    assert!(removed < Duration::from_secs(1), "took {removed:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tree_too_large_to_remember_says_so_and_is_still_watched() {
    let host = Host::new();
    for n in 0..changes::MAX_TRACKED_PATHS + 10 {
        fs::write(host.root().join(format!("{n}.txt")), "x").unwrap();
    }
    host.write("few.md", "x");
    host.watch(&host.catching_up()).await;
    host.until("the shortfall is said", |host| {
        host.problem() == Some(FileWatchProblemCode::TooManyFiles)
    })
    .await;
    assert_eq!(host.stored(), None, "half a listing would report deletions");
    host.write("new.md", "x");
    let event = host.next().await;
    assert_eq!(paths(&event), ["new.md"]);
    host.admit(&event, None);
    assert_eq!(host.problem(), Some(FileWatchProblemCode::TooManyFiles));

    let narrower = RegisterTriggerInput {
        file_watch_globs: Some(vec!["*.md".into()]),
        ..host.catching_up()
    };
    host.watch(&narrower).await;
    host.listed(2).await;
    assert_eq!(host.problem(), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_registration_stops_the_watch_it_was_to_replace() {
    let host = Host::new();
    host.watch(&host.input("wf")).await;
    let refused = RegisterTriggerInput {
        file_watch_globs: Some(vec!["[".into()]),
        ..host.input("wf")
    };
    assert!(host.daemon.upsert(&refused).is_err());
    assert!(host.daemon.is_empty());
    host.write("a.txt", "x");
    host.assert_quiet("nothing watches").await;

    host.watch(&host.input("wf")).await;
    host.daemon
        .upsert(&RegisterTriggerInput {
            enabled: false,
            ..host.input("wf")
        })
        .unwrap();
    assert!(host.daemon.is_empty());
}
