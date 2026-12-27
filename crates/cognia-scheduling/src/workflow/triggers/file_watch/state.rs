//! Where one watch is, as a pure state machine: events and answers change it,
//! [`WatchState::poll`] says what the worker does next.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;

use super::changes::{ChangeKind, ChangeSet, PathChange, MAX_TRACKED_PATHS};
use super::config::FileWatchConfig;
use super::tree::{FileStamp, Listing, ListingUpdate, StoredListing};
use crate::workflow::types::{
    FileWatchProblem, FileWatchProblemCode, RunWriteWindow, TriggerEvent,
};

/// When an occurrence nobody answered is offered again; the last one repeats.
const OFFER_AGAIN_MS: [i64; 5] = [15_000, 30_000, 60_000, 120_000, 300_000];
/// Offers without an answer before the watch says nobody takes its events.
const OFFERS_BEFORE_COMPLAINT: usize = 3;
/// How often a waiting watch asks whether its run has ended.
const ASK_AGAIN_MS: i64 = 60_000;
/// When a failed system watcher is started again; the last one repeats.
const WATCH_AGAIN_MS: [i64; 4] = [200, 5_000, 30_000, 60_000];
/// How long changes the author did not ask about wait to reach the listing.
const ACCOUNT_AFTER_MS: i64 = 5_000;
/// Events trail the change they report.
const DELIVERY_SLACK_MS: i64 = 1_000;

#[derive(Debug)]
pub(super) enum Step {
    /// Nothing to do until something changes, or for this long (ms).
    Wait(Option<u64>),
    Store(ListingWrite),
    /// Start the system watcher again.
    Watch,
    /// Directories that appeared or went as a whole: name their files.
    Expand(Moves),
    /// Compare the tree with what is known of it.
    Compare,
    /// Bring the listing up to date for changes nobody asked about.
    Account(BTreeSet<PathBuf>),
    /// Turn these changes into one occurrence.
    Prepare(Arc<ChangeSet>),
    /// Tell the changes the ended run made from everybody else's.
    Judge(Arc<Ended>),
    Emit(Box<TriggerEvent>),
    /// Say again which run this watch waits for.
    Ask,
}

/// Directories that appeared and paths that went, with how and when.
#[derive(Debug, Default, Clone)]
pub(super) struct Moves {
    pub appeared: BTreeMap<PathBuf, (ChangeKind, i64)>,
    pub vanished: BTreeMap<PathBuf, (ChangeKind, i64)>,
}

impl Moves {
    fn is_empty(&self) -> bool {
        self.appeared.is_empty() && self.vanished.is_empty()
    }
}

#[derive(Debug, Clone)]
pub(super) enum ListingWrite {
    Update {
        listed_at: i64,
        entries: ListingUpdate,
    },
    Replace(StoredListing),
    Forget,
    /// The run is over and its changes are accounted for.
    Release(String),
}

/// One occurrence and what accepting it accounts for.
#[derive(Debug)]
pub(super) struct Offer {
    pub key: String,
    pub event: TriggerEvent,
    pub follow_up: bool,
    pub accounts: Accounts,
}

/// What the listing takes over once its changes are settled.
#[derive(Debug, Clone)]
pub(super) enum Accounts {
    Paths(ListingUpdate),
    Tree(StoredListing),
}

impl Default for Accounts {
    fn default() -> Self {
        Self::Paths(Vec::new())
    }
}

#[derive(Debug, Clone)]
pub(super) struct Ended {
    pub run_id: String,
    pub follow_up: bool,
    pub at: i64,
    pub writes: Option<Vec<RunWriteWindow>>,
    /// Everything that changed since the batch the run was started for.
    pub changes: ChangeSet,
}

/// The verdict over an [`Ended`] run's changes.
#[derive(Debug, Default)]
pub(super) struct Judged {
    /// Fire once more for these.
    pub others: ChangeSet,
    /// Changes taken for the run's own work.
    pub own: u64,
    /// Paths this workflow evidently writes itself.
    pub learned: Vec<PathBuf>,
    pub accounts: Accounts,
}

#[derive(Debug)]
enum Current {
    Free,
    Preparing(Arc<ChangeSet>),
    Offered {
        offer: Offer,
        first_change: i64,
        offers: usize,
        again_at: i64,
    },
    Running {
        run_id: String,
        follow_up: bool,
        ask_at: i64,
    },
    Settling(Ended),
    Judging(Arc<Ended>),
}

