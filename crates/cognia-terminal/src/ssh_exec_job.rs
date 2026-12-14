//! Streaming, cancellable commands on a lightweight SSH workspace's host
//! (ADR-0082 D1.2, amended by ADR-0235).
//!
//! `ssh_exec_command` used to answer once, when the remote command exited:
//! nothing before that, no way to stop it, and a 300 s ceiling. That fits
//! nothing a person types after `!` (a build, a test run, a `tail -f`), and
//! it left the agent's `ssh_workspace_exec` unable to honour a cancelled
//! turn. Every remote command now runs through one engine:
//!
//! - [`drive_exec`] reads the command's channel as a stream of
//!   [`TransportEvent`]s, hands each stdout and stderr chunk to a sink as it
//!   arrives, and stops the command on request or at a deadline.
//! - The one-shot `ssh_exec_command` (`crate::ssh_exec::SshExecPool::execute`)
//!   collects that stream into bounded stdout and stderr, and can be
//!   cancelled by the id its caller gave it.
//! - A **job** ([`SshExecJobs`]) is a `!` line's shape, the remote twin of a
//!   Host job (`cognia-jobs`). Once started it runs until it exits or is
//!   stopped, whether or not anyone is watching. Its merged output is kept in
//!   a bounded ring readable by byte offset, so the window that started it, a
//!   reloaded window and the Job Center all follow the same job. It is
//!   stopped by id. Like a local job it has no timeout.
//!
//! # What Stop does to the remote process
//!
//! The command runs without a terminal (`exec` with no `pty-req`), like a
//! local job on pipes. On the in-process (`russh`) transport, stopping it:
//!
//! 1. sends the SSH `signal` request `TERM` (RFC 4254 §6.9). OpenSSH's sshd
//!    (7.9 and later) delivers it with `killpg` to the command's process
//!    group: the exec child is a session leader, so the shell and its
//!    foreground children get the same SIGTERM a local job's Stop sends.
//!    sshd refuses it for a forced command;
//! 2. waits [`StopPolicy::term_grace`] for the server to report the
//!    command's end (`exit-status` or `exit-signal`), then sends `KILL` and
//!    waits [`StopPolicy::kill_grace`] more;
//! 3. closes the channel.
//!
//! When the server reported the end, the stop is *confirmed*. When it did not
//! (a server older than OpenSSH 7.9, a forced command, a server that ignores
//! `signal` requests), only the channel was closed. Closing the channel of a
//! command with no terminal does not signal it: sshd keeps the process and
//! drops its pipes, so it runs on until it next writes output (and dies of
//! SIGPIPE) or finishes. The job then reports the stop as *unconfirmed*
//! rather than pretending it worked.
//!
//! The opt-in system OpenSSH transport cannot send a `signal` request from
//! outside the `ssh` client. There, Stop ends the local `ssh` process, which
//! closes the channel: always unconfirmed, with the same caveat.
//!
//! # Bounds
//!
//! A job keeps the last [`JOB_OUTPUT_RING_BYTES`] of its merged output while
//! it runs, and the last [`FINISHED_JOB_TAIL_BYTES`] once it has ended. A
//! reader that falls behind the ring gets an explicit truncation marker in
//! place of the dropped bytes. At most [`MAX_SSH_JOBS_PER_SESSION`] jobs run
//! per conversation and [`MAX_SSH_JOBS_GLOBAL`] on this desktop, the Host
//! supervisor's numbers. The newest [`MAX_RETAINED_FINISHED_JOBS`] ended jobs
//! stay readable. Jobs live in this process: when the app quits, their
//! connections close, with the same caveat as an unconfirmed stop.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use russh::client::Msg as ClientMsg;
use russh::{Channel, ChannelMsg, ChannelReadHalf, ChannelWriteHalf, Sig};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout};
use tokio::sync::{watch, Notify};
use tokio::time::Instant;

use crate::ssh::{HostedSshExec, SshSpawnRequest};
use crate::ssh_exec::{wrap_command_with_cwd, SshExecPool};

/// Merged output a running job keeps: the Host supervisor's ring size.
pub const JOB_OUTPUT_RING_BYTES: usize = 1024 * 1024;
/// Output an ended job keeps: four times the tail a transcript card shows.
pub const FINISHED_JOB_TAIL_BYTES: usize = 256 * 1024;
/// Ended jobs that stay readable, newest first.
pub const MAX_RETAINED_FINISHED_JOBS: usize = 64;
/// Running jobs per conversation (`cognia-jobs` `MAX_JOBS_PER_SESSION`).
pub const MAX_SSH_JOBS_PER_SESSION: usize = 8;
/// Running jobs on this desktop (`cognia-jobs` `MAX_JOBS_GLOBAL`).
pub const MAX_SSH_JOBS_GLOBAL: usize = 32;
/// The longest one `wait` blocks, as `background_job_wait` caps it.
pub const MAX_JOB_WAIT: Duration = Duration::from_secs(30);
/// The most one read returns, and the least it may ask for.
pub const MAX_JOB_READ_BYTES: usize = 256 * 1024;
pub const MIN_JOB_READ_BYTES: usize = 16;
/// The marker a reader gets in place of output the ring no longer holds.
pub const TRUNCATION_MARKER_PREFIX: &str = "[cognia: output truncated —";

const MAX_ID_CHARS: usize = 160;
const MAX_LABEL_CHARS: usize = 200;
const READ_CHUNK_BYTES: usize = 16 * 1024;

/// The marker standing in for `dropped` bytes a reader asked for and missed.
pub fn truncation_marker(dropped: u64) -> String {
    format!("{TRUNCATION_MARKER_PREFIX} {dropped} earlier bytes are no longer kept]\n")
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

/// Which stream a chunk came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExecStream {
    Stdout,
    Stderr,
}

/// What a transport reports about the command running on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TransportEvent {
    /// The server agreed to run the command.
    Accepted,
    /// The server declined to run it.
    Refused,
    Output(ExecStream, Vec<u8>),
    /// The command exited on its own with this status.
    ExitStatus(i32),
    /// The command died of this signal.
    ExitSignal(String),
    /// Nothing more will arrive. Repeats once reached.
    Closed,
}

/// A signal [`drive_exec`] asks the remote side to deliver.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RemoteSignal {
    Term,
    Kill,
}

impl RemoteSignal {
    fn sig(self) -> Sig {
        match self {
            RemoteSignal::Term => Sig::TERM,
            RemoteSignal::Kill => Sig::KILL,
        }
    }
}

/// The RFC 4254 name of a signal the server reported.
fn signal_name(sig: &Sig) -> String {
    match sig {
        Sig::ABRT => "ABRT".into(),
        Sig::ALRM => "ALRM".into(),
        Sig::FPE => "FPE".into(),
        Sig::HUP => "HUP".into(),
        Sig::ILL => "ILL".into(),
        Sig::INT => "INT".into(),
        Sig::KILL => "KILL".into(),
        Sig::PIPE => "PIPE".into(),
        Sig::QUIT => "QUIT".into(),
        Sig::SEGV => "SEGV".into(),
        Sig::TERM => "TERM".into(),
        Sig::USR1 => "USR1".into(),
        Sig::Custom(name) => name.clone(),
    }
}

/// One exec channel on a pooled `russh` connection.
pub(crate) struct ChannelTransport {
    /// Held so the connection outlives a pool eviction while the command runs.
    _connection: Arc<HostedSshExec>,
    read: ChannelReadHalf,
    write: ChannelWriteHalf<ClientMsg>,
}

impl ChannelTransport {
    pub(crate) fn new(connection: Arc<HostedSshExec>, channel: Channel<ClientMsg>) -> Self {
        let (read, write) = channel.split();
        Self {
            _connection: connection,
            read,
            write,
        }
    }

    async fn send_stdin(&mut self, bytes: &[u8]) -> Result<(), String> {
        if !bytes.is_empty() {
            self.write
                .data(bytes)
                .await
                .map_err(|error| error.to_string())?;
        }
        self.write.eof().await.map_err(|error| error.to_string())
    }

    /// Cancel safe: one `recv` per message, handled before the next await.
    async fn next_event(&mut self) -> TransportEvent {
        loop {
            let Some(message) = self.read.wait().await else {
                return TransportEvent::Closed;
            };
            match message {
                ChannelMsg::Success => return TransportEvent::Accepted,
                ChannelMsg::Failure => return TransportEvent::Refused,
                ChannelMsg::Data { data } => {
                    return TransportEvent::Output(ExecStream::Stdout, data.to_vec())
                }
                ChannelMsg::ExtendedData { data, ext: 1 } => {
                    return TransportEvent::Output(ExecStream::Stderr, data.to_vec())
                }
                ChannelMsg::ExitStatus { exit_status } => {
                    return TransportEvent::ExitStatus(
                        i32::try_from(exit_status).unwrap_or(i32::MAX),
                    )
                }
                ChannelMsg::ExitSignal {
                    signal_name: sig, ..
                } => return TransportEvent::ExitSignal(signal_name(&sig)),
                ChannelMsg::Close => return TransportEvent::Closed,
                _ => {}
            }
        }
    }

    async fn signal(&mut self, signal: RemoteSignal) -> bool {
        self.write.signal(signal.sig()).await.is_ok()
    }

    async fn close(&mut self) {
        let _ = self.write.close().await;
    }
}

/// A local child process speaking for the remote command: the system `ssh`
/// client. It cannot forward a signal, so stopping it ends the child.
pub(crate) struct ProcessTransport {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: Option<ChildStdout>,
    stderr: Option<ChildStderr>,
    done: bool,
}

