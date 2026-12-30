//! Bounded probes of an external program: `node --version`, the Bun identity
//! script, a Python interpreter's `--version`.
//!
//! A probe asks a program a question it should answer at once. Each one must
//! be bounded in two places: the program may not answer (a GUI app, a shim
//! waiting on something), and a launcher may exit while a descendant still
//! holds its stdout open, which would block the read after it. So a probe
//! runs in its own process group, gets a deadline, and has its group killed
//! before its output is collected.

use std::ffi::OsStr;
use std::fmt;
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::fd::AsRawFd as PipeHandle;
#[cfg(windows)]
use std::os::windows::io::AsRawHandle as PipeHandle;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use wait_timeout::ChildExt;

/// Why a probe produced no output.
#[derive(Debug)]
pub enum ProbeError {
    /// The program could not be started.
    Spawn(std::io::Error),
    /// It did not exit before the deadline. It has been killed.
    TimedOut(Duration),
    /// Waiting for it or collecting its output failed.
    Wait(std::io::Error),
}

impl fmt::Display for ProbeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Spawn(error) => write!(formatter, "could not start: {error}"),
            Self::TimedOut(timeout) => {
                write!(
                    formatter,
                    "no answer within {} seconds",
                    timeout.as_secs_f64()
                )
            }
            Self::Wait(error) => write!(formatter, "waiting failed: {error}"),
        }
    }
}

impl std::error::Error for ProbeError {}

/// A command that opens no console window on Windows. For every program the app
/// starts in the background: probes, Git, Docker, hosts and helpers. The app
/// has no console, so Windows opens a visible one for each console program
/// started without this flag. A terminal or program the user asked to see is
/// started with `Command::new`.
///
/// `creation_flags` replaces the flags set here; a caller that needs another
/// one repeats `CREATE_NO_WINDOW`. For Tokio:
/// `tokio::process::Command::from(background_command(..))`.
pub fn background_command(program: impl AsRef<OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    command
}

/// Run `command` as a probe: stdin closed, in its own process group, killed
/// with whatever it started if it has not exited within `timeout`. The caller
/// chooses what happens to stdout and stderr (piped to read them, null to
/// ignore them). A non-zero exit is not an error here; the caller reads it
/// from the returned status.
pub fn run_probe(command: Command, timeout: Duration) -> Result<Output, ProbeError> {
    run_with_input(command, None, timeout)
}

/// Write an optional request while draining both response streams. The deadline
/// also covers a child that stops reading its input or fills an output pipe.
pub fn run_with_input(
    mut command: Command,
    input: Option<&[u8]>,
    timeout: Duration,
) -> Result<Output, ProbeError> {
    command.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    let job = windows::Job::new().map_err(ProbeError::Spawn)?;
    let mut child = command.spawn().map_err(ProbeError::Spawn)?;
    let started = Instant::now();
    #[cfg(windows)]
    if let Err(error) = job.assign(&child) {
        terminate_process_tree(&mut child);
        let _ = child.wait();
        return Err(ProbeError::Wait(error));
    }
    std::thread::scope(|scope| {
        let sent = child
            .stdin
            .take()
            .zip(input)
            .map(|(pipe, bytes)| scope.spawn(move || send(pipe, bytes, started, timeout)));
        let stdout = child
            .stdout
            .take()
            .map(|pipe| scope.spawn(move || drain(pipe, started, timeout)));
        let stderr = child
            .stderr
            .take()
            .map(|pipe| scope.spawn(move || drain(pipe, started, timeout)));
        let status = child.wait_timeout(timeout.saturating_sub(started.elapsed()));
        #[cfg(windows)]
        if !job.terminate() {
            terminate_process_tree(&mut child);
        }
        #[cfg(not(windows))]
        terminate_process_tree(&mut child);
        let status = match status {
            Ok(Some(status)) => status,
            other => {
                let _ = child.wait();
                return Err(match other {
                    Ok(_) => ProbeError::TimedOut(timeout),
                    Err(error) => ProbeError::Wait(error),
                });
            }
        };
        if let Some(sent) = sent {
            let written = join_pipe(sent, timeout);
            if status.success() {
                written?;
            }
        }
        Ok(Output {
            status,
            stdout: stdout
                .map(|pipe| join_pipe(pipe, timeout))
                .transpose()?
                .unwrap_or_default(),
            stderr: stderr
                .map(|pipe| join_pipe(pipe, timeout))
                .transpose()?
                .unwrap_or_default(),
        })
    })
}