#[derive(Debug, Default)]
struct Health {
    broken: Option<FileWatchProblem>,
    lost: Option<FileWatchProblem>,
    not_taken: Option<FileWatchProblem>,
    listing: Option<FileWatchProblem>,
    tree: Option<FileWatchProblem>,
    deletions: Option<FileWatchProblem>,
}

#[derive(Debug)]
pub(super) struct WatchState {
    current: Current,
    /// Not offered yet.
    pending: ChangeSet,
    /// Seen since the current batch was cut.
    aside: ChangeSet,
    /// The date the pending changes were compared with, if any were found so.
    catch_up_since: Option<i64>,
    moves: Moves,
    /// Changed in a way the author did not ask about.
    unasked: BTreeSet<PathBuf>,
    unasked_since: i64,
    /// Whether the tree's listing is kept, for changes made while closed.
    pub(super) keeps_listing: bool,
    writes: VecDeque<ListingWrite>,
    compare: bool,
    watch_again_at: Option<i64>,
    watch_attempts: usize,
    /// Every change up to here was seen (epoch ms).
    known_through: i64,
    last_change_at: i64,
    fired_at: Vec<i64>,
    /// Changes taken for a run's own since the last occurrence.
    own_since_fire: u64,
    /// Paths a follow-up run changed again: this workflow's own output.
    own_paths: BTreeSet<PathBuf>,
    health: Health,
}

fn problem(code: FileWatchProblemCode, detail: Option<String>, since: i64) -> FileWatchProblem {
    FileWatchProblem {
        code,
        detail,
        since,
    }
}

impl WatchState {
    /// `held` is the run an earlier process, or an earlier registration, was
    /// waiting for.
    pub fn new(keeps_listing: bool, held: Option<(String, bool)>, now: i64) -> Self {
        Self {
            current: held.map_or(Current::Free, |(run_id, follow_up)| Current::Running {
                run_id,
                follow_up,
                ask_at: now + ASK_AGAIN_MS,
            }),
            pending: ChangeSet::default(),
            aside: ChangeSet::default(),
            catch_up_since: None,
            moves: Moves::default(),
            unasked: BTreeSet::new(),
            unasked_since: 0,
            keeps_listing,
            writes: VecDeque::new(),
            compare: keeps_listing,
            watch_again_at: None,
            watch_attempts: 0,
            known_through: now,
            last_change_at: 0,
            fired_at: Vec::new(),
            own_since_fire: 0,
            own_paths: BTreeSet::new(),
            health: Health::default(),
        }
    }

    /// Continue where the registration this one replaces was. Its worker may
    /// have been in the middle of something, so the tree is compared again.
    ///
    /// Changes below another root mean nothing here; the occurrence on offer
    /// and the run it waits for stay. `same_files` is false when the watch now
    /// covers other files, whose listing starts over.
    pub fn take_over(&mut self, old: Self, same_root: bool, same_files: bool) {
        let seen_here = std::mem::take(&mut self.pending);
        let mut unsettled = ChangeSet::default();
        self.current = match old.current {
            Current::Preparing(batch) => {
                unsettled = (*batch).clone();
                Current::Free
            }
            Current::Judging(ended) => {
                unsettled = ended.changes.clone();
                Current::Settling(Ended {
                    changes: ChangeSet::default(),
                    ..(*ended).clone()
                })
            }
            Current::Offered {
                mut offer,
                first_change,
                offers,
                again_at,
            } => {
                if !same_files {
                    offer.accounts = Accounts::default();
                }
                Current::Offered {
                    offer,
                    first_change,
                    offers,
                    again_at,
                }
            }
            other => other,
        };
        self.fired_at = old.fired_at;
        self.health.not_taken = old.health.not_taken;
        if same_root {
            unsettled.merge(old.aside);
            self.pending = old.pending;
            self.catch_up_since = old.catch_up_since;
            self.known_through = self.known_through.min(old.known_through);
            self.own_paths = old.own_paths;
            self.own_since_fire = old.own_since_fire;
            self.compare = true;
        } else {
            unsettled = ChangeSet::default();
        }
        unsettled.merge(seen_here);
        match self.current {
            Current::Free => self.pending.merge(unsettled),
            _ => self.aside = unsettled,
        }
        self.writes.extend(
            old.writes
                .into_iter()
                .filter(|write| matches!(write, ListingWrite::Release(_)) || same_files),
        );
    }

    // ── What the watcher reports ───────────────────────────────────────────

