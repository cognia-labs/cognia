//! The task behind one watch: does what [`WatchState::poll`] asks, and keeps
//! the disk and the database off the async threads.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::json;
use tokio::task::JoinHandle;

use super::attribution::{Author, RunWrites};
use super::changes::{ChangeKind, ChangeSet, PathChange, MAX_TRACKED_PATHS};
use super::state::{Accounts, Ended, Judged, ListingWrite, Moves, Offer, Step, WatchState};
use super::tree::{
    compare, read_file, root_id, walk_tree, FoundFile, ListingUpdate, Shortfall, StoredListing,
};
use super::{now_ms, Watch};
use crate::workflow::run_mirror::{MirrorError, RunMirror};
use crate::workflow::triggers::cron_daemon::TriggerEmitter;
use crate::workflow::types::{FileWatchProblemCode, FileWatchStatus, TriggerEvent};

/// Paths one occurrence names. The counts cover all of them.
const NAMED_PATHS: usize = 100;
/// Shortest time a step's writes may trail its return.
const SHORTEST_GRACE_MS: u64 = 1_000;
const AFTER_A_PANIC: Duration = Duration::from_secs(5);

struct Worker {
    watch: Arc<Watch>,
    store: Arc<RunMirror>,
    emitter: Arc<dyn TriggerEmitter>,
    said: Mutex<Option<FileWatchStatus>>,
    /// Whether this process has compared the stored listing before. Only the
    /// first time does the difference date from while it was not running.
    compared: Mutex<bool>,
}

/// `previous` is the worker of the registration this one replaces. It finishes
/// what it is doing first, so the two never write the listing out of order.
pub(super) fn spawn(
    watch: Arc<Watch>,
    store: Arc<RunMirror>,
    emitter: Arc<dyn TriggerEmitter>,
    previous: Option<JoinHandle<()>>,
) -> JoinHandle<()> {
    let worker = Arc::new(Worker {
        watch,
        store,
        emitter,
        said: Mutex::default(),
        compared: Mutex::new(previous.is_some()),
    });
    cognia_core::rt::spawn(async move {
        if let Some(previous) = previous {
            let _ = previous.await;
        }
        worker.run().await;
    })
}

impl Worker {
    async fn run(self: Arc<Self>) {
        while !self.stopped() {
            // The guard is gone before the next `.await`: it is not `Send`.
            let step = self.state(|state| state.poll(&self.watch.config, now_ms()));
            match step {
                Step::Wait(delay) => {
                    self.say_status(false);
                    let woken = self.watch.wake.notified();
                    match delay {
                        Some(ms) => {
                            let _ = tokio::time::timeout(Duration::from_millis(ms), woken).await;
                        }
                        None => woken.await,
                    }
                }
                step => {
                    let worker = self.clone();
                    let done = tokio::task::spawn_blocking(move || worker.perform(step)).await;
                    if let Err(error) = done {
                        if error.is_cancelled() {
                            return;
                        }
                        log::error!("trigger.file.watch {}: {error}", self.trigger());
                        // A step that panics is asked for again.
                        tokio::time::sleep(AFTER_A_PANIC).await;
                    }
                }
            }
        }
    }

    fn perform(&self, step: Step) {
        match step {
            Step::Wait(_) => {}
            Step::Store(write) => self.store(write),
            Step::Watch => self.watch_again(),
            Step::Expand(moves) => self.expand(moves),
            Step::Compare => self.compare(),
            Step::Account(paths) => self.account(paths),
            Step::Prepare(batch) => self.prepare(&batch),
            Step::Judge(ended) => self.judge(&ended),
            Step::Emit(event) => self.emitter.emit(*event),
            Step::Ask => self.say_status(true),
        }
    }

    fn stopped(&self) -> bool {
        self.watch.stopped.load(Ordering::Relaxed)
    }

    fn state<T>(&self, use_it: impl FnOnce(&mut WatchState) -> T) -> T {
        use_it(&mut self.watch.state.lock())
    }

    fn trigger(&self) -> &str {
        &self.watch.key.trigger_id
    }

    fn root(&self) -> &Path {
        &self.watch.config.root
    }