/// Read from a pipe that may already be at its end, which never resolves.
async fn read_pipe<R: AsyncRead + Unpin>(pipe: &mut Option<R>, buffer: &mut [u8]) -> usize {
    match pipe {
        Some(reader) => reader.read(buffer).await.unwrap_or(0),
        None => std::future::pending().await,
    }
}

impl ProcessTransport {
    pub(crate) fn new(mut child: Child) -> Self {
        Self {
            stdin: child.stdin.take(),
            stdout: child.stdout.take(),
            stderr: child.stderr.take(),
            child,
            done: false,
        }
    }

    async fn send_stdin(&mut self, bytes: &[u8]) -> Result<(), String> {
        if let Some(mut stdin) = self.stdin.take() {
            if !bytes.is_empty() {
                stdin
                    .write_all(bytes)
                    .await
                    .map_err(|error| error.to_string())?;
            }
            // Dropping the pipe is the end of file.
        }
        Ok(())
    }

    /// Every byte both pipes hold comes out before the exit status does.
    async fn next_event(&mut self) -> TransportEvent {
        let mut out = [0u8; READ_CHUNK_BYTES];
        let mut err = [0u8; READ_CHUNK_BYTES];
        loop {
            if self.done {
                return TransportEvent::Closed;
            }
            if self.stdout.is_none() && self.stderr.is_none() {
                self.done = true;
                return match self.child.wait().await {
                    Ok(status) => match status.code() {
                        Some(code) => TransportEvent::ExitStatus(code),
                        // The `ssh` client itself died of a signal: what the
                        // remote command did is unknown.
                        None => TransportEvent::Closed,
                    },
                    Err(_) => TransportEvent::Closed,
                };
            }
            tokio::select! {
                read = read_pipe(&mut self.stdout, &mut out) => {
                    if read == 0 {
                        self.stdout = None;
                    } else {
                        return TransportEvent::Output(ExecStream::Stdout, out[..read].to_vec());
                    }
                }
                read = read_pipe(&mut self.stderr, &mut err) => {
                    if read == 0 {
                        self.stderr = None;
                    } else {
                        return TransportEvent::Output(ExecStream::Stderr, err[..read].to_vec());
                    }
                }
            }
        }
    }

    async fn close(&mut self) {
        if !self.done {
            let _ = self.child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(1), self.child.wait()).await;
        }
        self.done = true;
        self.stdin = None;
        self.stdout = None;
        self.stderr = None;
    }
}

/// The transports a command can run over.
pub(crate) enum ExecTransport {
    Channel(Box<ChannelTransport>),
    Process(Box<ProcessTransport>),
    #[cfg(test)]
    Fake(Box<tests::FakeTransport>),
}

impl ExecTransport {
    async fn send_stdin(&mut self, bytes: &[u8]) -> Result<(), String> {
        match self {
            ExecTransport::Channel(transport) => transport.send_stdin(bytes).await,
            ExecTransport::Process(transport) => transport.send_stdin(bytes).await,
            #[cfg(test)]
            ExecTransport::Fake(transport) => transport.send_stdin(bytes),
        }
    }

    async fn next_event(&mut self) -> TransportEvent {
        match self {
            ExecTransport::Channel(transport) => transport.next_event().await,
            ExecTransport::Process(transport) => transport.next_event().await,
            #[cfg(test)]
            ExecTransport::Fake(transport) => transport.next_event().await,
        }
    }

    /// Ask the remote side to deliver `signal`. False when this transport has
    /// no way to, or the request could not be sent.
    async fn signal(&mut self, signal: RemoteSignal) -> bool {
        match self {
            ExecTransport::Channel(transport) => transport.signal(signal).await,
            ExecTransport::Process(_) => false,
            #[cfg(test)]
            ExecTransport::Fake(transport) => transport.signal(signal),
        }
    }

    async fn close(&mut self) {
        match self {
            ExecTransport::Channel(transport) => transport.close().await,
            ExecTransport::Process(transport) => transport.close().await,
            #[cfg(test)]
            ExecTransport::Fake(transport) => transport.close(),
        }
    }
}

/// A command started on a transport, and what to say about where it runs.
pub(crate) struct OpenedExec {
    pub transport: ExecTransport,
    pub host_key_fingerprint: String,
    pub transport_kind: &'static str,
}

/// A connection that can start the job's command. Connecting is the part a
/// Stop may abandon, because nothing was sent yet; launching is not.
pub(crate) trait ExecLauncher: Send + 'static {
    fn launch(self, command: String) -> impl Future<Output = Result<OpenedExec, String>> + Send;
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

/// How long a stopped command gets after each signal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StopPolicy {
    /// After `TERM`: `cognia-jobs`' `KILL_ESCALATION`.
    pub term_grace: Duration,
    /// After `KILL`, before the channel is closed regardless.
    pub kill_grace: Duration,
}

impl StopPolicy {
    pub const STANDARD: Self = Self {
        term_grace: Duration::from_secs(3),
        kill_grace: Duration::from_secs(2),
    };
}

/// Why a command was stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StopCause {
    /// Someone asked: Stop, a cancelled tool call.
    Requested,
    /// A one-shot command's deadline passed.
    Deadline,
}

/// What stopping a command achieved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StopReport {
    pub cause: StopCause,
    /// The server reported the command's end after the stop.
    pub confirmed: bool,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
}

/// How a streamed command ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ExecEnd {
    /// It exited on its own with this status.
    Exited(i32),
    /// It died of a signal nobody here sent.
    Signalled(String),
    /// It was stopped from here.
    Stopped(StopReport),
    /// The server would not start it.
    Refused,
    /// The channel ended before an exit was reported: the outcome is unknown.
    Lost(String),
}

enum Reported {
    Status(i32),
    Signal(String),
}

impl Reported {
    fn into_end(self) -> ExecEnd {
        match self {
            Reported::Status(code) => ExecEnd::Exited(code),
            Reported::Signal(name) => ExecEnd::Signalled(name),
        }
    }
}