    fn heard(&mut self, now: i64) {
        // A stretch with losses in it ends when the tree was compared.
        if !self.compare && self.health.lost.is_none() && self.health.broken.is_none() {
            self.known_through = now;
        }
    }

    pub fn changed(&mut self, path: PathBuf, kind: ChangeKind, asked: bool, now: i64) {
        self.heard(now);
        if asked {
            self.last_change_at = now;
            self.collect(path, PathChange::seen(kind, now), now);
        } else if self.keeps_listing {
            if self.unasked.is_empty() {
                self.unasked_since = now;
            }
            self.unasked.insert(path);
            if self.unasked.len() > MAX_TRACKED_PATHS {
                self.unasked.clear();
                self.compare = true;
            }
        }
    }

    fn collect(&mut self, path: PathBuf, change: PathChange, now: i64) {
        match self.current {
            Current::Free => self.pending.add(path, change, now),
            _ => self.aside.add(path, change, now),
        }
    }

    /// One file of a directory that moved as a whole at `at`.
    pub fn moved(&mut self, path: PathBuf, kind: ChangeKind, asked: bool, at: i64, now: i64) {
        if asked {
            self.last_change_at = now;
            self.collect(path, PathChange::seen(kind, at), now);
        } else {
            self.changed(path, kind, false, now);
        }
    }

    /// The name was a directory's, and its files are reported instead.
    pub fn was_directory(&mut self, path: &std::path::Path) {
        self.pending.paths.remove(path);
        self.aside.paths.remove(path);
    }

    pub fn directory_appeared(&mut self, path: PathBuf, kind: ChangeKind, now: i64) {
        self.heard(now);
        // The walk of the outer one finds everything in the inner.
        if !path
            .ancestors()
            .skip(1)
            .any(|dir| self.moves.appeared.contains_key(dir))
        {
            self.moves.appeared.insert(path, (kind, now));
        }
    }

    /// Something went that the patterns do not name: a directory, perhaps.
    pub fn vanished(&mut self, path: PathBuf, kind: ChangeKind, now: i64) {
        self.heard(now);
        if self.keeps_listing {
            self.moves.vanished.insert(path, (kind, now));
        }
    }

    /// The system said it dropped events.
    pub fn events_lost(&mut self, now: i64) {
        self.compare = true;
        self.health
            .lost
            .get_or_insert_with(|| problem(FileWatchProblemCode::EventsLost, None, now));
    }

    /// The watcher cannot go on by itself.
    pub fn watch_failed(&mut self, code: FileWatchProblemCode, detail: Option<String>, now: i64) {
        let since = self.health.broken.as_ref().map_or(now, |it| it.since);
        self.health.broken = Some(problem(code, detail, since));
        let delay = WATCH_AGAIN_MS[self.watch_attempts.min(WATCH_AGAIN_MS.len() - 1)];
        self.watch_again_at.get_or_insert(now + delay);
    }

    pub fn watch_restarted(&mut self) {
        self.watch_attempts = 0;
        self.health.broken = None;
    }

    pub fn compare_again(&mut self) {
        self.compare = true;
    }

    // ── What the runtime answers ───────────────────────────────────────────

    /// A run has the occurrence. Returns the run to hold on to, and whether
    /// only doubtful changes started it.
    pub fn admitted(
        &mut self,
        occurrence: &str,
        run_id: Option<String>,
        now: i64,
    ) -> Option<(String, bool)> {
        let follow_up = self.accept(occurrence)?;
        let Some(run_id) = run_id else {
            self.free();
            return None;
        };
        self.current = Current::Running {
            run_id: run_id.clone(),
            follow_up,
            ask_at: now + ASK_AGAIN_MS,
        };
        Some((run_id, follow_up))
    }

    pub fn skipped(&mut self, occurrence: &str) {
        if self.accept(occurrence).is_some() {
            self.free();
        }
    }

    /// `None` for an answer to anything but the occurrence on offer.
    fn accept(&mut self, occurrence: &str) -> Option<bool> {
        match &self.current {
            Current::Offered { offer, .. } if offer.key == occurrence => {}
            _ => return None,
        }
        let Current::Offered { offer, .. } = std::mem::replace(&mut self.current, Current::Free)
        else {
            return None;
        };
        self.health.not_taken = None;
        self.account(offer.accounts);
        Some(offer.follow_up)
    }