    fn read(&self, rel: &Path) -> Option<FoundFile> {
        read_file(&self.watch.filter.absolute(rel))
    }

    fn say_status(&self, again: bool) {
        let status = self.watch.status();
        let mut said = self.said.lock();
        if again || said.as_ref() != Some(&status) {
            *said = Some(status.clone());
            self.emitter.emit_file_watch_status(status);
        }
    }

    fn store(&self, write: ListingWrite) {
        let key = &self.watch.key;
        let done = match write {
            ListingWrite::Release(run_id) => self.store.release_file_watch_run(key, &run_id),
            _ if self.watch.forgotten.load(Ordering::Relaxed) => return,
            ListingWrite::Update { listed_at, entries } => self
                .store
                .update_file_watch_listing(key, listed_at, &entries),
            ListingWrite::Replace(listing) => self.store.replace_file_watch_listing(key, &listing),
            ListingWrite::Forget => self.store.forget_file_watch_listing(key),
        };
        self.listing_result(done);
    }

    fn listing_result<T>(&self, result: Result<T, MirrorError>) -> Option<T> {
        match result {
            Ok(value) => Some(value),
            Err(error) => {
                log::warn!("trigger.file.watch {}: {error}", self.trigger());
                self.state(|state| state.listing_failed(error.to_string(), now_ms()));
                None
            }
        }
    }

    fn watch_again(&self) {
        let started = self.watch.start_watcher();
        // Between the old watcher's last event and the new one's first, or
        // without any, only a look at the tree tells what changed.
        self.state(|state| {
            match started {
                Ok(()) => state.watch_restarted(),
                Err((code, detail)) => state.watch_failed(code, Some(detail), now_ms()),
            }
            state.compare_again();
        });
    }

    /// Name the files of directories that came or went as a whole. The system
    /// reports only the directory when one is moved, and Linux misses files
    /// that were written before it began to watch a new one.
    fn expand(&self, moves: Moves) {
        for (dir, (kind, at)) in moves.appeared {
            let mut files = Vec::new();
            for entry in ignore::WalkBuilder::new(self.watch.filter.absolute(&dir))
                .standard_filters(false)
                .filter_entry(|entry| entry.file_name() != ".git")
                .build()
                .flatten()
            {
                if self.stopped() {
                    return;
                }
                if files.len() >= MAX_TRACKED_PATHS {
                    self.state(|state| state.events_lost(now_ms()));
                    break;
                }
                if entry.file_type().is_some_and(|kind| kind.is_dir()) {
                    continue;
                }
                files.extend(
                    self.watch
                        .filter
                        .relative(entry.path())
                        .filter(|rel| self.watch.filter.admits(rel)),
                );
            }
            self.moved(files, kind, at);
        }
        for (path, (kind, at)) in moves.vanished {
            let below = self
                .store
                .file_watch_listed_below(&self.watch.key, &path)
                .unwrap_or_default();
            if !below.is_empty() {
                self.state(|state| state.was_directory(&path));
                self.moved(below, kind, at);
            }
        }
    }

    fn moved(&self, files: Vec<PathBuf>, kind: ChangeKind, at: i64) {
        let asked = self.watch.config.wanted.contains(kind);
        self.state(|state| {
            for path in files {
                state.moved(path, kind, asked, at, now_ms());
            }
        });
    }

    fn account(&self, paths: impl IntoIterator<Item = PathBuf>) {
        let started = now_ms();
        let entries = paths
            .into_iter()
            .filter(|path| self.watch.filter.admits(path))
            .filter_map(|path| self.entry(path, started))
            .collect();
        self.state(|state| state.account(Accounts::Paths(entries)));
    }

    /// The listing entry for `path`, unless it changed after `until`: that
    /// change has an event of its own on the way.
    fn entry(&self, path: PathBuf, until: i64) -> Option<(PathBuf, Option<super::FileStamp>)> {
        let file = self.read(&path);
        entry_of(path, file.as_ref(), until)
    }