#[cfg(any(unix, windows))]
fn send(
    mut pipe: impl Write + PipeHandle,
    mut bytes: &[u8],
    started: Instant,
    timeout: Duration,
) -> io::Result<()> {
    #[cfg(windows)]
    windows::nonblocking_input(&pipe)?;
    #[cfg(unix)]
    {
        let fd = pipe.as_raw_fd();
        // SAFETY: this worker exclusively owns the write endpoint.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags == -1 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1
        {
            return Err(io::Error::last_os_error());
        }
    }
    while !bytes.is_empty() {
        let remaining = time_left(started, timeout)?;
        let count = match pipe.write(bytes) {
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => 0,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        if count == 0 {
            std::thread::sleep(remaining.min(Duration::from_millis(1)));
        }
        bytes = &bytes[count..];
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn send(mut pipe: impl Write, bytes: &[u8], _: Instant, _: Duration) -> io::Result<()> {
    pipe.write_all(bytes)
}

#[cfg(unix)]
fn drain(
    mut pipe: impl Read + std::os::fd::AsRawFd,
    started: Instant,
    timeout: Duration,
) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut buffer = [0; 16384];
    let mut event = libc::pollfd {
        fd: pipe.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        let remaining = time_left(started, timeout)?;
        let ms = remaining.as_millis().clamp(1, i32::MAX as u128) as i32;
        // SAFETY: the single descriptor belongs to this worker until EOF.
        match unsafe { libc::poll(&mut event, 1, ms) } {
            -1 => {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error);
            }
            0 => continue,
            _ => {}
        }
        let count = pipe.read(&mut buffer)?;
        if count == 0 {
            return Ok(bytes);
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
}

#[cfg(not(any(unix, windows)))]
fn drain(mut pipe: impl Read, _: Instant, _: Duration) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    pipe.read_to_end(&mut bytes)?;
    Ok(bytes)
}

#[cfg(any(unix, windows))]
fn time_left(started: Instant, timeout: Duration) -> io::Result<Duration> {
    let remaining = timeout.saturating_sub(started.elapsed());
    if remaining.is_zero() {
        Err(io::ErrorKind::TimedOut.into())
    } else {
        Ok(remaining)
    }
}

fn join_pipe<T>(
    transfer: std::thread::ScopedJoinHandle<'_, io::Result<T>>,
    timeout: Duration,
) -> Result<T, ProbeError> {
    transfer
        .join()
        .map_err(|_| ProbeError::Wait(io::Error::other("process pipe worker failed")))?
        .map_err(|error| {
            if error.kind() == io::ErrorKind::TimedOut {
                ProbeError::TimedOut(timeout)
            } else {
                ProbeError::Wait(error)
            }
        })
}

#[cfg(windows)]
use windows::drain;

#[cfg(windows)]
mod windows {
    use super::*;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::ptr::{null, null_mut};

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attributes: *const std::ffi::c_void, name: *const u16) -> RawHandle;
        fn AssignProcessToJobObject(job: RawHandle, process: RawHandle) -> i32;
        fn TerminateJobObject(job: RawHandle, exit_code: u32) -> i32;
        fn SetNamedPipeHandleState(
            pipe: RawHandle,
            mode: *const u32,
            max_count: *const u32,
            timeout: *const u32,
        ) -> i32;
        fn PeekNamedPipe(
            pipe: RawHandle,
            buffer: *mut std::ffi::c_void,
            size: u32,
            read: *mut u32,
            available: *mut u32,
            remaining: *mut u32,
        ) -> i32;
    }

    // A job keeps the descendants addressable after their parent exits.
    pub(super) struct Job(OwnedHandle);

    impl Job {
        pub(super) fn new() -> io::Result<Self> {
            // SAFETY: null arguments request an unnamed job with default attributes.
            let raw = unsafe { CreateJobObjectW(null(), null()) };
            if raw.is_null() {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: the fresh job handle has exactly one owner.
            Ok(Self(unsafe { OwnedHandle::from_raw_handle(raw) }))
        }

        pub(super) fn assign(&self, child: &std::process::Child) -> io::Result<()> {
            // SAFETY: both handles stay borrowed until the call returns.
            if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) }
                == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        pub(super) fn terminate(&self) -> bool {
            // SAFETY: the private job contains this probe and its descendants.
            unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) != 0 }
        }
    }

    pub(super) fn nonblocking_input(pipe: &impl AsRawHandle) -> io::Result<()> {
        const PIPE_NOWAIT: u32 = 1;
        // SAFETY: pass the live writer and change only the wait mode.
        if unsafe { SetNamedPipeHandleState(pipe.as_raw_handle(), &PIPE_NOWAIT, null(), null()) }
            == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub(super) fn drain(
        mut pipe: impl Read + AsRawHandle,
        started: Instant,
        timeout: Duration,
    ) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        let mut buffer = [0; 16384];
        loop {
            let remaining = time_left(started, timeout)?;
            let mut available = 0;
            // SAFETY: the pipe is exclusively owned here. Only the count is requested.
            let ready = unsafe {
                PeekNamedPipe(
                    pipe.as_raw_handle(),
                    null_mut(),
                    0,
                    null_mut(),
                    &mut available,
                    null_mut(),
                )
            };
            if ready == 0 {
                let error = io::Error::last_os_error();
                return if error.kind() == io::ErrorKind::BrokenPipe {
                    Ok(bytes)
                } else {
                    Err(error)
                };
            }
            if available == 0 {
                std::thread::sleep(remaining.min(Duration::from_millis(5)));
                continue;
            }
            let limit = buffer.len().min(available as usize);
            let count = pipe.read(&mut buffer[..limit])?;
            if count == 0 {
                return Ok(bytes);
            }
            bytes.extend_from_slice(&buffer[..count]);
        }
    }
}