/// Resolve once `cancel` holds `true`. A dropped sender never cancels.
pub(crate) async fn cancelled(cancel: &mut watch::Receiver<bool>) {
    loop {
        if *cancel.borrow_and_update() {
            return;
        }
        if cancel.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

/// A receiver that never cancels, for a caller that gave no id.
pub(crate) fn never_cancelled() -> watch::Receiver<bool> {
    let (_sender, receiver) = watch::channel(false);
    receiver
}

enum Step {
    Event(TransportEvent),
    Stop(StopCause),
}

/// Run a started command to its end: feed it `stdin` and then end of file,
/// hand every output chunk to `sink` as it arrives, and stop it when `cancel`
/// turns true or `deadline` passes.
pub(crate) async fn drive_exec<S>(
    transport: &mut ExecTransport,
    stdin: &[u8],
    sink: &mut S,
    cancel: &mut watch::Receiver<bool>,
    deadline: Option<Duration>,
    policy: StopPolicy,
) -> ExecEnd
where
    S: FnMut(ExecStream, &[u8]) + Send,
{
    let clock = async {
        match deadline {
            Some(limit) => tokio::time::sleep(limit).await,
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(clock);

    // The command may already be running: a failed write is an unknown
    // outcome, not a refusal.
    let fed = tokio::select! {
        biased;
        _ = cancelled(cancel) => Err(StopCause::Requested),
        _ = &mut clock => Err(StopCause::Deadline),
        sent = transport.send_stdin(stdin) => Ok(sent),
    };
    match fed {
        Err(cause) => return ExecEnd::Stopped(stop(transport, sink, cause, None, policy).await),
        Ok(Err(error)) => {
            transport.close().await;
            return ExecEnd::Lost(format!("the command's input could not be sent: {error}"));
        }
        Ok(Ok(())) => {}
    }

    let mut accepted = false;
    let mut reported: Option<Reported> = None;
    loop {
        let step = tokio::select! {
            biased;
            _ = cancelled(cancel) => Step::Stop(StopCause::Requested),
            _ = &mut clock => Step::Stop(StopCause::Deadline),
            event = transport.next_event() => Step::Event(event),
        };
        match step {
            Step::Event(TransportEvent::Accepted) => accepted = true,
            // Only the reply to `exec` can fail here: nothing else asked for
            // one, so the command never started.
            Step::Event(TransportEvent::Refused) if !accepted => {
                transport.close().await;
                return ExecEnd::Refused;
            }
            Step::Event(TransportEvent::Refused) => {}
            Step::Event(TransportEvent::Output(stream, data)) => sink(stream, &data),
            Step::Event(TransportEvent::ExitStatus(code)) => {
                reported = Some(Reported::Status(code));
            }
            Step::Event(TransportEvent::ExitSignal(name)) => {
                reported = Some(Reported::Signal(name));
            }
            Step::Event(TransportEvent::Closed) => {
                return match reported {
                    Some(end) => end.into_end(),
                    None => ExecEnd::Lost(
                        "the channel closed before the command reported an exit".into(),
                    ),
                };
            }
            // It already ended on its own; only the close was still to come.
            Step::Stop(_) if reported.is_some() => {
                transport.close().await;
                return reported.map(Reported::into_end).unwrap_or(ExecEnd::Refused);
            }
            Step::Stop(cause) => {
                return ExecEnd::Stopped(stop(transport, sink, cause, None, policy).await)
            }
        }
    }
}

/// `TERM`, a grace, `KILL`, a grace, then close the channel. The command's
/// output keeps flowing to `sink` until it ends.
async fn stop<S>(
    transport: &mut ExecTransport,
    sink: &mut S,
    cause: StopCause,
    mut reported: Option<Reported>,
    policy: StopPolicy,
) -> StopReport
where
    S: FnMut(ExecStream, &[u8]) + Send,
{
    if reported.is_none() {
        'signals: for (signal, grace) in [
            (RemoteSignal::Term, policy.term_grace),
            (RemoteSignal::Kill, policy.kill_grace),
        ] {
            if !transport.signal(signal).await {
                break;
            }
            let until = Instant::now() + grace;
            loop {
                match tokio::time::timeout_at(until, transport.next_event()).await {
                    Err(_) => break,
                    Ok(TransportEvent::Output(stream, data)) => sink(stream, &data),
                    Ok(TransportEvent::ExitStatus(code)) => {
                        reported = Some(Reported::Status(code));
                    }
                    Ok(TransportEvent::ExitSignal(name)) => {
                        reported = Some(Reported::Signal(name));
                    }
                    Ok(TransportEvent::Closed) => break 'signals,
                    Ok(TransportEvent::Accepted | TransportEvent::Refused) => {}
                }
            }
            if reported.is_some() {
                break;
            }
        }
    }
    transport.close().await;
    let (exit_code, signal) = match reported {
        Some(Reported::Status(code)) => (Some(code), None),
        Some(Reported::Signal(name)) => (None, Some(name)),
        None => (None, None),
    };
    StopReport {
        cause,
        confirmed: exit_code.is_some() || signal.is_some(),
        exit_code,
        signal,
    }
}

/// A one-shot command's output: each stream bounded on its own.
pub(crate) struct CollectedOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub truncated: bool,
    max: usize,
}

impl CollectedOutput {
    pub(crate) fn new(max: usize) -> Self {
        Self {
            stdout: Vec::new(),
            stderr: Vec::new(),
            truncated: false,
            max,
        }
    }

    pub(crate) fn push(&mut self, stream: ExecStream, data: &[u8]) {
        let buffer = match stream {
            ExecStream::Stdout => &mut self.stdout,
            ExecStream::Stderr => &mut self.stderr,
        };
        let room = self.max.saturating_sub(buffer.len());
        if data.len() > room {
            self.truncated = true;
        }
        buffer.extend_from_slice(&data[..data.len().min(room)]);
    }
}

// ---------------------------------------------------------------------------
// The output ring
// ---------------------------------------------------------------------------

fn is_continuation(byte: u8) -> bool {
    byte & 0xc0 == 0x80
}

/// Drop a character the slice cut in two; it comes whole in the next read.
fn trim_incomplete_tail(bytes: &mut Vec<u8>) {
    if let Some(index) = bytes.iter().rposition(|byte| !is_continuation(*byte)) {
        if std::str::from_utf8(&bytes[index..]).is_err_and(|error| error.error_len().is_none()) {
            bytes.truncate(index);
        }
    }
}

/// A job's merged output: the newest `capacity` bytes, addressed by their
/// offset in everything the command ever printed.
struct OutputRing {
    bytes: VecDeque<u8>,
    /// Offset of `bytes[0]`: everything before it was dropped.
    base: u64,
    capacity: usize,
}

struct RingSlice {
    from_offset: u64,
    next_offset: u64,
    bytes: Vec<u8>,
    /// Bytes the reader asked for that are no longer kept.
    dropped: u64,
}

impl OutputRing {
    fn new(capacity: usize) -> Self {
        Self {
            bytes: VecDeque::new(),
            base: 0,
            capacity,
        }
    }

    fn total(&self) -> u64 {
        self.base + self.bytes.len() as u64
    }

    fn push(&mut self, data: &[u8]) {
        if data.len() >= self.capacity {
            let skip = data.len() - self.capacity;
            self.base += self.bytes.len() as u64 + skip as u64;
            self.bytes.clear();
            self.bytes.extend(&data[skip..]);
            return;
        }
        let overflow = (self.bytes.len() + data.len()).saturating_sub(self.capacity);
        if overflow > 0 {
            self.bytes.drain(..overflow);
            self.base += overflow as u64;
        }
        self.bytes.extend(data);
    }

    fn shrink_to(&mut self, capacity: usize) {
        self.capacity = capacity;
        let overflow = self.bytes.len().saturating_sub(capacity);
        if overflow > 0 {
            self.bytes.drain(..overflow);
            self.base += overflow as u64;
        }
        self.bytes.shrink_to_fit();
    }

    /// Up to `max` bytes from `from`, never starting or ending inside a
    /// character unless the job is `settled` and the bytes are its last.
    fn read(&self, from: u64, max: usize, settled: bool) -> RingSlice {
        let total = self.total();
        let mut start = from.min(total);
        let mut dropped = 0;
        if start < self.base {
            dropped = self.base - start;
            start = self.base;
        }
        let mut index = (start - self.base) as usize;
        if index < self.bytes.len() && is_continuation(self.bytes[index]) {
            // Look back for the character's first byte while the ring still
            // holds it; past a dropped head, step forward to the next one.
            let lead = (1..=3)
                .take_while(|back| *back <= index)
                .find(|back| !is_continuation(self.bytes[index - back]));
            match lead {
                Some(back) if dropped == 0 => index -= back,
                _ => {
                    while index < self.bytes.len() && is_continuation(self.bytes[index]) {
                        index += 1;
                        if dropped > 0 {
                            dropped += 1;
                        }
                    }
                }
            }
            start = self.base + index as u64;
        }
        let take = (self.bytes.len() - index).min(max);
        let mut bytes: Vec<u8> = self.bytes.range(index..index + take).copied().collect();
        let reaches_end = index + take == self.bytes.len();
        if !(reaches_end && settled) {
            trim_incomplete_tail(&mut bytes);
        }
        RingSlice {
            from_offset: start,
            next_offset: start + bytes.len() as u64,
            bytes,
            dropped,
        }
    }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

/// A job's lifecycle, in the Host supervisor's vocabulary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SshExecJobStatus {
    Running,
    /// It exited on its own; `exit_code` is its status.
    Exited,
    /// It was stopped from here; `stop_confirmed` says whether the host
    /// reported its end.
    Killed,
    /// It died of a signal nobody here sent, or the channel ended before it
    /// reported an exit.
    Interrupted,
    /// It never ran: no connection, a refused command.
    Failed,
}

/// Start a `!` line on an SSH host as a job.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecJobStartRequest {
    pub profile: SshSpawnRequest,
    /// The conversation it belongs to.
    pub session_id: String,
    /// Minted by the caller, so its card can be posted before the host is
    /// dialled. Refused when already in use.
    pub job_id: String,
    pub command: String,
    /// The confined remote working directory.
    pub cwd: String,
    #[serde(default)]
    pub label: Option<String>,
}

/// A job as every command reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecJobRecord {
    pub id: String,
    pub session_id: String,
    pub command: String,
    pub cwd: String,
    pub label: Option<String>,
    /// Where it runs, as `user@host[:port]`, for the Job Center.
    pub host: Option<String>,
    pub status: SshExecJobStatus,
    pub exit_code: Option<i32>,
    /// The signal it died of, when the host reported one.
    pub signal: Option<String>,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    /// Bytes it ever printed.
    pub total_output_bytes: u64,
    /// The oldest offset still readable.
    pub first_retained_offset: u64,
    /// A Stop is in progress.
    pub stopping: bool,
    /// For a stopped job: whether the host reported the command's end.
    pub stop_confirmed: Option<bool>,
    /// Why it failed or was interrupted, in English for the log.
    pub detail: Option<String>,
    pub host_key_fingerprint: Option<String>,
    pub transport: Option<String>,
}

/// A slice of a job's merged output, addressed by byte offset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecJobSlice {
    /// Where `data`'s bytes start: past the asked offset when bytes were dropped.
    pub from_offset: u64,
    pub next_offset: u64,
    /// Lossy UTF-8, led by a truncation marker when `dropped_bytes` is non-zero.
    pub data: String,
    pub status: SshExecJobStatus,
    pub exit_code: Option<i32>,
    pub has_more: bool,
    /// Bytes between the asked offset and `from_offset` that are gone.
    pub dropped_bytes: u64,
}

struct JobState {
    output: OutputRing,
    status: SshExecJobStatus,
    exit_code: Option<i32>,
    signal: Option<String>,
    ended_at_ms: Option<i64>,
    stopping: bool,
    stop_confirmed: Option<bool>,
    detail: Option<String>,
    host_key_fingerprint: Option<String>,
    transport: Option<&'static str>,
}

struct JobEntry {
    id: String,
    session_id: String,
    command: String,
    /// What the host runs: `command` inside `cwd`.
    command_line: String,
    cwd: String,
    label: Option<String>,
    host: Option<String>,
    started_at_ms: i64,
    state: Mutex<JobState>,
    /// Fires when output lands or the job ends, for `wait`.
    notify: Notify,
    cancel: watch::Sender<bool>,
}

/// How a job's run ended, before it is written into its state.
enum JobEnd {
    StoppedBeforeStart,
    Failed(String),
    Ran(ExecEnd),
}

impl JobEntry {
    fn record(&self) -> SshExecJobRecord {
        let state = self.state.lock();
        SshExecJobRecord {
            id: self.id.clone(),
            session_id: self.session_id.clone(),
            command: self.command.clone(),
            cwd: self.cwd.clone(),
            label: self.label.clone(),
            host: self.host.clone(),
            status: state.status,
            exit_code: state.exit_code,
            signal: state.signal.clone(),
            started_at_ms: self.started_at_ms,
            ended_at_ms: state.ended_at_ms,
            total_output_bytes: state.output.total(),
            first_retained_offset: state.output.base,
            stopping: state.stopping,
            stop_confirmed: state.stop_confirmed,
            detail: state.detail.clone(),
            host_key_fingerprint: state.host_key_fingerprint.clone(),
            transport: state.transport.map(str::to_string),
        }
    }