    /// Look at the whole tree: at the start, after lost events, and after the
    /// watcher had to be started again.
    fn compare(&self) {
        let started = now_ms();
        let id = match root_id(self.root()) {
            Ok(id) => id,
            Err(error) => {
                self.state(|state| {
                    state.watch_failed(
                        FileWatchProblemCode::RootMissing,
                        Some(error.to_string()),
                        started,
                    )
                });
                return;
            }
        };
        self.watch.filter.reload_rules();
        if self.state(|state| state.keeps_listing) {
            self.compare_listing(started, id);
        } else {
            self.compare_dates(started);
        }
    }

    fn compare_listing(&self, started: i64, id: Option<u64>) {
        let walk = match walk_tree(&self.watch.filter, &self.watch.stopped, |_| true) {
            None => return,
            Some(walk) => walk,
        };
        if walk.shortfall == Some(Shortfall::TooManyFiles) {
            self.state(|state| state.drop_listing(started));
            return self.compare_dates(started);
        }
        let Some(stored) = self.listing_result(self.store.file_watch_listing(&self.watch.key))
        else {
            return self.compare_dates(started);
        };
        let coverage = self.watch.config.coverage();
        let root = self.root().to_string_lossy().into_owned();
        let known =
            stored.filter(|it| it.root == root && it.root_id == id && it.coverage == coverage);
        let unreadable = unreadable(&walk.shortfall);
        let Some(known) = known else {
            // The first look, or another tree than last time: nothing in it is
            // news except what changed while this watch was looking.
            let since = self.state(|state| state.known_through());
            self.state(|state| {
                for (path, file) in &walk.files {
                    self.found_by_date(state, path, file, since);
                }
                let mut entries = walk.listing();
                state.keep_news_out(&mut entries);
                state.account(Accounts::Tree(StoredListing {
                    root,
                    root_id: id,
                    coverage,
                    listed_at: started,
                    entries,
                }));
                state.compared(started, unreadable, false, None);
            });
            *self.compared.lock() = true;
            return;
        };

        let comparison = compare(&known.entries, known.listed_at, &walk, &self.watch.filter);
        let first = !std::mem::replace(&mut *self.compared.lock(), true);
        let mut accounts: ListingUpdate = comparison.corrections;
        self.state(|state| {
            let on_offer = state.on_offer();
            for difference in comparison.differences {
                let stamp = walk.files.get(&difference.path).map(|file| file.stamp);
                if on_offer.get(&difference.path) == Some(&stamp) {
                    continue;
                }
                if self.watch.config.wanted.contains(difference.kind) {
                    state.found(difference.path, difference.kind, difference.at, now_ms());
                } else {
                    accounts.push((difference.path, stamp));
                }
            }
            state.account(Accounts::Paths(accounts));
            state.compared(started, unreadable, false, first.then_some(known.listed_at));
        });
    }

    /// Without a listing the files' own dates are all there is, and a deleted
    /// file has none.
    fn compare_dates(&self, started: i64) {
        let since = self.state(|state| state.known_through());
        let Some(walk) = walk_tree(&self.watch.filter, &self.watch.stopped, |file| {
            file.changed_at > since
        }) else {
            return;
        };
        let deletions_unknown = self.watch.config.wanted.contains(ChangeKind::Removed);
        self.state(|state| {
            for (path, file) in &walk.files {
                self.found_by_date(state, path, file, since);
            }
            if walk.shortfall != Some(Shortfall::TooManyFiles) {
                let unreadable = unreadable(&walk.shortfall);
                state.compared(started, unreadable, deletions_unknown, None);
            }
        });
    }

    fn found_by_date(&self, state: &mut WatchState, path: &Path, file: &FoundFile, since: i64) {
        if file.changed_at <= since {
            return;
        }
        let kind = if file.born_at.is_some_and(|at| at > since) {
            ChangeKind::Created
        } else {
            ChangeKind::Modified
        };
        if self.watch.config.wanted.contains(kind) {
            state.found(path.to_path_buf(), kind, Some(file.changed_at), now_ms());
        }
    }

