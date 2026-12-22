//! What the proxy decided: which desktop asked for which domain, and the
//! answer. The content of a connection is not looked at.
//!
//! Admitted and refused requests are kept apart. A desktop can ask for any
//! number of made-up names, and that must not push out the record of where data
//! really went.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use cognia_exec_sandbox::net_proxy::{EgressDecision, EgressOutcome};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

/// A file is put aside at this size, and the one before it is dropped.
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
/// A browser opens many connections to one site. Repeats inside this window add
/// nothing to the record.
const REPEAT_WINDOW_MS: i64 = 60_000;
const MAX_REMEMBERED: usize = 4096;
pub const MAX_PAGE: usize = 200;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Allowed,
    NotAllowed,
    PrivateAddress,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub seq: u64,
    pub at_ms: i64,
    /// The desktop's address. `cognia-server` knows whose it was.
    pub desktop: IpAddr,
    pub host: String,
    pub port: u16,
    pub outcome: Outcome,
}

struct Book {
    path: PathBuf,
    file: File,
    bytes: u64,
}

impl Book {
    fn open(path: PathBuf) -> io::Result<Self> {
        let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
        // A crash can cut the last line. End it, so the next entry stays whole.
        let bytes = std::fs::read(&path)?;
        if bytes.last().is_some_and(|last| *last != b'\n') {
            file.write_all(b"\n")?;
        }
        let bytes = file.metadata()?.len();
        Ok(Self { path, file, bytes })
    }

    fn previous(&self) -> PathBuf {
        self.path.with_extension("previous.jsonl")
    }

    fn append(&mut self, entry: &Entry) -> io::Result<()> {
        if self.bytes >= MAX_FILE_BYTES {
            std::fs::rename(&self.path, self.previous())?;
            *self = Self::open(self.path.clone())?;
        }
        let mut line = serde_json::to_vec(entry).map_err(io::Error::other)?;
        line.push(b'\n');
        self.file.write_all(&line)?;
        self.bytes += line.len() as u64;
        Ok(())
    }

    fn entries(&self) -> io::Result<Vec<Entry>> {
        let mut entries = Vec::new();
        for path in [self.previous(), self.path.clone()] {
            let file = match File::open(path) {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            };
            for line in BufReader::new(file).split(b'\n') {
                // Only a line a crash cut short does not parse.
                if let Ok(entry) = serde_json::from_slice(&line?) {
                    entries.push(entry);
                }
            }
        }
        Ok(entries)
    }
}

struct Books {
    admitted: Book,
    refused: Book,
    last_seq: u64,
    recent: HashMap<(IpAddr, String, u16, Outcome), i64>,
}

pub struct Ledger {
    books: Mutex<Books>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or(0)
}

impl Ledger {
    pub fn open(state_dir: &Path) -> io::Result<Self> {
        let admitted = Book::open(state_dir.join("admitted.jsonl"))?;
        let refused = Book::open(state_dir.join("refused.jsonl"))?;
        let mut last_seq = 0;
        for book in [&admitted, &refused] {
            for entry in book.entries()? {
                last_seq = last_seq.max(entry.seq);
            }
        }
        Ok(Self {
            books: Mutex::new(Books {
                admitted,
                refused,
                last_seq,
                recent: HashMap::new(),
            }),
        })
    }

    /// `false` when it could not be written. The proxy then refuses the
    /// request: a domain may only be reached on the record.
    pub fn record(&self, desktop: IpAddr, decision: &EgressDecision) -> bool {
        match self.write(desktop, decision, now_ms()) {
            Ok(()) => true,
            Err(error) => {
                tracing::error!(%error, "a decision could not be recorded");
                false
            }
        }
    }