fn terminate_process_tree(child: &mut std::process::Child) {
    #[cfg(unix)]
    unsafe {
        // The probe starts in its own process group, so a shim cannot leave a
        // descendant behind after the deadline expires.
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    #[cfg(windows)]
    terminate_windows_process_tree(child.id());
    let _ = child.kill();
}

/// Bounded tree termination for process owners, including asynchronous jobs.
#[cfg(windows)]
pub fn terminate_windows_process_tree(pid: u32) {
    if let Ok(mut taskkill) = background_command("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        if !matches!(taskkill.wait_timeout(Duration::from_secs(1)), Ok(Some(_))) {
            let _ = taskkill.kill();
            let _ = taskkill.wait();
        }
    }
}

#[cfg(all(test, any(windows, unix)))]
#[test]
fn an_inherited_output_handle_cannot_outlive_the_request_deadline() {
    let (reader, writer) = std::io::pipe().unwrap();
    let (release, done) = std::sync::mpsc::channel();
    let owner = std::thread::spawn(move || {
        let _ = done.recv_timeout(Duration::from_secs(1));
        drop(writer);
    });
    let result = drain(reader, Instant::now(), Duration::from_millis(50));
    let _ = release.send(());
    owner.join().unwrap();
    assert!(matches!(result,Err(error) if error.kind()==io::ErrorKind::TimedOut));
}

#[cfg(all(test, any(windows, unix)))]
#[test]
fn an_inherited_input_handle_cannot_outlive_the_request_deadline() {
    let (reader, writer) = std::io::pipe().unwrap();
    let (release, done) = std::sync::mpsc::channel();
    let owner = std::thread::spawn(move || {
        let _ = done.recv_timeout(Duration::from_secs(1));
        drop(reader);
    });
    let result = send(
        writer,
        &vec![42; 1 << 20],
        Instant::now(),
        Duration::from_millis(50),
    );
    let _ = release.send(());
    owner.join().unwrap();
    assert!(matches!(result,Err(error) if error.kind()==io::ErrorKind::TimedOut));
}

