//! The pipes of a job that its owner talks to: the job reads what the owner
//! writes, and its standard output is kept apart from its log.

use std::io;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::Mutex;
use tokio::io::AsyncWriteExt;
use tokio::process::ChildStdin;
use tokio::sync::Notify;

use crate::output::JobOutput;

/// Standard output that is kept for the owner. The owner reads along, so this
/// only has to cover one that is late.
const STDOUT_CAPACITY: usize = 8 * 1024 * 1024;

pub(crate) struct JobPipes {
    /// `None` before the job runs and once its input has ended.
    input: tokio::sync::Mutex<Option<ChildStdin>>,
    stdout: Mutex<JobOutput>,
    /// Woken when output lands.
    pub(crate) landed: Notify,
    /// The job closed its standard output, so nothing more lands.
    drained: AtomicBool,
}

impl JobPipes {
    pub(crate) fn new() -> Self {
        Self::with_capacity(STDOUT_CAPACITY)
    }

    fn with_capacity(capacity: usize) -> Self {
        Self {
            input: tokio::sync::Mutex::new(None),
            stdout: Mutex::new(JobOutput::in_memory(capacity)),
            landed: Notify::new(),
            drained: AtomicBool::new(false),
        }
    }

    /// Take over the input of the job that was just started.
    pub(crate) fn connect(&self, input: ChildStdin) {
        // Nobody can write before the job runs, so the lock is free.
        if let Ok(mut slot) = self.input.try_lock() {
            *slot = Some(input);
        }
    }

    /// Hand `text` to the job, and close its input afterwards when `end` is
    /// set. Returns once the pipe has taken all of it: a job that does not read
    /// holds its writer back. Writes keep the order in which they were asked
    /// for. Do not drop the future early, it would leave half a message behind.
    pub(crate) async fn write(&self, text: &str, end: bool) -> io::Result<()> {
        let mut slot = self.input.lock().await;
        let Some(input) = slot.as_mut() else {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "the input has ended",
            ));
        };
        let mut written = input.write_all(text.as_bytes()).await;
        if written.is_ok() {
            written = input.flush().await;
        }
        if end || written.is_err() {
            *slot = None;
        }
        written
    }

    /// The job is gone. A write that still waits fails on its own.
    pub(crate) fn close(&self) {
        if let Ok(mut slot) = self.input.try_lock() {
            *slot = None;
        }
    }

    pub(crate) fn append(&self, chunk: &[u8]) {
        self.stdout.lock().append_all(chunk);
        self.landed.notify_waiters();
    }

    pub(crate) fn set_drained(&self) {
        self.drained.store(true, Ordering::SeqCst);
        self.landed.notify_waiters();
    }

    pub(crate) fn is_drained(&self) -> bool {
        self.drained.load(Ordering::SeqCst)
    }

    /// Read standard output. Reading consumes nothing.
    pub(crate) fn read(&self, from: u64, max_bytes: usize) -> crate::types::JobOutputSlice {
        let live = !self.is_drained();
        self.stdout.lock().read_page(from, max_bytes, live)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;

    fn cat() -> tokio::process::Child {
        tokio::process::Command::new("/bin/cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap()
    }

    #[tokio::test]
    async fn writes_keep_their_order_and_end_the_input() {
        let mut child = cat();
        let pipes = JobPipes::new();
        assert!(pipes.write("early", false).await.is_err());
        pipes.connect(child.stdin.take().unwrap());
        let long = "x".repeat(200_000);
        let mut out = child.stdout.take().unwrap();
        // More than a pipe holds: the write ends because the other side reads.
        let (first, second, read) = tokio::join!(
            pipes.write(&long, false),
            pipes.write("last\n", true),
            async {
                let mut text = String::new();
                out.read_to_string(&mut text).await.unwrap();
                text
            }
        );
        first.unwrap();
        second.unwrap();
        assert_eq!(read, format!("{long}last\n"));
        let late = pipes.write("more", false).await.unwrap_err();
        assert_eq!(late.kind(), io::ErrorKind::BrokenPipe);
    }

    #[tokio::test]
    async fn a_job_that_is_gone_takes_no_input() {
        let mut child = cat();
        let pipes = JobPipes::new();
        pipes.connect(child.stdin.take().unwrap());
        child.kill().await.unwrap();
        assert!(pipes.write("text", false).await.is_err());
        // The first failure ended the input for good.
        assert!(pipes.input.lock().await.is_none());

        let pipes = JobPipes::new();
        pipes.connect(cat().stdin.take().unwrap());
        pipes.close();
        assert!(pipes.write("text", false).await.is_err());
    }

    #[test]
    fn output_is_kept_up_to_its_capacity_and_says_what_is_gone() {
        let pipes = JobPipes::with_capacity(8);
        pipes.append(b"first\n");
        assert_eq!(pipes.read(0, 100).data, "first\n");
        pipes.append("d\u{fc}\n".as_bytes());
        let page = pipes.read(0, 100);
        assert_eq!((page.from_offset, page.next_offset), (6, 10));
        assert_eq!(page.data, "d\u{fc}\n");
        assert!(!pipes.is_drained());
        pipes.set_drained();
        assert!(pipes.is_drained());
        assert_eq!(pipes.read(10, 100).data, "");
    }
}
