//! `trigger.file.watch` daemon.
//!
//! A filesystem watcher cannot live in the renderer. The `notify` crate is
//! native, and a webview reload would drop every watch, so a trigger whose
//! whole point is to fire while the app sits in the tray has to run here,
//! beside the cron daemon and the webhook router. `WorkflowState` is
//! host-neutral (`lib.rs` builds one on the desktop, `headless/mod.rs` builds
//! one on the cloud brain, each with its own `TriggerEmitter`), so one
//! implementation serves both.
//!
//! ## One occurrence at a time
//!
//! ```text
//!   changes ─▶ batch ─▶ offered ─▶ a run has it ─▶ it ended ─▶ judged ─┐
//!     ▲          (again until answered)   (asked every minute)         │
//!     └──────────── changes that were not the run's own ───────────────┘
//! ```
//!
//! A batch goes out when nothing changed for `debounce_ms`, or when its first
//! change is `max_wait_ms` old. It is offered until the runtime answers, so an
//! event sent before anybody listens is late, not lost.
//!
//! A workflow writes files through many seams that do not cooperate: file
//! nodes, terminals, git, an agent turn, a plugin. So the watch fires nothing
//! while the run it started is going, however long that run is queued, waits or
//! is resumed after a restart. Changes seen meanwhile are kept, and judged when
//! the run ended (`attribution.rs`).
//!
//! ## What survives a restart
//!
//! With `catch_up_on_start` the daemon keeps a listing of the tree and compares
//! it at the next start. The listing only takes over changes that a run
//! accepted or that were deliberately passed over, so a crash repeats a change
//! rather than losing it. The run a watch waits for is stored in any case.

mod attribution;
mod changes;
mod config;
mod filter;
mod state;
mod tree;
mod worker;

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::Mutex;
use tokio::sync::Notify;
use tokio::task::JoinHandle;

use changes::ChangeKind;
pub use config::FileWatchConfig;
use filter::WatchFilter;
use state::WatchState;
pub use tree::{FileStamp, StoredListing};

use crate::workflow::run_mirror::{MirrorError, RunMirror};
use crate::workflow::triggers::cron_daemon::TriggerEmitter;
use crate::workflow::types::{
    FileWatchAnswer, FileWatchProblemCode, FileWatchStatus, RegisterTriggerInput, TriggerBinding,
};

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Node ids repeat in every copy of a workflow, so neither part names a watch
/// alone.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FileWatchKey {
    pub workflow_id: String,
    pub trigger_id: String,
}

impl FileWatchKey {
    pub fn new(workflow_id: &str, trigger_id: &str) -> Self {
        Self {
            workflow_id: workflow_id.to_string(),
            trigger_id: trigger_id.to_string(),
        }
    }
}

/// One watched tree, shared by the watcher's thread, the worker and the daemon.
struct Watch {
    key: FileWatchKey,
    config: FileWatchConfig,
    binding: Option<TriggerBinding>,
    filter: WatchFilter,
    state: Mutex<WatchState>,
    wake: Notify,
    stopped: AtomicBool,
    /// Set before its listing is deleted: nothing may write one afterwards.
    forgotten: AtomicBool,
    /// Taken out by [`Watch::stop`]: dropping a watcher joins its thread, which
    /// must not happen on that thread.
    watcher: Mutex<Option<RecommendedWatcher>>,
}

impl Watch {
    fn start_watcher(self: &Arc<Self>) -> Result<(), (FileWatchProblemCode, String)> {
        let watch = Arc::downgrade(self);
        let options = notify::Config::default().with_follow_symlinks(false);
        let failed = |error: notify::Error| {
            let code = if self.config.root.exists() {
                FileWatchProblemCode::WatchFailed
            } else {
                FileWatchProblemCode::RootMissing
            };
            (code, error.to_string())
        };
        let mut watcher = RecommendedWatcher::new(
            move |event| {
                if let Some(watch) = watch.upgrade() {
                    watch.receive(event);
                }
            },
            options,
        )
        .map_err(failed)?;
        let mode = if self.config.recursive {
            RecursiveMode::Recursive
        } else {
            RecursiveMode::NonRecursive
        };
        watcher.watch(&self.config.root, mode).map_err(failed)?;
        // The one it replaces keeps reporting until this one does.
        let replaced = self.watcher.lock().replace(watcher);
        drop(replaced);
        Ok(())
    }