#[cfg(all(test, windows))]
#[test]
fn job_reaps_the_remaining_pipe_holder_after_the_leader_exits() {
    const ROLE: &str = "COGNIA_PROBE_FIXTURE_ROLE";
    let fixture = |role: &str| {
        let mut command = background_command(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "process_probe::job_reaps_the_remaining_pipe_holder_after_the_leader_exits",
                "--nocapture",
            ])
            .env(ROLE, role);
        command
    };
    match std::env::var(ROLE).as_deref() {
        Ok("descendant") => std::thread::sleep(Duration::from_secs(8)),
        Ok("leader") => {
            let mut request = String::new();
            std::io::stdin().read_to_string(&mut request).unwrap();
            assert_eq!(request, "start");
            drop(fixture("descendant").spawn().unwrap());
        }
        _ => {
            let mut command = fixture("leader");
            command.stdout(Stdio::piped()).stderr(Stdio::piped());
            let output = run_with_input(command, Some(b"start"), Duration::from_secs(4)).unwrap();
            assert!(output.status.success());
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::time::Instant;

    fn script(dir: &tempfile::TempDir, body: &str) -> PathBuf {
        let path = dir.path().join("probe");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    fn piped(path: &PathBuf) -> Command {
        let mut command = background_command(path);
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        command
    }

    #[test]
    fn collects_both_streams_and_the_status() {
        let dir = tempfile::tempdir().unwrap();
        let path = script(&dir, "echo out; echo err >&2; exit 3");
        let output = run_probe(piped(&path), Duration::from_secs(5)).unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stdout), "out\n");
        assert_eq!(String::from_utf8_lossy(&output.stderr), "err\n");
        assert_eq!(output.status.code(), Some(3));
    }

    #[test]
    fn drains_large_status_lists_without_waiting_for_exit() {
        let dir = tempfile::tempdir().unwrap();
        let path = script(
            &dir,
            "head -c 1048576 /dev/zero; head -c 524288 /dev/zero >&2",
        );
        let output = run_probe(piped(&path), Duration::from_secs(2)).unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout.len(), 1 << 20);
        assert_eq!(output.stderr.len(), 1 << 19);
    }

    #[test]
    fn a_large_request_and_response_can_cross_in_flight() {
        let dir = tempfile::tempdir().unwrap();
        let path = script(&dir, "head -c 1048576 /dev/zero >&2; cat");
        let request = vec![42; 1 << 20];
        let output = run_with_input(piped(&path), Some(&request), Duration::from_secs(5)).unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, request);
        assert_eq!(output.stderr.len(), 1 << 20);
    }

    #[test]
    fn timeout_closes_full_stdin_and_stops_descendants_holding_all_pipes() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("unexpected");
        let path = script(
            &dir,
            &format!("(sleep 0.3; touch '{}') <&0 & wait", marker.display()),
        );
        let started = Instant::now();
        let request = vec![42; 1 << 20];
        assert!(matches!(
            run_with_input(piped(&path), Some(&request), Duration::from_millis(75)),
            Err(ProbeError::TimedOut(_))
        ));
        assert!(started.elapsed() < Duration::from_secs(2));
        std::thread::sleep(Duration::from_millis(350));
        assert!(!marker.exists());
    }

    #[test]
    fn a_missing_program_does_not_start() {
        let command = piped(&PathBuf::from("/definitely/not/a/probe"));
        assert!(matches!(
            run_probe(command, Duration::from_secs(1)),
            Err(ProbeError::Spawn(_))
        ));
    }

    #[test]
    fn a_hanging_program_is_killed_at_the_deadline() {
        let dir = tempfile::tempdir().unwrap();
        let path = script(&dir, "sleep 30");
        let started = Instant::now();
        assert!(matches!(
            run_probe(piped(&path), Duration::from_millis(50)),
            Err(ProbeError::TimedOut(_))
        ));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_descendant_holding_stdout_does_not_block_the_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = script(&dir, "sleep 30 &\necho done");
        let started = Instant::now();
        let output = run_probe(piped(&path), Duration::from_secs(5)).unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stdout), "done\n");
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