    fn prepare(&self, batch: &ChangeSet) {
        let cut = now_ms();
        let wanted = self.watch.config.wanted;
        let mut silent: ListingUpdate = Vec::new();
        let mut told: ListingUpdate = Vec::new();
        let mut counts: BTreeMap<&'static str, u64> = BTreeMap::new();
        let mut named = Vec::new();
        let mut follow_up = true;
        for (path, change) in &batch.paths {
            // The ignore rules may have changed since.
            if !self.watch.filter.admits(path) {
                silent.push((path.clone(), None));
                continue;
            }
            let file = self.read(path);
            let entry = entry_of(path.clone(), file.as_ref(), cut);
            let Some(kind) = what_became(change, file.is_some(), wanted) else {
                silent.extend(entry);
                continue;
            };
            told.extend(entry);
            *counts.entry(kind.as_str()).or_default() += 1;
            follow_up &= change.doubtful;
            if named.len() < NAMED_PATHS {
                named.push(path.to_string_lossy().replace('\\', "/"));
            }
        }
        let mut changed: u64 = counts.values().sum();
        let mut accounts = Accounts::Paths(told);
        if let Some((change, count)) = batch.unnamed {
            changed += count;
            follow_up &= change.doubtful;
            if let Some(kind) = change.kinds.primary().filter(|_| counts.is_empty()) {
                counts.insert(kind.as_str(), count);
            }
            if let Some(listing) = self.listing_now(cut) {
                accounts = Accounts::Tree(listing);
            }
        }
        // The word for the whole batch: what most of it was.
        let kind = ChangeKind::ALL
            .into_iter()
            .rev()
            .max_by_key(|kind| counts.get(kind.as_str()).copied().unwrap_or(0));
        let offer = (changed > 0).then(|| {
            let key = format!("file-watch:{}", uuid::Uuid::now_v7());
            let (own, catch_up_since) =
                self.state(|state| (state.own_since_fire(), state.catch_up_since()));
            let mut payload = json!({
                "root": self.root().to_string_lossy(),
                "eventKind": kind.map(ChangeKind::as_str),
                "changedCount": changed,
                "counts": counts,
                "paths": named,
                "suppressedSince": own,
                "catchUp": catch_up_since.is_some(),
                "followUp": follow_up,
            });
            if let Some(since) = catch_up_since {
                payload["since"] = json!(since);
            }
            Offer {
                follow_up,
                accounts,
                event: TriggerEvent {
                    workflow_id: self.watch.key.workflow_id.clone(),
                    kind: "trigger.file.watch".into(),
                    trigger_id: Some(self.watch.key.trigger_id.clone()),
                    payload,
                    origin_at: cut,
                    occurrence_key: Some(key.clone()),
                    binding: self.watch.binding.clone(),
                },
                key,
            }
        });
        self.state(|state| state.prepared(offer, silent, now_ms()));
    }

    /// The tree as it is, for a batch with more paths than were kept apart.
    /// Files that changed after `until` are left out and reported again.
    fn listing_now(&self, until: i64) -> Option<StoredListing> {
        if !self.state(|state| state.keeps_listing) {
            return None;
        }
        let walk = walk_tree(&self.watch.filter, &self.watch.stopped, |file| {
            file.changed_at <= until
        })?;
        if walk.shortfall == Some(Shortfall::TooManyFiles) {
            self.state(|state| state.drop_listing(until));
            return None;
        }
        Some(StoredListing {
            root: self.root().to_string_lossy().into_owned(),
            root_id: root_id(self.root()).ok()?,
            coverage: self.watch.config.coverage(),
            listed_at: until,
            entries: walk.listing(),
        })
    }

