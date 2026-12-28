//! Native element handles a backend has handed out references for.
//!
//! A handle keeps an object alive in another process, so the store is bounded.
//! The handles of one tree read live and die together: half a snapshot would
//! make some controls of a session stale and leave others working.
use std::collections::{HashMap, VecDeque};

use crate::automation::types::Result;

/// A tree read holds at most half of this, so the two sessions used last always
/// keep their controls.
const MAX_SNAPSHOT_ELEMENTS: usize = 50_000;
const MAX_SNAPSHOTS: usize = 64;
/// Focused controls and window roots, which belong to no tree read.
const MAX_LOOSE_ELEMENTS: usize = 512;

pub(crate) struct RetainedElements<T> {
    /// Tells the references of two stores apart. A reference can outlive the
    /// store that minted it, because the worker rebuilds its backend after a
    /// panic and because callers write references down.
    store: u32,
    next: u64,
    /// Least recently used first.
    snapshots: VecDeque<HashMap<String, T>>,
    loose: VecDeque<(String, T)>,
}

impl<T> Default for RetainedElements<T> {
    fn default() -> Self {
        Self {
            store: uuid::Uuid::new_v4().as_fields().0,
            next: 0,
            snapshots: VecDeque::new(),
            loose: VecDeque::new(),
        }
    }
}

impl<T: Clone> RetainedElements<T> {
    /// A reference no other element has, in this store or in any other.
    pub(crate) fn mint(&mut self) -> String {
        self.next += 1;
        format!("{:08x}-{:x}", self.store, self.next)
    }

    /// Keep the elements of one tree read. The snapshots used longest ago make
    /// room; the one just read is never dropped.
    pub(crate) fn insert_snapshot(&mut self, elements: impl IntoIterator<Item = (String, T)>) {
        let snapshot: HashMap<_, _> = elements.into_iter().collect();
        if snapshot.is_empty() {
            return;
        }
        self.snapshots.push_back(snapshot);
        while self.snapshots.len() > 1
            && (self.snapshots.len() > MAX_SNAPSHOTS
                || self.snapshots.iter().map(HashMap::len).sum::<usize>() > MAX_SNAPSHOT_ELEMENTS)
        {
            self.snapshots.pop_front();
        }
    }

    /// Keep one element on its own and return its reference.
    pub(crate) fn insert_loose(&mut self, element: T) -> String {
        let reference = self.mint();
        self.loose.push_back((reference.clone(), element));
        while self.loose.len() > MAX_LOOSE_ELEMENTS {
            self.loose.pop_front();
        }
        reference
    }

    pub(crate) fn get(&mut self, reference: &str) -> Option<T> {
        if let Some((_, element)) = self.loose.iter().find(|(known, _)| known == reference) {
            return Some(element.clone());
        }
        let index = self
            .snapshots
            .iter()
            .position(|snapshot| snapshot.contains_key(reference))?;
        let snapshot = self.snapshots.remove(index)?;
        let element = snapshot.get(reference).cloned();
        self.snapshots.push_back(snapshot);
        element
    }
}

/// The last match between two names of one window. It holds for as long as the
/// window exists, so the steps of one action do not each search all windows.
pub(crate) struct LastMatch<K, V>(Option<(K, V)>);

impl<K, V> Default for LastMatch<K, V> {
    fn default() -> Self {
        Self(None)
    }
}

impl<K, V: Clone> LastMatch<K, V> {
    /// `holds` proves the last match still names the window that is asked for.
    pub(crate) fn get_or_find(
        &mut self,
        holds: impl FnOnce(&K, &V) -> bool,
        find: impl FnOnce() -> Result<(K, V)>,
    ) -> Result<V> {
        if let Some((_, value)) = self.0.as_ref().filter(|(key, value)| holds(key, value)) {
            return Ok(value.clone());
        }
        // A failed search must not leave the old match behind.
        self.0 = None;
        let (key, value) = find()?;
        self.0 = Some((key, value.clone()));
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::types::AutomationError;

    impl<T> RetainedElements<T> {
        fn len(&self) -> usize {
            self.snapshots.iter().map(HashMap::len).sum::<usize>() + self.loose.len()
        }
    }

    fn read(store: &mut RetainedElements<usize>, nodes: usize) -> Vec<String> {
        let elements: Vec<_> = (0..nodes).map(|index| (store.mint(), index)).collect();
        let references = elements.iter().map(|(r, _)| r.clone()).collect();
        store.insert_snapshot(elements);
        references
    }

    #[test]
    fn reading_one_application_again_and_again_does_not_grow_without_limit() {
        let mut store = RetainedElements::default();
        let first = read(&mut store, 2_000);
        let mut last = Vec::new();
        for _ in 0..200 {
            last = read(&mut store, 2_000);
        }
        assert!(store.len() <= MAX_SNAPSHOT_ELEMENTS);
        assert_eq!(store.get(&last[7]), Some(7));
        assert_eq!(store.get(&first[7]), None);

        for index in 0..10 * MAX_LOOSE_ELEMENTS {
            store.insert_loose(index);
        }
        assert_eq!(store.loose.len(), MAX_LOOSE_ELEMENTS);
        assert_eq!(store.get(&last[7]), Some(7), "focus reads evict no tree");
    }

    #[test]
    fn the_snapshot_in_use_outlives_newer_ones_nobody_uses() {
        let mut store = RetainedElements::default();
        let used = read(&mut store, 20_000);
        for _ in 0..10 {
            read(&mut store, 20_000);
            assert_eq!(store.get(&used[19_999]), Some(19_999));
        }
    }

    #[test]
    fn a_snapshot_larger_than_the_limit_is_kept_alone() {
        let mut store = RetainedElements::default();
        let small = read(&mut store, 10);
        let large = read(&mut store, MAX_SNAPSHOT_ELEMENTS + 1);
        assert_eq!(store.get(&small[0]), None);
        assert_eq!(store.get(&large[0]), Some(0));
        assert_eq!(
            store.get(large.last().unwrap()),
            Some(MAX_SNAPSHOT_ELEMENTS)
        );
    }

    #[test]
    fn two_hundred_steps_of_one_action_search_the_windows_once() {
        let mut searches = 0;
        let mut last = LastMatch::default();
        let mut step = |wanted: u32, alive: bool| {
            last.get_or_find(
                |known, _| *known == wanted && alive,
                || {
                    searches += 1;
                    if alive {
                        Ok((wanted, format!("window {wanted}")))
                    } else {
                        Err(AutomationError::StaleElement)
                    }
                },
            )
        };
        for _ in 0..200 {
            assert_eq!(step(7, true).unwrap(), "window 7");
        }
        assert_eq!(step(8, true).unwrap(), "window 8");
        // A window that is gone is looked for, not assumed.
        assert!(step(8, false).is_err());
        assert_eq!(step(8, true).unwrap(), "window 8");
        assert_eq!(searches, 4);
    }

    #[test]
    fn a_reference_from_another_store_never_names_an_element_here() {
        let mut before = RetainedElements::default();
        let mut after = RetainedElements::default();
        let written_down = before.insert_loose("the search box");
        let reused = after.insert_loose("a delete button");
        assert_ne!(written_down, reused);
        assert_eq!(after.get(&written_down), None);
        // The counters agree, only the store differs.
        assert_eq!(
            written_down.split_once('-').unwrap().1,
            reused.split_once('-').unwrap().1
        );
        for old in ["1", "a", ""] {
            assert_eq!(after.get(old), None);
        }
    }
}