    /// Whether this was the run the watch waits for.
    pub fn ended(&mut self, run_id: &str, writes: Option<Vec<RunWriteWindow>>, now: i64) -> bool {
        match &self.current {
            Current::Running {
                run_id: held,
                follow_up,
                ..
            } if held == run_id => {
                self.current = Current::Settling(Ended {
                    run_id: run_id.to_string(),
                    follow_up: *follow_up,
                    at: now,
                    writes,
                    changes: ChangeSet::default(),
                });
                true
            }
            Current::Settling(ended) => ended.run_id == run_id,
            Current::Judging(ended) => ended.run_id == run_id,
            _ => false,
        }
    }

    fn free(&mut self) {
        self.current = Current::Free;
        let aside = std::mem::take(&mut self.aside);
        self.pending.merge(aside);
    }

    // ── What the worker did ────────────────────────────────────────────────

    /// The batch became an occurrence, or nothing of it was left to report.
    pub fn prepared(&mut self, offer: Option<Offer>, silent: ListingUpdate, now: i64) {
        let Current::Preparing(batch) = &self.current else {
            return;
        };
        let first_change = batch.added.map_or(now, |(first, _)| first);
        if !silent.is_empty() {
            self.account(Accounts::Paths(silent));
        }
        match offer {
            Some(offer) => {
                self.fired_at.push(now);
                self.own_since_fire = 0;
                self.catch_up_since = None;
                self.current = Current::Offered {
                    offer,
                    first_change,
                    offers: 0,
                    again_at: now,
                };
            }
            None => self.free(),
        }
    }

    pub fn judged(&mut self, judged: Judged) {
        let Current::Judging(ended) = &self.current else {
            return;
        };
        let run_id = ended.run_id.clone();
        self.own_since_fire += judged.own;
        for path in judged.learned {
            if self.own_paths.len() < MAX_TRACKED_PATHS {
                self.own_paths.insert(path);
            }
        }
        self.pending.merge(judged.others);
        self.account(judged.accounts);
        self.writes.push_back(ListingWrite::Release(run_id));
        self.free();
    }

    pub fn own_paths(&self) -> BTreeSet<PathBuf> {
        self.own_paths.clone()
    }

    /// Changes found by looking at the tree, `at` a date or undated.
    pub fn found(&mut self, path: PathBuf, kind: ChangeKind, at: Option<i64>, now: i64) {
        self.last_change_at = now;
        let change = PathChange {
            seen: at.map(|at| (at, at)),
            ..PathChange::seen(kind, now)
        };
        self.collect(path, change, now);
    }

    /// The tree was compared as it was at `started`. `catch_up_since` is set
    /// when that covers the time the app was closed.
    pub fn compared(
        &mut self,
        started: i64,
        unreadable: Option<String>,
        deletions_unknown: bool,
        catch_up_since: Option<i64>,
    ) {
        self.known_through = started;
        self.health.tree = unreadable
            .map(|detail| problem(FileWatchProblemCode::Unreadable, Some(detail), started));
        if let Some(lost) = self.health.lost.take() {
            if deletions_unknown {
                self.health.deletions = Some(problem(
                    FileWatchProblemCode::DeletionsUnknown,
                    None,
                    lost.since,
                ));
            }
        }
        if catch_up_since.is_some() && !self.pending.is_empty() {
            self.catch_up_since = catch_up_since;
        }
    }

    pub fn account(&mut self, accounts: Accounts) {
        if !self.keeps_listing {
            return;
        }
        match accounts {
            Accounts::Paths(entries) => {
                if entries.is_empty() {
                    return;
                }
                let listed_at = self.settled_through(super::now_ms());
                self.writes
                    .push_back(ListingWrite::Update { listed_at, entries });
            }
            Accounts::Tree(listing) => self.writes.push_back(ListingWrite::Replace(listing)),
        }
    }

    /// The tree is too large to remember: keep no listing for the rest of this
    /// registration, and say so.
    pub fn drop_listing(&mut self, now: i64) {
        self.keeps_listing = false;
        self.health.listing = Some(problem(FileWatchProblemCode::TooManyFiles, None, now));
        self.unasked.clear();
        self.moves.vanished.clear();
        self.writes
            .retain(|write| matches!(write, ListingWrite::Release(_)));
        self.writes.push_back(ListingWrite::Forget);
    }

    pub fn listing_failed(&mut self, detail: String, now: i64) {
        self.health.listing = Some(problem(
            FileWatchProblemCode::ListingFailed,
            Some(detail),
            now,
        ));
    }