    fn is_running(&self) -> bool {
        self.state.lock().status == SshExecJobStatus::Running
    }

    fn append(&self, data: &[u8]) {
        self.state.lock().output.push(data);
        self.notify.notify_waiters();
    }

    fn connected(&self, opened: &OpenedExec) {
        let mut state = self.state.lock();
        state.host_key_fingerprint = Some(opened.host_key_fingerprint.clone());
        state.transport = Some(opened.transport_kind);
    }

    /// Ask the run to stop. False when it already ended.
    fn request_stop(&self) -> bool {
        {
            let mut state = self.state.lock();
            if state.status != SshExecJobStatus::Running {
                return false;
            }
            state.stopping = true;
        }
        self.cancel.send_replace(true);
        self.notify.notify_waiters();
        true
    }

    fn settle(&self, end: JobEnd) {
        {
            let mut state = self.state.lock();
            match end {
                JobEnd::StoppedBeforeStart => {
                    state.status = SshExecJobStatus::Killed;
                    // Nothing was sent, so nothing runs.
                    state.stop_confirmed = Some(true);
                    state.detail = Some("stopped before the command was sent".into());
                }
                JobEnd::Failed(detail) => {
                    state.status = SshExecJobStatus::Failed;
                    state.detail = Some(detail);
                }
                JobEnd::Ran(ExecEnd::Exited(code)) => {
                    state.status = SshExecJobStatus::Exited;
                    state.exit_code = Some(code);
                }
                JobEnd::Ran(ExecEnd::Signalled(name)) => {
                    state.status = SshExecJobStatus::Interrupted;
                    state.detail = Some(format!("the command was ended by signal {name}"));
                    state.signal = Some(name);
                }
                JobEnd::Ran(ExecEnd::Refused) => {
                    state.status = SshExecJobStatus::Failed;
                    state.detail = Some("the server would not start the command".into());
                }
                JobEnd::Ran(ExecEnd::Lost(detail)) => {
                    state.status = SshExecJobStatus::Interrupted;
                    state.detail = Some(detail);
                }
                JobEnd::Ran(ExecEnd::Stopped(report)) => {
                    state.status = SshExecJobStatus::Killed;
                    state.exit_code = report.exit_code;
                    state.signal = report.signal;
                    state.stop_confirmed = Some(report.confirmed);
                    if !report.confirmed {
                        state.detail = Some(
                            "the host did not confirm that the command ended; the channel was closed".into(),
                        );
                    }
                }
            }
            state.stopping = false;
            state.ended_at_ms = Some(now_ms());
            state.output.shrink_to(FINISHED_JOB_TAIL_BYTES);
        }
        self.notify.notify_waiters();
    }

    fn read(&self, from: u64, max: usize) -> SshExecJobSlice {
        let state = self.state.lock();
        let settled = state.status != SshExecJobStatus::Running;
        let slice = state.output.read(from, max, settled);
        let mut data = if slice.dropped > 0 {
            truncation_marker(slice.dropped)
        } else {
            String::new()
        };
        data.push_str(&String::from_utf8_lossy(&slice.bytes));
        SshExecJobSlice {
            from_offset: slice.from_offset,
            next_offset: slice.next_offset,
            data,
            status: state.status,
            exit_code: state.exit_code,
            has_more: slice.next_offset < state.output.total(),
            dropped_bytes: slice.dropped,
        }
    }
}

/// What a job runs, already validated.
struct JobSpec {
    id: String,
    session_id: String,
    command: String,
    command_line: String,
    cwd: String,
    label: Option<String>,
    host: Option<String>,
}

/// A conversation id or a job id: what `background_job_spawn_session`
/// accepts for its session, so nothing can smuggle a path or a delimiter.
fn validate_id(kind: &str, value: &str) -> Result<(), String> {
    let valid = !value.is_empty()
        && value.len() <= MAX_ID_CHARS
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'));
    if valid {
        Ok(())
    } else {
        Err(format!("invalid {kind}"))
    }
}

impl JobSpec {
    fn new(
        id: &str,
        session_id: &str,
        command: &str,
        cwd: &str,
        label: Option<&str>,
    ) -> Result<Self, String> {
        validate_id("SSH job id", id)?;
        validate_id("conversation id", session_id)?;
        let command_line = wrap_command_with_cwd(Some(cwd), command)?;
        let label = label
            .map(str::trim)
            .filter(|label| !label.is_empty())
            .map(|label| label.chars().take(MAX_LABEL_CHARS).collect());
        Ok(Self {
            id: id.to_string(),
            session_id: session_id.to_string(),
            command: command.to_string(),
            command_line,
            cwd: cwd.trim().to_string(),
            label,
            host: None,
        })
    }
}

/// `user@host`, with the port when it is not 22: where a job runs.
fn profile_host(profile: &SshSpawnRequest) -> String {
    if profile.port == 22 {
        format!("{}@{}", profile.username, profile.host)
    } else {
        format!("{}@{}:{}", profile.username, profile.host, profile.port)
    }
}

/// A one-shot command's cancel handle, removed when the command returns.
pub struct ExecRegistration {
    jobs: Arc<SshExecJobs>,
    id: String,
    receiver: watch::Receiver<bool>,
}

impl ExecRegistration {
    pub fn receiver(&self) -> watch::Receiver<bool> {
        self.receiver.clone()
    }
}

impl Drop for ExecRegistration {
    fn drop(&mut self) {
        self.jobs.execs.lock().remove(&self.id);
    }
}

/// This desktop's remote jobs, and the cancel handles of its one-shot
/// commands. One per process (`host_bridge`), shared by every window.
pub struct SshExecJobs {
    jobs: Mutex<HashMap<String, Arc<JobEntry>>>,
    /// Ended jobs, oldest first, for retention.
    finished: Mutex<VecDeque<String>>,
    execs: Mutex<HashMap<String, watch::Sender<bool>>>,
    policy: StopPolicy,
}

impl Default for SshExecJobs {
    fn default() -> Self {
        Self::with_stop_policy(StopPolicy::STANDARD)
    }
}

impl SshExecJobs {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_stop_policy(policy: StopPolicy) -> Self {
        Self {
            jobs: Mutex::new(HashMap::new()),
            finished: Mutex::new(VecDeque::new()),
            execs: Mutex::new(HashMap::new()),
            policy,
        }
    }

    /// Start a `!` line on its workspace's host. Returns as soon as the job
    /// is registered; dialling, the command and its end happen in the job's
    /// task on the current runtime.
    pub fn start_on_pool(
        self: &Arc<Self>,
        pool: Arc<SshExecPool>,
        request: SshExecJobStartRequest,
        known_hosts_path: PathBuf,
    ) -> Result<SshExecJobRecord, String> {
        request.profile.validate()?;
        let mut spec = JobSpec::new(
            &request.job_id,
            &request.session_id,
            &request.command,
            &request.cwd,
            request.label.as_deref(),
        )?;
        spec.host = Some(profile_host(&request.profile));
        let profile = request.profile;
        self.start(spec, async move {
            pool.connect(&profile, known_hosts_path).await
        })
    }

    fn start<L, C>(self: &Arc<Self>, spec: JobSpec, connect: C) -> Result<SshExecJobRecord, String>
    where
        L: ExecLauncher,
        C: Future<Output = Result<L, String>> + Send + 'static,
    {
        let (cancel, _) = watch::channel(false);
        let entry = Arc::new(JobEntry {
            id: spec.id,
            session_id: spec.session_id,
            command: spec.command,
            command_line: spec.command_line,
            cwd: spec.cwd,
            label: spec.label,
            host: spec.host,
            started_at_ms: now_ms(),
            state: Mutex::new(JobState {
                output: OutputRing::new(JOB_OUTPUT_RING_BYTES),
                status: SshExecJobStatus::Running,
                exit_code: None,
                signal: None,
                ended_at_ms: None,
                stopping: false,
                stop_confirmed: None,
                detail: None,
                host_key_fingerprint: None,
                transport: None,
            }),
            notify: Notify::new(),
            cancel,
        });
        {
            let mut jobs = self.jobs.lock();
            if jobs.contains_key(&entry.id) || self.execs.lock().contains_key(&entry.id) {
                return Err(format!("the SSH job id {} is already in use", entry.id));
            }
            let running: Vec<&Arc<JobEntry>> =
                jobs.values().filter(|job| job.is_running()).collect();
            if running.len() >= MAX_SSH_JOBS_GLOBAL {
                return Err(format!(
                    "at most {MAX_SSH_JOBS_GLOBAL} commands may run on SSH hosts at once; stop one first"
                ));
            }
            if running
                .iter()
                .filter(|job| job.session_id == entry.session_id)
                .count()
                >= MAX_SSH_JOBS_PER_SESSION
            {
                return Err(format!(
                    "at most {MAX_SSH_JOBS_PER_SESSION} commands may run on SSH hosts at once in one conversation; stop one first"
                ));
            }
            jobs.insert(entry.id.clone(), Arc::clone(&entry));
        }
        let record = entry.record();
        tokio::spawn(run_job(Arc::clone(self), entry, connect));
        Ok(record)
    }