    fn receive(&self, event: notify::Result<notify::Event>) {
        if self.stopped.load(Ordering::Relaxed) {
            return;
        }
        let now = now_ms();
        match event {
            Err(error) => self.state.lock().watch_failed(
                FileWatchProblemCode::WatchFailed,
                Some(error.to_string()),
                now,
            ),
            Ok(event) if event.need_rescan() => self.state.lock().events_lost(now),
            Ok(event) => {
                let Some(kind) = ChangeKind::of(&event.kind) else {
                    return;
                };
                for path in &event.paths {
                    self.receive_path(path, kind, now);
                }
            }
        }
        self.wake.notify_one();
    }

    fn receive_path(&self, path: &Path, kind: ChangeKind, now: i64) {
        let went = matches!(kind, ChangeKind::Removed | ChangeKind::Renamed);
        let Some(rel) = self.filter.relative(path) else {
            // The system goes on watching the directory that was here, not the
            // one that takes its place.
            if went && path == self.config.root {
                self.state
                    .lock()
                    .watch_failed(FileWatchProblemCode::RootMissing, None, now);
            }
            return;
        };
        if self.filter.is_rule_file(&rel) {
            self.filter.reload_rules();
        }
        let meta = std::fs::symlink_metadata(path).ok();
        if meta.as_ref().is_some_and(|meta| meta.is_dir()) {
            let appeared = matches!(kind, ChangeKind::Created | ChangeKind::Renamed);
            if appeared && self.filter.admits_dir(&rel) {
                self.state.lock().directory_appeared(rel, kind, now);
            }
            return;
        }
        let admitted = self.filter.admits(&rel);
        let maybe_directory = went && meta.is_none() && self.filter.admits_dir(&rel);
        if !admitted && !maybe_directory {
            return;
        }
        let mut state = self.state.lock();
        if maybe_directory {
            state.vanished(rel.clone(), kind, now);
        }
        if admitted {
            state.changed(rel, kind, self.config.wanted.contains(kind), now);
        }
    }

    fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        let watcher = self.watcher.lock().take();
        drop(watcher);
        self.wake.notify_one();
    }

    fn status(&self) -> FileWatchStatus {
        let state = self.state.lock();
        FileWatchStatus {
            workflow_id: self.key.workflow_id.clone(),
            trigger_id: self.key.trigger_id.clone(),
            root: self.config.root.to_string_lossy().into_owned(),
            run_id: state.run_id().map(str::to_string),
            problem: state.problem().cloned(),
        }
    }
}

struct Registration {
    watch: Arc<Watch>,
    worker: JoinHandle<()>,
}

/// One daemon per process, hung off `WorkflowState`.
pub struct FileWatchDaemon {
    registrations: Mutex<HashMap<FileWatchKey, Registration>>,
    store: Arc<RunMirror>,
    emitter: Arc<dyn TriggerEmitter>,
}

impl FileWatchDaemon {
    pub fn new(store: Arc<RunMirror>, emitter: Arc<dyn TriggerEmitter>) -> Self {
        Self {
            registrations: Mutex::default(),
            store,
            emitter,
        }
    }