    /// Everything changed before this moment has been accounted for, or is in
    /// the write that carries it.
    pub fn settled_through(&self, now: i64) -> i64 {
        let offered = match &self.current {
            Current::Offered { first_change, .. } => Some(*first_change),
            Current::Preparing(batch) => batch.added.map(|(first, _)| first),
            Current::Judging(ended) => ended.changes.added.map(|(first, _)| first),
            _ => None,
        };
        [&self.pending, &self.aside]
            .iter()
            .filter_map(|set| set.added.map(|(first, _)| first))
            .chain(offered)
            .fold(now, i64::min)
            - DELIVERY_SLACK_MS
    }

    /// Take out of a fresh listing what is still to be reported, so a crash
    /// before that reports it at the next start.
    pub fn keep_news_out(&self, listing: &mut Listing) {
        for set in [&self.pending, &self.aside] {
            for path in set.paths.keys() {
                listing.remove(path);
            }
        }
    }

    pub fn known_through(&self) -> i64 {
        self.known_through
    }

    pub fn own_since_fire(&self) -> u64 {
        self.own_since_fire
    }

    pub fn catch_up_since(&self) -> Option<i64> {
        self.catch_up_since
    }

    /// What the occurrence on offer already reports, as each path was then.
    pub fn on_offer(&self) -> BTreeMap<PathBuf, Option<FileStamp>> {
        match &self.current {
            Current::Offered {
                offer:
                    Offer {
                        accounts: Accounts::Paths(entries),
                        ..
                    },
                ..
            } => entries.iter().cloned().collect(),
            _ => BTreeMap::new(),
        }
    }

    /// The run this watch waits for.
    pub fn run_id(&self) -> Option<&str> {
        match &self.current {
            Current::Running { run_id, .. } => Some(run_id),
            Current::Settling(ended) => Some(&ended.run_id),
            Current::Judging(ended) => Some(&ended.run_id),
            _ => None,
        }
    }

    pub fn problem(&self) -> Option<&FileWatchProblem> {
        let health = &self.health;
        [
            &health.broken,
            &health.lost,
            &health.not_taken,
            &health.listing,
            &health.tree,
            &health.deletions,
        ]
        .into_iter()
        .find_map(Option::as_ref)
    }

    // ── What to do next ────────────────────────────────────────────────────

    pub fn poll(&mut self, config: &FileWatchConfig, now: i64) -> Step {
        if let Some(write) = self.writes.pop_front() {
            return Step::Store(write);
        }
        if self.watch_again_at.is_some_and(|at| now >= at) {
            self.watch_again_at = None;
            self.watch_attempts += 1;
            return Step::Watch;
        }
        if !self.moves.is_empty() {
            return Step::Expand(std::mem::take(&mut self.moves));
        }
        if std::mem::take(&mut self.compare) {
            return Step::Compare;
        }
        let mut wake = Alarm::at(self.watch_again_at);
        if !self.unasked.is_empty() {
            let at = self.unasked_since + ACCOUNT_AFTER_MS;
            if now >= at {
                return Step::Account(std::mem::take(&mut self.unasked));
            }
            wake.by(at);
        }
        let settle = config.settle_ms as i64;
        let longest = config.max_wait_ms as i64;
        match &mut self.current {
            Current::Free => {
                if let Some((first, last)) = self.pending.added {
                    let mut due = (last + config.debounce_ms as i64).min(first + longest);
                    self.fired_at.retain(|at| now - at < 60_000);
                    if self.fired_at.len() >= config.max_fires_per_minute as usize {
                        due = due.max(self.fired_at[0] + 60_000);
                    }
                    if now >= due {
                        let batch = Arc::new(std::mem::take(&mut self.pending));
                        self.current = Current::Preparing(batch.clone());
                        return Step::Prepare(batch);
                    }
                    wake.by(due);
                }
            }
            Current::Offered {
                offer,
                offers,
                again_at,
                ..
            } => {
                if now >= *again_at {
                    let delay = OFFER_AGAIN_MS[(*offers).min(OFFER_AGAIN_MS.len() - 1)];
                    *again_at = now + delay;
                    *offers += 1;
                    if *offers > OFFERS_BEFORE_COMPLAINT {
                        self.health.not_taken.get_or_insert_with(|| {
                            problem(FileWatchProblemCode::NotTaken, None, now)
                        });
                    }
                    return Step::Emit(Box::new(offer.event.clone()));
                }
                wake.by(*again_at);
            }
            Current::Running { ask_at, .. } => {
                if now >= *ask_at {
                    *ask_at = now + ASK_AGAIN_MS;
                    return Step::Ask;
                }
                wake.by(*ask_at);
            }
            Current::Settling(ended) => {
                let at =
                    (self.last_change_at.max(ended.at) + settle).min(ended.at + settle + longest);
                if now >= at {
                    let mut ended = ended.clone();
                    ended.changes = std::mem::take(&mut self.aside);
                    let ended = Arc::new(ended);
                    self.current = Current::Judging(ended.clone());
                    return Step::Judge(ended);
                }
                wake.by(at);
            }
            // The worker is at it: nothing polls meanwhile.
            Current::Preparing(_) | Current::Judging(_) => {}
        }
        Step::Wait(wake.after(now))
    }
}