    fn write(&self, desktop: IpAddr, decision: &EgressDecision, now: i64) -> io::Result<()> {
        let outcome = match decision.outcome {
            EgressOutcome::Allowed => Outcome::Allowed,
            EgressOutcome::NotAllowed => Outcome::NotAllowed,
            EgressOutcome::PrivateAddress => Outcome::PrivateAddress,
        };
        let mut books = self.books.lock();
        let subject = (desktop, decision.host.clone(), decision.port, outcome);
        if books
            .recent
            .get(&subject)
            .is_some_and(|at| (0..REPEAT_WINDOW_MS).contains(&(now - at)))
        {
            return Ok(());
        }
        let entry = Entry {
            seq: books.last_seq + 1,
            at_ms: now,
            desktop,
            host: decision.host.clone(),
            port: decision.port,
            outcome,
        };
        if outcome == Outcome::Allowed {
            books.admitted.append(&entry)?;
        } else {
            books.refused.append(&entry)?;
        }
        books.last_seq = entry.seq;
        if books.recent.len() >= MAX_REMEMBERED {
            books.recent.clear();
        }
        books.recent.insert(subject, now);
        Ok(())
    }

    /// The oldest entries after `after`, at most `limit` of them.
    pub fn after(&self, after: u64, limit: usize) -> io::Result<Vec<Entry>> {
        let books = self.books.lock();
        let mut entries = books.admitted.entries()?;
        entries.extend(books.refused.entries()?);
        drop(books);
        entries.retain(|entry| entry.seq > after);
        entries.sort_by_key(|entry| entry.seq);
        entries.truncate(limit.min(MAX_PAGE));
        Ok(entries)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decision(host: &str, outcome: EgressOutcome) -> EgressDecision {
        EgressDecision {
            host: host.into(),
            port: 443,
            outcome,
        }
    }

    const DESKTOP: IpAddr = IpAddr::V4(std::net::Ipv4Addr::new(10, 213, 1, 2));

    fn hosts(ledger: &Ledger, after: u64) -> Vec<String> {
        let entries = ledger.after(after, MAX_PAGE).unwrap();
        entries.into_iter().map(|entry| entry.host).collect()
    }

    #[test]
    fn decisions_are_numbered_across_both_files_and_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = Ledger::open(dir.path()).unwrap();
        ledger
            .write(DESKTOP, &decision("a.test", EgressOutcome::Allowed), 1)
            .unwrap();
        ledger
            .write(DESKTOP, &decision("b.test", EgressOutcome::NotAllowed), 2)
            .unwrap();
        drop(ledger);
        // A crash cut the last line.
        let path = dir.path().join("refused.jsonl");
        OpenOptions::new()
            .append(true)
            .open(path)
            .unwrap()
            .write_all(b"{\"seq\":")
            .unwrap();
        let ledger = Ledger::open(dir.path()).unwrap();
        ledger
            .write(
                DESKTOP,
                &decision("c.test", EgressOutcome::PrivateAddress),
                3,
            )
            .unwrap();
        assert_eq!(hosts(&ledger, 0), ["a.test", "b.test", "c.test"]);
        assert_eq!(hosts(&ledger, 2), ["c.test"]);
        assert_eq!(ledger.after(0, 1).unwrap()[0].seq, 1);
    }

    #[test]
    fn repeats_are_recorded_once_a_minute() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = Ledger::open(dir.path()).unwrap();
        let allowed = decision("a.test", EgressOutcome::Allowed);
        for at in [1_000, 2_000, 60_999, 61_000] {
            ledger.write(DESKTOP, &allowed, at).unwrap();
        }
        let other = IpAddr::from([10, 213, 2, 2]);
        ledger.write(other, &allowed, 1_500).unwrap();
        let times: Vec<_> = ledger
            .after(0, 10)
            .unwrap()
            .iter()
            .map(|e| e.at_ms)
            .collect();
        assert_eq!(times, [1_000, 61_000, 1_500]);
    }

    #[test]
    fn a_flood_of_refusals_leaves_the_admitted_record_alone() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = Ledger::open(dir.path()).unwrap();
        ledger
            .write(DESKTOP, &decision("a.test", EgressOutcome::Allowed), 1)
            .unwrap();
        for round in 0..3 {
            ledger.books.lock().refused.bytes = MAX_FILE_BYTES;
            let name = format!("x{round}.test");
            ledger
                .write(DESKTOP, &decision(&name, EgressOutcome::NotAllowed), 2)
                .unwrap();
        }
        // Two files of refusals remain; the oldest was dropped.
        assert_eq!(hosts(&ledger, 0), ["a.test", "x1.test", "x2.test"]);
    }
}