    fn retire(&self, id: &str) {
        let evicted: Vec<String> = {
            let mut finished = self.finished.lock();
            finished.push_back(id.to_string());
            let excess = finished.len().saturating_sub(MAX_RETAINED_FINISHED_JOBS);
            finished.drain(..excess).collect()
        };
        if !evicted.is_empty() {
            let mut jobs = self.jobs.lock();
            for id in evicted {
                jobs.remove(&id);
            }
        }
    }

    fn entry(&self, id: &str) -> Result<Arc<JobEntry>, String> {
        self.jobs
            .lock()
            .get(id)
            .cloned()
            .ok_or_else(|| format!("no SSH job {id} on this desktop"))
    }

    /// Jobs this desktop knows, oldest first; one conversation's when given.
    pub fn list(&self, session_id: Option<&str>) -> Vec<SshExecJobRecord> {
        let entries: Vec<Arc<JobEntry>> = self
            .jobs
            .lock()
            .values()
            .filter(|job| session_id.is_none_or(|id| job.session_id == id))
            .cloned()
            .collect();
        let mut records: Vec<SshExecJobRecord> = entries.iter().map(|job| job.record()).collect();
        records.sort_by(|a, b| {
            a.started_at_ms
                .cmp(&b.started_at_ms)
                .then_with(|| a.id.cmp(&b.id))
        });
        records
    }

    pub fn get(&self, id: &str) -> Option<SshExecJobRecord> {
        self.jobs.lock().get(id).map(|job| job.record())
    }

    /// Output from `from_offset`, up to `max_bytes`.
    pub fn read(
        &self,
        id: &str,
        from_offset: u64,
        max_bytes: usize,
    ) -> Result<SshExecJobSlice, String> {
        let max = max_bytes.clamp(MIN_JOB_READ_BYTES, MAX_JOB_READ_BYTES);
        Ok(self.entry(id)?.read(from_offset, max))
    }

    /// Like [`Self::read`], but waits up to `wait` (at most [`MAX_JOB_WAIT`])
    /// for bytes past `from_offset` or the job's end.
    pub async fn wait(
        &self,
        id: &str,
        from_offset: u64,
        max_bytes: usize,
        wait: Duration,
    ) -> Result<SshExecJobSlice, String> {
        let entry = self.entry(id)?;
        let max = max_bytes.clamp(MIN_JOB_READ_BYTES, MAX_JOB_READ_BYTES);
        let deadline = Instant::now() + wait.min(MAX_JOB_WAIT);
        loop {
            // Registered before the read: a notification that lands after
            // this wakes it, and one that landed before is in the read.
            let notified = entry.notify.notified();
            let slice = entry.read(from_offset, max);
            if !slice.data.is_empty() || slice.status != SshExecJobStatus::Running {
                return Ok(slice);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(slice);
            }
            let _ = tokio::time::timeout(remaining, notified).await;
        }
    }

    /// Stop the job or one-shot command `id`. False when nothing by that id
    /// is running.
    pub fn cancel(&self, id: &str) -> bool {
        let job = self.jobs.lock().get(id).cloned();
        if let Some(job) = job {
            return job.request_stop();
        }
        match self.execs.lock().get(id) {
            Some(sender) => {
                sender.send_replace(true);
                true
            }
            None => false,
        }
    }

    /// Make a one-shot command cancellable as `id` while the registration lives.
    pub fn register_exec(self: &Arc<Self>, id: &str) -> Result<ExecRegistration, String> {
        validate_id("SSH command id", id)?;
        if self.jobs.lock().contains_key(id) {
            return Err(format!("the SSH command id {id} is already in use"));
        }
        let mut execs = self.execs.lock();
        if execs.contains_key(id) {
            return Err(format!("the SSH command id {id} is already in use"));
        }
        let (sender, receiver) = watch::channel(false);
        execs.insert(id.to_string(), sender);
        Ok(ExecRegistration {
            jobs: Arc::clone(self),
            id: id.to_string(),
            receiver,
        })
    }
}