/// The earliest of several moments.
struct Alarm(Option<i64>);

impl Alarm {
    fn at(moment: Option<i64>) -> Self {
        Self(moment)
    }

    fn by(&mut self, moment: i64) {
        self.0 = Some(self.0.map_or(moment, |at| at.min(moment)));
    }

    fn after(self, now: i64) -> Option<u64> {
        self.0.map(|at| (at - now).max(1) as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflow::types::RegisterTriggerInput;

    fn config() -> FileWatchConfig {
        let dir = tempfile::tempdir().unwrap();
        FileWatchConfig::from_input(&RegisterTriggerInput {
            file_watch_root: Some(dir.path().display().to_string()),
            file_watch_debounce_ms: Some(500),
            file_watch_settle_ms: Some(2_000),
            file_watch_max_fires_per_minute: Some(2),
            ..Default::default()
        })
        .unwrap()
    }

    fn change(state: &mut WatchState, path: &str, now: i64) {
        state.changed(path.into(), ChangeKind::Modified, true, now);
    }

    fn offer(key: &str, follow_up: bool) -> Offer {
        Offer {
            key: key.into(),
            follow_up,
            accounts: Accounts::default(),
            event: TriggerEvent {
                workflow_id: "wf".into(),
                kind: "trigger.file.watch".into(),
                trigger_id: Some("t".into()),
                payload: serde_json::Value::Null,
                origin_at: 0,
                occurrence_key: Some(key.into()),
                binding: None,
            },
        }
    }

    /// Cut the pending batch and put it on offer; the paths it had.
    fn put_on_offer(state: &mut WatchState, config: &FileWatchConfig, key: &str, now: i64) -> u64 {
        let Step::Prepare(batch) = state.poll(config, now) else {
            panic!("a batch is due at {now}");
        };
        state.prepared(Some(offer(key, false)), Vec::new(), now);
        assert!(matches!(state.poll(config, now), Step::Emit(_)));
        batch.len()
    }

    fn waits(state: &mut WatchState, config: &FileWatchConfig, now: i64) -> Option<u64> {
        match state.poll(config, now) {
            Step::Wait(delay) => delay,
            step => panic!("expected to wait, got {step:?}"),
        }
    }

    #[test]
    fn a_batch_goes_out_when_the_tree_is_quiet() {
        let config = config();
        let mut state = WatchState::new(false, None, 0);
        change(&mut state, "a", 1_000);
        change(&mut state, "b", 1_300);
        assert_eq!(waits(&mut state, &config, 1_400), Some(400));
        assert_eq!(put_on_offer(&mut state, &config, "o1", 1_800), 2);
    }

    #[test]
    fn a_tree_that_never_rests_still_fires_and_keeps_collecting() {
        let config = config();
        let mut state = WatchState::new(false, None, 0);
        let mut fired_at = None;
        for tick in 0..100 {
            let now = tick * 100;
            change(&mut state, &format!("file-{tick}"), now);
            if let Step::Prepare(batch) = state.poll(&config, now) {
                fired_at = Some(now);
                assert_eq!(batch.len(), tick as u64 + 1);
                state.prepared(Some(offer("o1", false)), Vec::new(), now);
                break;
            }
        }
        assert_eq!(fired_at, Some(5_000));
        change(&mut state, "last", 5_100);
        state.skipped("o1");
        assert_eq!(put_on_offer(&mut state, &config, "o2", 5_600), 1);
    }

    #[test]
    fn over_the_limit_a_batch_waits_and_is_not_dropped() {
        let config = config();
        let mut state = WatchState::new(false, None, 0);
        for (key, at) in [("o1", 0), ("o2", 1_000)] {
            change(&mut state, key, at);
            put_on_offer(&mut state, &config, key, at + 500);
            state.skipped(key);
        }
        change(&mut state, "third", 2_000);
        assert_eq!(waits(&mut state, &config, 2_600), Some(57_900));
        change(&mut state, "fourth", 30_000);
        assert_eq!(put_on_offer(&mut state, &config, "o3", 60_500), 2);
    }

    #[test]
    fn an_occurrence_is_offered_until_it_is_answered() {
        let config = config();
        let mut state = WatchState::new(false, None, 0);
        change(&mut state, "a", 0);
        put_on_offer(&mut state, &config, "o1", 500);
        assert_eq!(waits(&mut state, &config, 600), Some(14_900));
        for (at, complains) in [(15_500, false), (45_500, false), (105_500, true)] {
            let Step::Emit(event) = state.poll(&config, at) else {
                panic!("offered again at {at}");
            };
            assert_eq!(event.occurrence_key.as_deref(), Some("o1"));
            let complaint = state.problem().map(|problem| problem.code);
            assert_eq!(
                complaint,
                complains.then_some(FileWatchProblemCode::NotTaken)
            );
        }
        state.admitted("o1", None, 106_000);
        assert!(state.problem().is_none());
    }

    #[test]
    fn an_answer_to_another_occurrence_changes_nothing() {
        let config = config();
        let mut state = WatchState::new(false, None, 0);
        change(&mut state, "a", 0);
        put_on_offer(&mut state, &config, "o2", 500);
        state.skipped("o1");
        assert!(state.admitted("o1", Some("r1".into()), 600).is_none());
        assert!(!state.ended("r1", None, 700));
        assert!(state.run_id().is_none());
        assert_eq!(
            state.admitted("o2", Some("r2".into()), 800),
            Some(("r2".into(), false))
        );
        assert!(!state.ended("r1", None, 900));
        assert_eq!(state.run_id(), Some("r2"));
    }

    #[test]
    fn only_the_end_of_its_run_lets_a_watch_fire_again() {
        let config = config();
        let mut state = WatchState::new(false, None, 0);
        change(&mut state, "a", 0);
        put_on_offer(&mut state, &config, "o1", 500);
        state.admitted("o1", Some("r1".into()), 600);
        change(&mut state, "written", 700);
        // Hours later it still waits, and asks.
        for hour in 1..4 {
            let now = hour * 3_600_000;
            assert!(matches!(state.poll(&config, now), Step::Ask));
            assert!(matches!(state.poll(&config, now), Step::Wait(_)));
        }
        let end = 4 * 3_600_000;
        assert!(state.ended("r1", Some(Vec::new()), end));
        change(&mut state, "straggler", end + 1_000);
        assert_eq!(waits(&mut state, &config, end + 1_100), Some(1_900));
        let Step::Judge(ended) = state.poll(&config, end + 3_000) else {
            panic!("the run is over and the tree is quiet");
        };
        assert_eq!(ended.changes.len(), 2);
        assert_eq!(state.run_id(), Some("r1"));
        state.judged(Judged {
            own: 2,
            ..Default::default()
        });
        assert!(matches!(
            state.poll(&config, end + 3_000),
            Step::Store(ListingWrite::Release(run)) if run == "r1"
        ));
        assert_eq!(waits(&mut state, &config, end + 3_000), None);
        assert_eq!(state.own_since_fire(), 2);
    }

    #[test]
    fn settling_ends_even_when_the_tree_never_rests() {
        let config = config();
        let mut state = WatchState::new(false, Some(("r1".into(), true)), 0);
        state.ended("r1", None, 1_000);
        let mut now = 1_000;
        loop {
            now += 500;
            change(&mut state, "noisy", now);
            if let Step::Judge(ended) = state.poll(&config, now) {
                assert!(ended.follow_up);
                break;
            }
            assert!(now < 60_000, "it settles");
        }
        assert_eq!(now, 1_000 + 2_000 + 5_000);
    }

    #[test]
    fn registering_again_goes_on_where_the_watch_was() {
        let config = config();
        let mut old = WatchState::new(false, None, 0);
        change(&mut old, "a", 0);
        put_on_offer(&mut old, &config, "o1", 500);
        old.admitted("o1", Some("r1".into()), 600);
        change(&mut old, "during", 700);
        let mut new = WatchState::new(false, None, 1_000);
        change(&mut new, "between", 1_100);
        new.take_over(old, true, true);
        assert_eq!(new.run_id(), Some("r1"));
        assert!(matches!(new.poll(&config, 1_200), Step::Compare));
        new.ended("r1", None, 2_000);
        let Step::Judge(ended) = new.poll(&config, 4_000) else {
            panic!("judged");
        };
        assert_eq!(ended.changes.len(), 2);

        // Replaced while a batch was being prepared: it is not lost.
        let mut old = WatchState::new(false, None, 0);
        change(&mut old, "a", 0);
        assert!(matches!(old.poll(&config, 500), Step::Prepare(_)));
        let mut new = WatchState::new(false, None, 1_000);
        new.take_over(old, true, true);
        assert!(matches!(new.poll(&config, 1_200), Step::Compare));
        assert_eq!(put_on_offer(&mut new, &config, "o1", 1_300), 1);

        // Another root: the old one's changes mean nothing, its run still does.
        let mut old = WatchState::new(false, Some(("r2".into(), false)), 0);
        change(&mut old, "elsewhere", 100);
        let mut new = WatchState::new(false, None, 1_000);
        new.take_over(old, false, false);
        new.ended("r2", None, 2_000);
        let Step::Judge(ended) = new.poll(&config, 4_000) else {
            panic!("judged");
        };
        assert!(ended.changes.is_empty());
    }

    #[test]
    fn lost_events_stay_a_problem_until_the_tree_was_compared() {
        let config = config();
        let mut state = WatchState::new(false, None, 0);
        change(&mut state, "a", 1_000);
        state.events_lost(2_000);
        change(&mut state, "b", 3_000);
        assert_eq!(state.known_through(), 1_000);
        assert_eq!(
            state.problem().map(|it| it.code),
            Some(FileWatchProblemCode::EventsLost)
        );
        assert!(matches!(state.poll(&config, 3_000), Step::Compare));
        state.compared(3_000, None, false, None);
        assert!(state.problem().is_none());
        assert_eq!(state.known_through(), 3_000);

        // Without a listing nobody can say what was deleted at that moment.
        state.events_lost(4_000);
        state.compared(5_000, None, true, None);
        assert_eq!(
            state.problem().map(|it| (it.code, it.since)),
            Some((FileWatchProblemCode::DeletionsUnknown, 4_000))
        );
    }

    #[test]
    fn a_failed_watcher_is_started_again_with_growing_pauses() {
        let config = config();
        let mut state = WatchState::new(false, None, 0);
        let failed = FileWatchProblemCode::WatchFailed;
        state.watch_failed(failed, Some("limit".into()), 0);
        let mut now = 0;
        for pause in [200, 5_000, 30_000, 60_000, 60_000] {
            assert_eq!(waits(&mut state, &config, now), Some(pause));
            now += pause as i64;
            assert!(matches!(state.poll(&config, now), Step::Watch));
            state.watch_failed(failed, Some("limit".into()), now);
        }
        let problem = state.problem().unwrap();
        assert_eq!((problem.code, problem.since), (failed, 0));
        state.watch_restarted();
        assert!(state.problem().is_none());
    }

    #[test]
    fn a_listing_never_claims_more_than_was_settled() {
        let config = config();
        let mut state = WatchState::new(true, None, 0);
        assert!(matches!(state.poll(&config, 0), Step::Compare));
        change(&mut state, "a", 10_000);
        put_on_offer(&mut state, &config, "o1", 10_500);
        change(&mut state, "later", 20_000);
        assert_eq!(state.settled_through(30_000), 9_000);
        state.skipped("o1");
        assert_eq!(state.settled_through(30_000), 19_000);
        let mut listing = Listing::new();
        for path in ["a", "later"] {
            let stamp = FileStamp {
                modified_ms: 1,
                size: 1,
                file_id: None,
            };
            listing.insert(path.into(), stamp);
        }
        state.keep_news_out(&mut listing);
        assert_eq!(listing.keys().collect::<Vec<_>>(), [&PathBuf::from("a")]);
    }

    #[test]
    fn changes_nobody_asked_about_only_reach_the_listing() {
        let config = config();
        let mut state = WatchState::new(true, None, 0);
        assert!(matches!(state.poll(&config, 0), Step::Compare));
        state.changed("a".into(), ChangeKind::Created, false, 1_000);
        assert_eq!(waits(&mut state, &config, 1_000), Some(5_000));
        let Step::Account(paths) = state.poll(&config, 6_000) else {
            panic!("accounted for");
        };
        assert_eq!(paths.len(), 1);
        assert_eq!(waits(&mut state, &config, 6_000), None);
        // A watch without a listing has nowhere to keep them.
        let mut state = WatchState::new(false, None, 0);
        state.changed("a".into(), ChangeKind::Created, false, 1_000);
        assert_eq!(waits(&mut state, &config, 1_000), None);
    }
}