    pub fn len(&self) -> usize {
        self.registrations.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Register a watch, or replace the one of the same workflow and node. The
    /// replacement goes on where the old one was: the run it waits for, the
    /// occurrence on offer and the changes not fired yet carry over. A refused
    /// registration leaves nothing watching.
    pub fn upsert(&self, input: &RegisterTriggerInput) -> Result<(), String> {
        let key = FileWatchKey::new(&input.workflow_id, &input.trigger_id);
        if !input.enabled {
            self.remove(&key);
            return Ok(());
        }
        self.register(key.clone(), input).inspect_err(|_| {
            let refused = self.registrations.lock().remove(&key);
            if let Some(old) = refused {
                old.watch.stop();
            }
        })
    }

    fn register(&self, key: FileWatchKey, input: &RegisterTriggerInput) -> Result<(), String> {
        let config = FileWatchConfig::from_input(input)?;
        // Every save and publish registers again; a watch that already does
        // what is asked just says how it is.
        let current = self
            .registrations
            .lock()
            .get(&key)
            .map(|it| it.watch.clone())
            .filter(|watch| watch.config == config && watch.binding == input.binding);
        if let Some(watch) = current {
            let status = watch.status();
            let broken = status.problem.as_ref().is_some_and(|problem| {
                matches!(
                    problem.code,
                    FileWatchProblemCode::WatchFailed | FileWatchProblemCode::RootMissing
                )
            });
            if !broken {
                self.emitter.emit_file_watch_status(status);
                return Ok(());
            }
        }
        let held = self
            .store
            .file_watch_run(&key)
            .map_err(|error| format!("trigger.file.watch cannot read its state: {error}"))?;
        let now = now_ms();
        let watch = Arc::new(Watch {
            filter: WatchFilter::new(&config)?,
            state: Mutex::new(WatchState::new(config.catch_up_on_start, held, now)),
            binding: input.binding.clone(),
            key: key.clone(),
            config,
            wake: Notify::new(),
            stopped: AtomicBool::new(false),
            forgotten: AtomicBool::new(false),
            watcher: Mutex::new(None),
        });
        if !watch.config.catch_up_on_start {
            self.forget_listing(&key);
        }
        watch.start_watcher().map_err(|(_, detail)| {
            format!(
                "trigger.file.watch cannot watch {}: {detail}",
                watch.config.root.display()
            )
        })?;

        let mut registrations = self.registrations.lock();
        let previous = registrations.remove(&key).map(|old| {
            old.watch.stop();
            let state = std::mem::replace(
                &mut *old.watch.state.lock(),
                WatchState::new(false, None, now),
            );
            let same_root = old.watch.config.root == watch.config.root;
            let same_files = same_root && old.watch.config.coverage() == watch.config.coverage();
            watch.state.lock().take_over(state, same_root, same_files);
            old.worker
        });
        let worker = worker::spawn(
            watch.clone(),
            self.store.clone(),
            self.emitter.clone(),
            previous,
        );
        registrations.insert(key, Registration { watch, worker });
        Ok(())
    }

    /// What the runtime says about an occurrence or about the run it started.
    /// An answer to anything but what the watch waits for changes nothing.
    pub fn answer(&self, key: &FileWatchKey, answer: FileWatchAnswer) -> Result<(), MirrorError> {
        let watch = self
            .registrations
            .lock()
            .get(key)
            .map(|it| it.watch.clone());
        match answer {
            FileWatchAnswer::Admitted {
                occurrence_key,
                run_id,
            } => {
                let held = match &watch {
                    Some(watch) => watch
                        .state
                        .lock()
                        .admitted(&occurrence_key, run_id, now_ms()),
                    // Unregistered since: the run still writes below the root,
                    // and the next registration has to wait for it.
                    None => run_id.map(|run_id| (run_id, false)),
                };
                if let Some((run_id, follow_up)) = held {
                    self.store.hold_file_watch_run(key, &run_id, follow_up)?;
                }
            }
            FileWatchAnswer::Skipped { occurrence_key } => {
                if let Some(watch) = &watch {
                    watch.state.lock().skipped(&occurrence_key);
                }
            }
            FileWatchAnswer::Ended { run_id, writes } => {
                let waited_for = watch
                    .as_ref()
                    .is_some_and(|watch| watch.state.lock().ended(&run_id, writes, now_ms()));
                if !waited_for {
                    self.store.release_file_watch_run(key, &run_id)?;
                }
            }
        }
        if let Some(watch) = watch {
            watch.wake.notify_one();
        }
        Ok(())
    }

    /// Stop a watch and forget its tree. The run it waits for is not forgotten:
    /// a watch that comes back while that run is going must not hear it.
    pub fn remove(&self, key: &FileWatchKey) -> bool {
        let Some(old) = self.registrations.lock().remove(key) else {
            // Nothing was watching, so nobody stopped anything: a listing kept
            // from before a refused registration stays for the next one.
            return false;
        };
        old.watch.forgotten.store(true, Ordering::Relaxed);
        old.watch.stop();
        self.forget_listing(key);
        true
    }

    fn forget_listing(&self, key: &FileWatchKey) {
        if let Err(error) = self.store.forget_file_watch_listing(key) {
            log::warn!(
                "trigger.file.watch {}: its stored listing was not removed: {error}",
                key.trigger_id
            );
        }
    }
}

impl Drop for FileWatchDaemon {
    fn drop(&mut self) {
        for registration in self.registrations.get_mut().values() {
            registration.watch.stop();
        }
    }
}

#[cfg(test)]
#[path = "file_watch/tests.rs"]
mod tests;