    fn judge(&self, ended: &Ended) {
        let now = now_ms();
        let grace = self.watch.config.settle_ms.max(SHORTEST_GRACE_MS) as i64;
        let writes = RunWrites::new(ended.writes.clone(), self.root(), grace);
        let own_paths = self.state(|state| state.own_paths());
        let mut judged = Judged::default();
        let mut entries: ListingUpdate = Vec::new();
        for (path, change) in &ended.changes.paths {
            let file = self.read(path);
            let author = match writes.author(Some(path), change, file.as_ref()) {
                Author::Unknown if own_paths.contains(path) => Author::Run,
                // Only doubtful changes started this run. Firing for its own
                // doubtful ones would go on forever.
                Author::Unknown if ended.follow_up => {
                    judged.learned.push(path.clone());
                    Author::Run
                }
                author => author,
            };
            if author == Author::Run {
                judged.own += 1;
                entries.extend(entry_of(path.clone(), file.as_ref(), now));
            } else {
                let change = PathChange {
                    doubtful: author == Author::Unknown,
                    ..*change
                };
                judged.others.add(path.clone(), change, now);
            }
        }
        judged.accounts = Accounts::Paths(entries);
        if let Some((change, count)) = ended.changes.unnamed {
            match writes.author(None, &change, None) {
                Author::Unknown if ended.follow_up => judged.own += count,
                author => {
                    let change = PathChange {
                        doubtful: author != Author::SomebodyElse,
                        ..change
                    };
                    judged.others.add_unnamed(change, count, now);
                }
            }
            if let Some(mut listing) = self.listing_now(now) {
                for path in judged.others.paths.keys() {
                    listing.entries.remove(path);
                }
                judged.accounts = Accounts::Tree(listing);
            }
        }
        self.state(|state| state.judged(judged));
    }
}

fn entry_of(
    path: PathBuf,
    file: Option<&FoundFile>,
    until: i64,
) -> Option<(PathBuf, Option<super::FileStamp>)> {
    file.is_none_or(|file| file.changed_at <= until)
        .then(|| (path, file.map(|file| file.stamp)))
}

/// What to call a path's change, or `None` when it is not one the author asked
/// about. The system repeats earlier flags of a path it reported recently, so
/// a file that is there was not removed: it was replaced.
fn what_became(
    change: &PathChange,
    exists: bool,
    wanted: super::changes::Kinds,
) -> Option<ChangeKind> {
    let mut kinds = change.kinds;
    if exists && kinds.contains(ChangeKind::Removed) {
        kinds = kinds
            .without(ChangeKind::Removed)
            .with(ChangeKind::Modified);
    }
    kinds.only(wanted).primary()
}

fn unreadable(shortfall: &Option<Shortfall>) -> Option<String> {
    match shortfall {
        Some(Shortfall::Unreadable(paths)) => paths
            .first()
            .map(|path| path.to_string_lossy().into_owned()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::super::changes::Kinds;
    use super::super::tree::FileStamp;
    use super::*;

    fn change(kinds: &[ChangeKind]) -> PathChange {
        let mut change = PathChange::seen(kinds[0], 1);
        for kind in kinds {
            change.kinds = change.kinds.with(*kind);
        }
        change
    }

    fn wanted(kinds: &[ChangeKind]) -> Kinds {
        kinds
            .iter()
            .fold(Kinds::default(), |all, kind| all.with(*kind))
    }

    #[test]
    fn a_path_is_reported_as_what_was_asked_about_or_not_at_all() {
        use ChangeKind::{Created, Modified, Removed};
        let everything = wanted(&ChangeKind::ALL);
        // Replaced by an editor: gone for a moment, there now.
        let replaced = change(&[Removed, Created]);
        assert_ne!(what_became(&replaced, true, everything), Some(Removed));
        assert_eq!(what_became(&replaced, true, wanted(&[Removed])), None);
        assert_eq!(
            what_became(&replaced, true, wanted(&[Modified])),
            Some(Modified)
        );
        let removed = change(&[Modified, Removed]);
        assert_eq!(
            what_became(&removed, false, wanted(&[Removed])),
            Some(Removed)
        );
        assert_eq!(what_became(&removed, false, wanted(&[Created])), None);
    }

    #[test]
    fn a_listing_entry_leaves_out_what_changed_after_the_batch_was_cut() {
        let stamp = FileStamp {
            modified_ms: 5,
            size: 1,
            file_id: None,
        };
        let file = FoundFile {
            stamp,
            changed_at: 10,
            born_at: None,
        };
        let path = PathBuf::from("a");
        assert_eq!(
            entry_of(path.clone(), Some(&file), 10),
            Some((path.clone(), Some(stamp)))
        );
        assert_eq!(entry_of(path.clone(), Some(&file), 9), None);
        assert_eq!(entry_of(path.clone(), None, 0), Some((path, None)));
    }
}