async fn run_job<L, C>(jobs: Arc<SshExecJobs>, entry: Arc<JobEntry>, connect: C)
where
    L: ExecLauncher,
    C: Future<Output = Result<L, String>> + Send + 'static,
{
    let mut cancel = entry.cancel.subscribe();
    let policy = jobs.policy;
    let end = async {
        // Only the dial races Stop: until it returns, nothing was sent.
        let connected = tokio::select! {
            biased;
            _ = cancelled(&mut cancel) => None,
            connected = connect => Some(connected),
        };
        let launcher = match connected {
            None => return JobEnd::StoppedBeforeStart,
            Some(Err(error)) => return JobEnd::Failed(error),
            Some(Ok(launcher)) => launcher,
        };
        let mut opened = match launcher.launch(entry.command_line.clone()).await {
            Ok(opened) => opened,
            Err(error) => return JobEnd::Failed(error),
        };
        entry.connected(&opened);
        let output = Arc::clone(&entry);
        let mut sink = move |_stream: ExecStream, data: &[u8]| output.append(data);
        JobEnd::Ran(
            drive_exec(
                &mut opened.transport,
                b"",
                &mut sink,
                &mut cancel,
                None,
                policy,
            )
            .await,
        )
    }
    .await;
    entry.settle(end);
    jobs.retire(&entry.id);
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use tokio::sync::mpsc;

    use super::*;
    use crate::ssh::{test_server, HostKeyTrustPolicy, SshAuthMethod, SshTransportKind};
    use crate::ssh_exec::SshExecCommandRequest;

    const QUICK: StopPolicy = StopPolicy {
        term_grace: Duration::from_millis(150),
        kill_grace: Duration::from_millis(150),
    };

    // -- A scripted transport --------------------------------------------

    /// How a fake command answers a signal.
    #[derive(Clone, Copy)]
    pub(crate) enum OnSignal {
        /// Dies of it, as sshd's `killpg` makes it.
        Die,
        /// Ignores `TERM`, dies of `KILL`.
        DieOnKill,
        /// Never hears it: a server that ignores `signal` requests.
        Ignore,
        /// Cannot be signalled at all: the system `ssh` client.
        Unsupported,
    }

    pub(crate) struct FakeTransport {
        events: mpsc::UnboundedReceiver<TransportEvent>,
        queued: VecDeque<TransportEvent>,
        on_signal: OnSignal,
        signals: Arc<Mutex<Vec<RemoteSignal>>>,
        stdin: Arc<Mutex<Vec<u8>>>,
        closed: Arc<AtomicBool>,
        done: bool,
    }

    impl FakeTransport {
        pub(crate) fn send_stdin(&mut self, bytes: &[u8]) -> Result<(), String> {
            self.stdin.lock().extend_from_slice(bytes);
            Ok(())
        }

        pub(crate) async fn next_event(&mut self) -> TransportEvent {
            if self.done {
                return TransportEvent::Closed;
            }
            let event = match self.queued.pop_front() {
                Some(event) => event,
                None => self.events.recv().await.unwrap_or(TransportEvent::Closed),
            };
            if event == TransportEvent::Closed {
                self.done = true;
            }
            event
        }

        pub(crate) fn signal(&mut self, signal: RemoteSignal) -> bool {
            self.signals.lock().push(signal);
            let dies = match self.on_signal {
                OnSignal::Unsupported => return false,
                OnSignal::Ignore => false,
                OnSignal::Die => true,
                OnSignal::DieOnKill => signal == RemoteSignal::Kill,
            };
            if dies {
                let name = match signal {
                    RemoteSignal::Term => "TERM",
                    RemoteSignal::Kill => "KILL",
                };
                self.queued
                    .push_back(TransportEvent::ExitSignal(name.into()));
                self.queued.push_back(TransportEvent::Closed);
            }
            true
        }

        pub(crate) fn close(&mut self) {
            self.closed.store(true, Ordering::SeqCst);
            self.done = true;
        }
    }

    struct Fake {
        events: mpsc::UnboundedSender<TransportEvent>,
        signals: Arc<Mutex<Vec<RemoteSignal>>>,
        stdin: Arc<Mutex<Vec<u8>>>,
        closed: Arc<AtomicBool>,
    }

    fn scripted(on_signal: OnSignal) -> (Fake, ExecTransport) {
        let (sender, receiver) = mpsc::unbounded_channel();
        let signals = Arc::new(Mutex::new(Vec::new()));
        let stdin = Arc::new(Mutex::new(Vec::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let transport = FakeTransport {
            events: receiver,
            queued: VecDeque::new(),
            on_signal,
            signals: Arc::clone(&signals),
            stdin: Arc::clone(&stdin),
            closed: Arc::clone(&closed),
            done: false,
        };
        (
            Fake {
                events: sender,
                signals,
                stdin,
                closed,
            },
            ExecTransport::Fake(Box::new(transport)),
        )
    }

    impl Fake {
        fn emit(&self, event: TransportEvent) {
            let _ = self.events.send(event);
        }

        fn out(&self, text: &str) {
            self.emit(TransportEvent::Output(
                ExecStream::Stdout,
                text.as_bytes().to_vec(),
            ));
        }

        fn signals(&self) -> Vec<RemoteSignal> {
            self.signals.lock().clone()
        }
    }

    /// A launcher that hands over a prepared fake transport.
    struct FakeLauncher(Option<ExecTransport>);

    impl ExecLauncher for FakeLauncher {
        async fn launch(mut self, _command: String) -> Result<OpenedExec, String> {
            Ok(OpenedExec {
                transport: self.0.take().ok_or_else(|| "no transport".to_string())?,
                host_key_fingerprint: "SHA256:fake".into(),
                transport_kind: "russh",
            })
        }
    }

    type Chunks = Vec<(ExecStream, Vec<u8>)>;

    async fn drive(
        transport: &mut ExecTransport,
        cancel: &mut watch::Receiver<bool>,
        deadline: Option<Duration>,
    ) -> (ExecEnd, Chunks) {
        let mut chunks = Vec::new();
        let mut sink = |stream: ExecStream, data: &[u8]| chunks.push((stream, data.to_vec()));
        let end = drive_exec(transport, b"input", &mut sink, cancel, deadline, QUICK).await;
        (end, chunks)
    }

    // -- The engine ------------------------------------------------------

    #[tokio::test]
    async fn streams_chunks_in_order_and_ends_with_the_reported_exit() {
        let (fake, mut transport) = scripted(OnSignal::Die);
        fake.emit(TransportEvent::Accepted);
        fake.out("one\n");
        fake.emit(TransportEvent::Output(
            ExecStream::Stderr,
            b"two\n".to_vec(),
        ));
        fake.emit(TransportEvent::ExitStatus(3));
        fake.emit(TransportEvent::Closed);
        let mut cancel = never_cancelled();

        let (end, chunks) = drive(&mut transport, &mut cancel, None).await;

        assert_eq!(end, ExecEnd::Exited(3));
        assert_eq!(
            chunks,
            vec![
                (ExecStream::Stdout, b"one\n".to_vec()),
                (ExecStream::Stderr, b"two\n".to_vec()),
            ]
        );
        assert_eq!(fake.stdin.lock().as_slice(), b"input");
        assert!(fake.signals().is_empty());
    }

    #[tokio::test]
    async fn tells_a_refusal_and_a_lost_channel_from_an_exit() {
        let (fake, mut transport) = scripted(OnSignal::Die);
        fake.emit(TransportEvent::Refused);
        let (end, _) = drive(&mut transport, &mut never_cancelled(), None).await;
        assert_eq!(end, ExecEnd::Refused);

        let (fake, mut transport) = scripted(OnSignal::Die);
        fake.emit(TransportEvent::Accepted);
        fake.out("partial");
        fake.emit(TransportEvent::Closed);
        let (end, chunks) = drive(&mut transport, &mut never_cancelled(), None).await;
        assert!(matches!(end, ExecEnd::Lost(_)));
        assert_eq!(chunks.len(), 1);

        let (fake, mut transport) = scripted(OnSignal::Die);
        fake.emit(TransportEvent::Accepted);
        fake.emit(TransportEvent::ExitSignal("HUP".into()));
        fake.emit(TransportEvent::Closed);
        let (end, _) = drive(&mut transport, &mut never_cancelled(), None).await;
        assert_eq!(end, ExecEnd::Signalled("HUP".into()));
    }

    #[tokio::test]
    async fn stop_sends_term_and_confirms_from_the_reported_signal() {
        let (fake, mut transport) = scripted(OnSignal::Die);
        fake.emit(TransportEvent::Accepted);
        fake.out("running\n");
        let (sender, mut cancel) = watch::channel(false);
        let driver = drive(&mut transport, &mut cancel, None);
        let stopper = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            sender.send_replace(true);
        };
        let ((end, chunks), ()) = tokio::join!(driver, stopper);

        assert_eq!(
            end,
            ExecEnd::Stopped(StopReport {
                cause: StopCause::Requested,
                confirmed: true,
                exit_code: None,
                signal: Some("TERM".into()),
            })
        );
        assert_eq!(chunks.len(), 1);
        assert_eq!(fake.signals(), vec![RemoteSignal::Term]);
        assert!(fake.closed.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn escalates_to_kill_and_reports_an_unconfirmed_stop_when_nothing_answers() {
        let (fake, mut transport) = scripted(OnSignal::DieOnKill);
        fake.emit(TransportEvent::Accepted);
        let (sender, mut cancel) = watch::channel(true);
        let (end, _) = drive(&mut transport, &mut cancel, None).await;
        drop(sender);
        assert!(matches!(
            end,
            ExecEnd::Stopped(StopReport { confirmed: true, ref signal, .. }) if signal.as_deref() == Some("KILL")
        ));
        assert_eq!(fake.signals(), vec![RemoteSignal::Term, RemoteSignal::Kill]);

        let (fake, mut transport) = scripted(OnSignal::Ignore);
        fake.emit(TransportEvent::Accepted);
        let (_sender, mut cancel) = watch::channel(true);
        let started = Instant::now();
        let (end, _) = drive(&mut transport, &mut cancel, None).await;
        assert_eq!(
            end,
            ExecEnd::Stopped(StopReport {
                cause: StopCause::Requested,
                confirmed: false,
                exit_code: None,
                signal: None,
            })
        );
        assert_eq!(fake.signals(), vec![RemoteSignal::Term, RemoteSignal::Kill]);
        assert!(fake.closed.load(Ordering::SeqCst));
        assert!(started.elapsed() >= QUICK.term_grace + QUICK.kill_grace);
    }

    #[tokio::test]
    async fn a_transport_that_cannot_signal_is_closed_at_once() {
        let (fake, mut transport) = scripted(OnSignal::Unsupported);
        fake.emit(TransportEvent::Accepted);
        let (_sender, mut cancel) = watch::channel(true);
        let started = Instant::now();
        let (end, _) = drive(&mut transport, &mut cancel, None).await;
        assert!(matches!(
            end,
            ExecEnd::Stopped(StopReport {
                confirmed: false,
                ..
            })
        ));
        assert!(fake.closed.load(Ordering::SeqCst));
        assert!(started.elapsed() < QUICK.term_grace);
    }

    #[tokio::test]
    async fn a_deadline_stops_the_command_and_an_exit_before_stop_wins() {
        let (fake, mut transport) = scripted(OnSignal::Die);
        fake.emit(TransportEvent::Accepted);
        let (end, _) = drive(
            &mut transport,
            &mut never_cancelled(),
            Some(Duration::from_millis(30)),
        )
        .await;
        assert!(matches!(
            end,
            ExecEnd::Stopped(StopReport {
                cause: StopCause::Deadline,
                confirmed: true,
                ..
            })
        ));

        // It exited on its own; the close had not arrived when Stop came.
        let (fake, mut transport) = scripted(OnSignal::Die);
        fake.emit(TransportEvent::Accepted);
        fake.emit(TransportEvent::ExitStatus(0));
        let (sender, mut cancel) = watch::channel(false);
        let driver = drive(&mut transport, &mut cancel, None);
        let stopper = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            sender.send_replace(true);
        };
        let ((end, _), ()) = tokio::join!(driver, stopper);
        assert_eq!(end, ExecEnd::Exited(0));
        assert!(fake.signals().is_empty());
    }

    #[test]
    fn collected_output_bounds_each_stream() {
        let mut output = CollectedOutput::new(4);
        output.push(ExecStream::Stdout, b"abc");
        output.push(ExecStream::Stdout, b"def");
        output.push(ExecStream::Stderr, b"xy");
        assert_eq!(output.stdout, b"abcd");
        assert_eq!(output.stderr, b"xy");
        assert!(output.truncated);
    }

    // -- The ring --------------------------------------------------------

    #[test]
    fn the_ring_keeps_the_newest_bytes_and_marks_what_a_reader_missed() {
        let mut ring = OutputRing::new(8);
        ring.push(b"abcdef");
        ring.push(b"ghij");
        assert_eq!(ring.total(), 10);
        assert_eq!(ring.base, 2);

        let slice = ring.read(0, 64, false);
        assert_eq!(slice.dropped, 2);
        assert_eq!(slice.from_offset, 2);
        assert_eq!(slice.bytes, b"cdefghij");
        assert_eq!(slice.next_offset, 10);

        let slice = ring.read(4, 3, false);
        assert_eq!((slice.dropped, slice.bytes.as_slice()), (0, &b"efg"[..]));
        assert_eq!(slice.next_offset, 7);

        // A chunk larger than the ring keeps its own tail.
        ring.push(b"0123456789AB");
        assert_eq!(ring.base, 14);
        assert_eq!(ring.read(14, 64, false).bytes, b"456789AB");

        ring.shrink_to(3);
        assert_eq!(ring.read(0, 64, true).bytes, b"9AB");
        assert_eq!(ring.total(), 22);
    }

    #[test]
    fn the_ring_never_splits_a_character_it_can_still_complete() {
        let text = "aé€";
        let mut ring = OutputRing::new(64);
        ring.push(text.as_bytes());
        // `€` is three bytes; cut after its first, it waits for the next read.
        let slice = ring.read(0, 4, false);
        assert_eq!(slice.bytes, "aé".as_bytes());
        // An offset inside `é` looks back to its first byte.
        let slice = ring.read(2, 64, false);
        assert_eq!(slice.from_offset, 1);
        assert_eq!(slice.bytes, "é€".as_bytes());

        // A live tail that ends mid-character holds the partial bytes back.
        let mut live = OutputRing::new(64);
        live.push(&"€".as_bytes()[..2]);
        assert!(live.read(0, 64, false).bytes.is_empty());
        // An ended job hands them over, lossily.
        assert_eq!(live.read(0, 64, true).bytes.len(), 2);

        // A head dropped mid-character steps past the stray bytes.
        let mut dropped = OutputRing::new(3);
        dropped.push("aa€x".as_bytes());
        assert_eq!(dropped.base, 3);
        let slice = dropped.read(0, 64, false);
        assert_eq!(slice.bytes, b"x");
        assert_eq!(slice.dropped, 5);
        assert_eq!(slice.from_offset, 5);
    }

    // -- Jobs ------------------------------------------------------------

    fn spec(id: &str, session: &str) -> JobSpec {
        JobSpec::new(
            id,
            session,
            "make",
            "/srv/app",
            Some("Conversation command"),
        )
        .unwrap()
    }

    async fn launcher(transport: ExecTransport) -> Result<FakeLauncher, String> {
        Ok(FakeLauncher(Some(transport)))
    }

    async fn ended(jobs: &SshExecJobs, id: &str) -> SshExecJobRecord {
        let slice = jobs
            .wait(id, u64::MAX, 64, Duration::from_secs(5))
            .await
            .unwrap();
        let mut record = jobs.get(id).unwrap();
        for _ in 0..100 {
            if record.status != SshExecJobStatus::Running {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
            record = jobs.get(id).unwrap();
        }
        assert_ne!(slice.status, SshExecJobStatus::Running, "{record:?}");
        record
    }

    #[tokio::test]
    async fn a_job_streams_to_every_reader_and_settles_with_its_exit() {
        let jobs = Arc::new(SshExecJobs::with_stop_policy(QUICK));
        let (fake, transport) = scripted(OnSignal::Die);
        let record = jobs
            .start(spec("ssh-1", "chat-1"), launcher(transport))
            .unwrap();
        assert_eq!(record.status, SshExecJobStatus::Running);
        assert_eq!(record.cwd, "/srv/app");
        assert_eq!(record.label.as_deref(), Some("Conversation command"));

        fake.emit(TransportEvent::Accepted);
        fake.out("building\n");
        let first = jobs
            .wait("ssh-1", 0, 1024, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(first.data, "building\n");
        assert_eq!(first.status, SshExecJobStatus::Running);

        // A second reader, from the start: the same bytes.
        assert_eq!(jobs.read("ssh-1", 0, 1024).unwrap().data, "building\n");

        // Nothing new: the wait times out empty.
        let idle = jobs
            .wait("ssh-1", first.next_offset, 1024, Duration::from_millis(20))
            .await
            .unwrap();
        assert!(idle.data.is_empty());

        fake.out("done\n");
        fake.emit(TransportEvent::ExitStatus(0));
        fake.emit(TransportEvent::Closed);
        let record = ended(&jobs, "ssh-1").await;
        assert_eq!(record.status, SshExecJobStatus::Exited);
        assert_eq!(record.exit_code, Some(0));
        assert_eq!(record.total_output_bytes, 14);
        assert_eq!(record.host_key_fingerprint.as_deref(), Some("SHA256:fake"));
        assert_eq!(record.transport.as_deref(), Some("russh"));
        assert!(record.ended_at_ms.is_some());
        assert_eq!(
            jobs.read("ssh-1", first.next_offset, 1024).unwrap().data,
            "done\n"
        );

        assert_eq!(jobs.list(Some("chat-1")).len(), 1);
        assert!(jobs.list(Some("chat-2")).is_empty());
        assert_eq!(jobs.list(None).len(), 1);
        assert!(!jobs.cancel("ssh-1"), "an ended job cannot be stopped");
        assert!(jobs.read("missing", 0, 64).is_err());
    }

    #[tokio::test]
    async fn stop_ends_a_job_and_says_whether_the_host_confirmed_it() {
        let jobs = Arc::new(SshExecJobs::with_stop_policy(QUICK));
        let (fake, transport) = scripted(OnSignal::Die);
        jobs.start(spec("ssh-1", "chat-1"), launcher(transport))
            .unwrap();
        fake.emit(TransportEvent::Accepted);
        jobs.wait("ssh-1", 0, 64, Duration::from_millis(20))
            .await
            .unwrap();
        assert!(jobs.cancel("ssh-1"));
        let record = ended(&jobs, "ssh-1").await;
        assert_eq!(record.status, SshExecJobStatus::Killed);
        assert_eq!(record.stop_confirmed, Some(true));
        assert_eq!(record.signal.as_deref(), Some("TERM"));
        assert!(!record.stopping);

        let (fake, transport) = scripted(OnSignal::Ignore);
        jobs.start(spec("ssh-2", "chat-1"), launcher(transport))
            .unwrap();
        fake.emit(TransportEvent::Accepted);
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(jobs.cancel("ssh-2"));
        assert!(jobs.get("ssh-2").unwrap().stopping);
        let record = ended(&jobs, "ssh-2").await;
        assert_eq!(record.status, SshExecJobStatus::Killed);
        assert_eq!(record.stop_confirmed, Some(false));
        assert!(record.detail.unwrap().contains("did not confirm"));
    }

    #[tokio::test]
    async fn a_stop_while_dialling_abandons_the_dial_and_sends_nothing() {
        let jobs = Arc::new(SshExecJobs::with_stop_policy(QUICK));
        let dial = std::future::pending::<Result<FakeLauncher, String>>();
        jobs.start(spec("ssh-1", "chat-1"), dial).unwrap();
        assert!(jobs.cancel("ssh-1"));
        let record = ended(&jobs, "ssh-1").await;
        assert_eq!(record.status, SshExecJobStatus::Killed);
        assert_eq!(record.stop_confirmed, Some(true));
        assert_eq!(record.transport, None);

        let failed = async { Err::<FakeLauncher, _>("host key unknown".to_string()) };
        jobs.start(spec("ssh-2", "chat-1"), failed).unwrap();
        let record = ended(&jobs, "ssh-2").await;
        assert_eq!(record.status, SshExecJobStatus::Failed);
        assert_eq!(record.detail.as_deref(), Some("host key unknown"));
    }

    #[tokio::test]
    async fn starting_refuses_bad_ids_reused_ids_and_too_many_jobs() {
        let jobs = Arc::new(SshExecJobs::with_stop_policy(QUICK));
        assert!(JobSpec::new("ssh 1", "chat-1", "ls", "/srv", None).is_err());
        assert!(JobSpec::new("ssh-1", "chat/../1", "ls", "/srv", None).is_err());
        assert!(JobSpec::new("ssh-1", "chat-1", "  ", "/srv", None).is_err());
        assert!(JobSpec::new("ssh-1", "chat-1", "ls", "/srv\nrm", None).is_err());
        let long = JobSpec::new("ssh-1", "chat-1", "ls", "/srv", Some(&"x".repeat(500))).unwrap();
        assert_eq!(long.label.unwrap().chars().count(), MAX_LABEL_CHARS);
        assert_eq!(long.host, None);

        let mut fakes = Vec::new();
        for index in 0..MAX_SSH_JOBS_PER_SESSION {
            let (fake, transport) = scripted(OnSignal::Die);
            jobs.start(spec(&format!("ssh-{index}"), "chat-1"), launcher(transport))
                .unwrap();
            fakes.push(fake);
        }
        let (_extra, transport) = scripted(OnSignal::Die);
        let refused = jobs
            .start(spec("ssh-extra", "chat-1"), launcher(transport))
            .unwrap_err();
        assert!(refused.contains("one conversation"));
        let (_reused, transport) = scripted(OnSignal::Die);
        assert!(jobs
            .start(spec("ssh-0", "chat-2"), launcher(transport))
            .unwrap_err()
            .contains("already in use"));

        for index in 0..MAX_SSH_JOBS_GLOBAL - MAX_SSH_JOBS_PER_SESSION {
            let (fake, transport) = scripted(OnSignal::Die);
            jobs.start(
                spec(&format!("other-{index}"), &format!("chat-{}", 10 + index)),
                launcher(transport),
            )
            .unwrap();
            fakes.push(fake);
        }
        let (_extra, transport) = scripted(OnSignal::Die);
        assert!(jobs
            .start(spec("ssh-global", "chat-99"), launcher(transport))
            .unwrap_err()
            .contains("at once;"));

        // End them all, so no task outlives the test.
        for fake in &fakes {
            fake.emit(TransportEvent::ExitStatus(0));
            fake.emit(TransportEvent::Closed);
        }
        for record in jobs.list(None) {
            ended(&jobs, &record.id).await;
        }
    }

    #[tokio::test]
    async fn only_the_newest_ended_jobs_are_remembered() {
        let jobs = Arc::new(SshExecJobs::with_stop_policy(QUICK));
        for index in 0..=MAX_RETAINED_FINISHED_JOBS {
            let (fake, transport) = scripted(OnSignal::Die);
            fake.emit(TransportEvent::ExitStatus(0));
            fake.emit(TransportEvent::Closed);
            let id = format!("ssh-{index}");
            jobs.start(spec(&id, "chat-1"), launcher(transport))
                .unwrap();
            ended(&jobs, &id).await;
            // `retire` runs right after the state settles.
            for _ in 0..100 {
                if jobs.finished.lock().contains(&id) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        }
        assert!(jobs.get("ssh-0").is_none());
        assert!(jobs.get("ssh-1").is_some());
        assert_eq!(jobs.list(None).len(), MAX_RETAINED_FINISHED_JOBS);
    }

    #[tokio::test]
    async fn a_one_shot_command_is_cancellable_by_its_id_while_registered() {
        let jobs = Arc::new(SshExecJobs::new());
        let registration = jobs.register_exec("exec-1").unwrap();
        assert!(jobs.register_exec("exec-1").is_err());
        assert!(jobs.register_exec("bad id").is_err());
        let mut receiver = registration.receiver();
        assert!(jobs.cancel("exec-1"));
        tokio::time::timeout(Duration::from_secs(1), cancelled(&mut receiver))
            .await
            .expect("the registration saw the cancel");
        drop(registration);
        assert!(!jobs.cancel("exec-1"));
        assert!(jobs.register_exec("exec-1").is_ok());
    }

    // -- Against a real SSH server ---------------------------------------

    struct Client {
        known_hosts: PathBuf,
        key_path: String,
        _dir: tempfile::TempDir,
    }

    fn client() -> Client {
        let dir = tempfile::tempdir().expect("tempdir");
        let key_path = dir.path().join("id_ed25519");
        std::fs::write(&key_path, test_server::CLIENT_KEY).expect("client key");
        Client {
            known_hosts: dir.path().join("known_hosts"),
            key_path: key_path.to_string_lossy().into_owned(),
            _dir: dir,
        }
    }

    fn profile(client: &Client, port: u16) -> SshSpawnRequest {
        SshSpawnRequest {
            host: "127.0.0.1".into(),
            port,
            username: "deploy".into(),
            auth_method: SshAuthMethod::PrivateKey,
            credential_ref: None,
            private_key_path: Some(client.key_path.clone()),
            rows: 24,
            cols: 80,
            project_id: None,
            profile_id: "ssh-test".into(),
            display_name: "Test".into(),
            jump_chain: Vec::new(),
            local_forwards: Vec::new(),
            remote_forwards: Vec::new(),
            dynamic_forwards: Vec::new(),
            proxy_command: None,
            transport: SshTransportKind::Russh,
            otp_code: None,
            host_key_trust_policy: HostKeyTrustPolicy::AutoLearn,
            accept_host_key_fingerprint: None,
            enable_shell_integration: false,
        }
    }

    #[test]
    fn a_job_names_its_host_with_the_port_only_when_it_is_not_22() {
        let client = client();
        assert_eq!(profile_host(&profile(&client, 22)), "deploy@127.0.0.1");
        assert_eq!(
            profile_host(&profile(&client, 2222)),
            "deploy@127.0.0.1:2222"
        );
    }

    #[tokio::test]
    async fn an_ssh_channel_streams_and_a_signal_request_ends_the_command() {
        let server = test_server::start(test_server::HOST_KEY_A, false).await;
        let client = client();
        let pool = SshExecPool::new();
        let connection = pool
            .connect(&profile(&client, server.port), client.known_hosts.clone())
            .await
            .expect("connect");
        let mut opened = connection.launch("stream".into()).await.expect("launch");
        assert_eq!(opened.transport_kind, "russh");
        assert!(opened.host_key_fingerprint.starts_with("SHA256:"));

        let (sender, mut cancel) = watch::channel(false);
        let mut chunks: Chunks = Vec::new();
        let mut sink = |stream: ExecStream, data: &[u8]| {
            chunks.push((stream, data.to_vec()));
            // Stop once both streams have spoken.
            if chunks.len() == 2 {
                sender.send_replace(true);
            }
        };
        let end = drive_exec(
            &mut opened.transport,
            b"",
            &mut sink,
            &mut cancel,
            None,
            QUICK,
        )
        .await;
        assert_eq!(
            chunks,
            vec![
                (ExecStream::Stdout, b"tick-1\n".to_vec()),
                (ExecStream::Stderr, b"warn-1\n".to_vec()),
            ]
        );
        assert_eq!(
            end,
            ExecEnd::Stopped(StopReport {
                cause: StopCause::Requested,
                confirmed: true,
                exit_code: None,
                signal: Some("TERM".into()),
            })
        );

        // A command the server never signals: TERM, KILL, then the channel
        // is closed and the stop is unconfirmed.
        let mut deaf = connection_for(&pool, &client, server.port, "deaf").await;
        let (_sender, mut cancel) = watch::channel(true);
        let mut ignore = |_: ExecStream, _: &[u8]| {};
        let end = drive_exec(&mut deaf, b"", &mut ignore, &mut cancel, None, QUICK).await;
        assert!(matches!(
            end,
            ExecEnd::Stopped(StopReport {
                confirmed: false,
                ..
            })
        ));
    }

    async fn connection_for(
        pool: &SshExecPool,
        client: &Client,
        port: u16,
        command: &str,
    ) -> ExecTransport {
        pool.connect(&profile(client, port), client.known_hosts.clone())
            .await
            .expect("connect")
            .launch(command.into())
            .await
            .expect("launch")
            .transport
    }

    #[tokio::test]
    async fn a_job_on_a_real_server_streams_and_stops() {
        let server = test_server::start(test_server::HOST_KEY_A, false).await;
        let client = client();
        let pool = Arc::new(SshExecPool::new());
        let jobs = Arc::new(SshExecJobs::with_stop_policy(QUICK));
        let request = SshExecJobStartRequest {
            profile: profile(&client, server.port),
            session_id: "chat-1".into(),
            job_id: "ssh-job-1".into(),
            // The test server runs exactly what it is sent, so no cwd.
            command: "stream".into(),
            cwd: String::new(),
            label: None,
        };
        jobs.start_on_pool(Arc::clone(&pool), request, client.known_hosts.clone())
            .expect("start");
        let mut seen = String::new();
        let mut offset = 0;
        while !seen.contains("warn-1") {
            let slice = jobs
                .wait("ssh-job-1", offset, 1024, Duration::from_secs(5))
                .await
                .unwrap();
            assert_eq!(slice.status, SshExecJobStatus::Running, "{slice:?}");
            seen.push_str(&slice.data);
            offset = slice.next_offset;
        }
        assert_eq!(seen, "tick-1\nwarn-1\n");
        assert!(jobs.cancel("ssh-job-1"));
        let record = ended(&jobs, "ssh-job-1").await;
        assert_eq!(record.status, SshExecJobStatus::Killed);
        assert_eq!(record.stop_confirmed, Some(true));
        assert_eq!(record.signal.as_deref(), Some("TERM"));
        assert_eq!(record.transport.as_deref(), Some("russh"));
        // Named by where it ran, with the port that is not 22.
        assert_eq!(
            record.host.as_deref(),
            Some(format!("deploy@127.0.0.1:{}", server.port).as_str())
        );

        // The one-shot path rides the same engine and the same cancel.
        let registration = jobs.register_exec("exec-1").unwrap();
        let receiver = registration.receiver();
        let one_shot = SshExecCommandRequest {
            profile: profile(&client, server.port),
            command: "stream".into(),
            cwd: None,
            stdin: None,
            timeout_secs: Some(30),
            max_output_bytes: None,
            exec_id: Some("exec-1".into()),
        };
        let canceller = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert!(jobs.cancel("exec-1"));
        };
        let (result, ()) = tokio::join!(
            pool.execute_with(one_shot, client.known_hosts.clone(), Some(receiver), QUICK),
            canceller
        );
        let result = result.expect("a cancelled command still answers");
        assert_eq!(result.stdout, "tick-1\n");
        assert_eq!(result.stderr, "warn-1\n");
        assert_eq!(result.exit_code, None);
        assert_eq!(
            result.stopped,
            Some(crate::ssh_exec::SshExecStop {
                sent: true,
                confirmed: true
            })
        );

        // A cancel that lands while the host is still being dialled answers
        // that the command was never sent.
        let registration = jobs.register_exec("exec-2").unwrap();
        let receiver = registration.receiver();
        assert!(jobs.cancel("exec-2"));
        let unsent = SshExecCommandRequest {
            profile: profile(&client, server.port),
            command: "stream".into(),
            cwd: None,
            stdin: None,
            timeout_secs: Some(30),
            max_output_bytes: None,
            exec_id: Some("exec-2".into()),
        };
        let result = pool
            .execute_with(unsent, client.known_hosts.clone(), Some(receiver), QUICK)
            .await
            .expect("a command cancelled before it was sent still answers");
        assert_eq!(result.exit_code, None);
        assert_eq!(result.stdout, "");
        assert_eq!(
            result.stopped,
            Some(crate::ssh_exec::SshExecStop {
                sent: false,
                confirmed: true
            })
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_local_process_streams_both_pipes_and_cannot_be_signalled() {
        let child = tokio::process::Command::new("sh")
            .args(["-c", "printf out; printf err >&2; cat; exit 3"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("sh");
        let mut transport = ExecTransport::Process(Box::new(ProcessTransport::new(child)));
        let mut chunks: Chunks = Vec::new();
        let mut sink = |stream: ExecStream, data: &[u8]| chunks.push((stream, data.to_vec()));
        let end = drive_exec(
            &mut transport,
            b"fed",
            &mut sink,
            &mut never_cancelled(),
            None,
            QUICK,
        )
        .await;
        assert_eq!(end, ExecEnd::Exited(3));
        let stdout: Vec<u8> = chunks
            .iter()
            .filter(|(stream, _)| *stream == ExecStream::Stdout)
            .flat_map(|(_, data)| data.clone())
            .collect();
        assert_eq!(stdout, b"outfed");
        assert!(chunks
            .iter()
            .any(|(stream, data)| *stream == ExecStream::Stderr && data == b"err"));

        let child = tokio::process::Command::new("sh")
            .args(["-c", "sleep 30"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("sh");
        let mut transport = ExecTransport::Process(Box::new(ProcessTransport::new(child)));
        let (_sender, mut cancel) = watch::channel(true);
        let mut ignore = |_: ExecStream, _: &[u8]| {};
        let started = Instant::now();
        let end = drive_exec(&mut transport, b"", &mut ignore, &mut cancel, None, QUICK).await;
        assert!(matches!(
            end,
            ExecEnd::Stopped(StopReport {
                confirmed: false,
                ..
            })
        ));
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
