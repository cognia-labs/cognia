//! Out-of-process native-crash monitor (`crash-handler` + `minidumper`).
//!
//! Writing a minidump from inside a crashed process is unreliable — its memory
//! may be corrupt. So a sibling monitor process (the same binary, relaunched
//! with `--crash-monitor <socket>`) owns the `minidumper::Server`; the app
//! process installs a `crash_handler::CrashHandler` that, on a native fault,
//! pings the monitor and requests the dump cross-process.
//!
//! The app also forwards the latest redacted context + app state over the
//! child's stdin, so the monitor can render a companion `.txt`/`.json` next to the
//! `.dmp` in the same MC-style layout as panic reports.

// ADR-0067 Tier C: this was `#[cfg(desktop)]`, a cfg emitted by tauri-build's
// build script. A plain library crate never receives it, so keeping it here
// would have silently reduced the whole monitor to the no-op stubs below
// instead of failing to compile. The predicate below is what `desktop` means
// and is exactly how `crash-handler`/`minidumper` are gated in Cargo.toml.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub use desktop_impl::{install_client, maybe_run_monitor, send_meta};

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn maybe_run_monitor() -> bool {
    false
}
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn install_client() {}
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn send_meta(_bytes: &[u8]) {}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop_impl {
    use crate::crash::report::{self, CrashKind, CrashReport, MonitorMeta};
    use crate::crash::system_info;
    use cognia_core::stderr_log::print;
    use std::fs::{self, File};
    use std::io::{self, Read, Write};
    use std::path::{Path, PathBuf};
    use std::process::Stdio;
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc, Mutex, OnceLock};

    // Bound the redacted config and 50 breadcrumbs before allocating a frame.
    const MAX_META_BYTES: usize = 1024 * 1024;
    const MONITOR_ARG: &str = "--crash-monitor";

    static MONITOR_CHILD: OnceLock<Mutex<std::process::Child>> = OnceLock::new();

    /// If this process was launched as the crash monitor, run the server loop
    /// and return `true` so `main` exits without booting the app.
    pub fn maybe_run_monitor() -> bool {
        let mut args = std::env::args();
        while let Some(arg) = args.next() {
            if arg == MONITOR_ARG {
                if let Some(socket) = args.next() {
                    run_monitor(&socket);
                    return true;
                }
            }
        }
        false
    }

    fn run_monitor(socket_path: &str) {
        let dir = crate::crash::crash_reports_dir();
        // Accept a parent connection only once the pipe has a consumer.
        let last_meta = Arc::new(Mutex::new(MonitorMeta::default()));
        let reader_meta = Arc::clone(&last_meta);
        if let Err(error) = std::thread::Builder::new()
            .name("crash-context-reader".into())
            .spawn(move || read_snapshots(io::stdin().lock(), &reader_meta))
        {
            print(&format!(
                "crash-monitor: failed to start context reader: {error}"
            ));
            return;
        }
        let socket = minidumper::SocketName::path(socket_path);
        let mut server = match minidumper::Server::with_name(socket) {
            Ok(server) => server,
            Err(error) => {
                print(&format!("crash-monitor: failed to bind socket: {error}"));
                return;
            }
        };
        let shutdown = AtomicBool::new(false);
        let handler = MonitorHandler {
            dir,
            last_meta,
            stem: Mutex::new(None),
        };
        if let Err(error) = server.run(Box::new(handler), &shutdown, None) {
            print(&format!("crash-monitor: server loop error: {error}"));
        }
    }

    /// Spawn the monitor child, connect the client, and install the native
    /// crash handler. Best-effort — logs and returns on any failure so the app
    /// still boots (it just loses native-crash capture; panics are unaffected).
    pub fn install_client() {
        if crate::crash::crash_reports_dir().is_none() {
            return;
        }
        let exe = match std::env::current_exe() {
            Ok(exe) => exe,
            Err(_) => return,
        };

        let socket_path =
            std::env::temp_dir().join(format!("cognia-crash-{}.sock", std::process::id()));
        let _ = fs::remove_file(&socket_path);
        let socket_str = socket_path.to_string_lossy().to_string();
        let socket = minidumper::SocketName::path(&socket_str);

        let mut child: Option<std::process::Child> = None;
        let mut connected: Option<minidumper::Client> = None;
        for _ in 0..50 {
            if let Ok(client) = minidumper::Client::with_name(socket) {
                connected = Some(client);
                break;
            }
            if let Some(child) = child.as_mut() {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    log::warn!("crash: monitor exited before connecting");
                    return;
                }
            } else {
                child = match std::process::Command::new(&exe)
                    .arg(MONITOR_ARG)
                    .arg(&socket_str)
                    .stdin(Stdio::piped())
                    .spawn()
                {
                    Ok(child) => Some(child),
                    Err(error) => {
                        log::warn!("crash: failed to spawn monitor: {error}");
                        return;
                    }
                };
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }

        let client_for_crash = match connected {
            Some(client) => client,
            None => {
                if let Some(mut child) = child {
                    if child.kill().is_ok() {
                        let _ = child.wait();
                    }
                }
                log::warn!("crash: monitor connection timed out; native capture disabled");
                return;
            }
        };

        #[allow(unsafe_code)]
        let attach = crash_handler::CrashHandler::attach(unsafe {
            crash_handler::make_crash_event(move |cc: &crash_handler::CrashContext| {
                // Synchronize the control connection without waiting for the
                // context pipe. The monitor uses its last complete snapshot.
                let _ = client_for_crash.ping();
                crash_handler::CrashEventResult::Handled(client_for_crash.request_dump(cc).is_ok())
            })
        });
        let handler = match attach {
            Ok(handler) => handler,
            Err(error) => {
                log::warn!("crash: failed to attach native handler: {error}");
                return;
            }
        };

        // On Linux only the designated ptracer may inspect us for crashes.
        #[cfg(any(target_os = "linux", target_os = "android"))]
        if let Some(child) = child.as_ref() {
            handler.set_ptracer(Some(child.id()));
        }

        // The handler detaches on drop — keep it for the whole process.
        std::mem::forget(handler);
        if let Some(child) = child {
            let _ = MONITOR_CHILD.set(Mutex::new(child));
        }
    }

    // minidumper 0.11 reads a payload in one vectored receive. A short stream
    // read can turn the tail of a large JSON snapshot into the next allocation
    // size. Reserve that connection for the crash handler's control messages.
    fn write_snapshot(mut writer: impl Write, bytes: &[u8]) -> io::Result<()> {
        if bytes.len() > MAX_META_BYTES {
            return Ok(());
        }
        writer.write_all(&(bytes.len() as u32).to_le_bytes())?;
        writer.write_all(bytes)
    }

    fn read_snapshots(mut reader: impl Read, latest: &Mutex<MonitorMeta>) {
        let mut header = [0; 4];
        let mut buffer = Vec::new();
        while reader.read_exact(&mut header).is_ok() {
            let size = u32::from_le_bytes(header) as usize;
            if size > MAX_META_BYTES {
                // Drain with bounded memory so the writer can still send the
                // next frame. EOF also covers a parent that died mid-frame.
                if io::copy(&mut reader.by_ref().take(size as u64), &mut io::sink()).is_err() {
                    return;
                }
                continue;
            }
            buffer.resize(size, 0);
            if reader.read_exact(&mut buffer).is_err() {
                return;
            }
            // A crash can interrupt any write. Only publish a complete snapshot.
            if let Ok(meta) = serde_json::from_slice(&buffer) {
                if let Ok(mut slot) = latest.lock() {
                    *slot = meta;
                }
            }
        }
    }

    /// Only the background context forwarder writes to this pipe.
    pub fn send_meta(bytes: &[u8]) {
        let Some(mut child) = MONITOR_CHILD.get().and_then(|child| child.lock().ok()) else {
            return;
        };
        if let Some(pipe) = child.stdin.as_mut() {
            if write_snapshot(pipe, bytes).is_err() {
                // A partial frame cannot be retried on this stream.
                child.stdin.take();
            }
        }
    }

    struct MonitorHandler {
        dir: Option<PathBuf>,
        last_meta: Arc<Mutex<MonitorMeta>>,
        stem: Mutex<Option<String>>,
    }

    impl MonitorHandler {
        fn write_companion(&self, dmp_path: &Path) {
            let Some(dir) = self.dir.clone() else {
                return;
            };
            let stem = self
                .stem
                .lock()
                .ok()
                .and_then(|s| s.clone())
                .or_else(|| {
                    dmp_path
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .map(String::from)
                })
                .unwrap_or_else(|| report::timestamped_stem(CrashKind::Native));

            let meta: MonitorMeta = self
                .last_meta
                .lock()
                .ok()
                .map(|mut meta| std::mem::take(&mut *meta))
                .unwrap_or_default();

            let crash = CrashReport {
                kind: CrashKind::Native,
                captured_at: chrono::Utc::now().to_rfc3339(),
                thread: None,
                message: "Native crash captured via minidump".to_string(),
                location: None,
                backtrace: None,
                dump_path: Some(dmp_path.to_string_lossy().to_string()),
                system: system_info::gather(),
                context: meta.context,
                extra: meta.extra,
            };
            if let Err(error) = crash.write_to(&dir, &stem) {
                print(&format!(
                    "crash-monitor: failed to write companion report: {error}"
                ));
            }
        }
    }

    impl minidumper::ServerHandler for MonitorHandler {
        fn create_minidump_file(&self) -> Result<(File, PathBuf), std::io::Error> {
            let dir = self.dir.clone().ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "crash-reports directory unavailable",
                )
            })?;
            fs::create_dir_all(&dir)?;
            let stem = report::timestamped_stem(CrashKind::Native);
            let dmp_path = dir.join(format!("{stem}.dmp"));
            if let Ok(mut slot) = self.stem.lock() {
                *slot = Some(stem);
            }
            // Never replace an earlier dump: the stem is collision-safe, and
            // create-new turns a clash (a second monitor, a fast restart)
            // into a visible error instead of a silently lost crash.
            let file = report::create_new_file(&dmp_path)?;
            Ok((file, dmp_path))
        }

        fn on_minidump_created(
            &self,
            result: Result<minidumper::MinidumpBinary, minidumper::Error>,
        ) -> minidumper::LoopAction {
            match result {
                Ok(mut md_bin) => {
                    let _ = md_bin.file.flush();
                    self.write_companion(&md_bin.path);
                }
                Err(error) => {
                    print(&format!(
                        "crash-monitor: failed to write minidump: {error:#}"
                    ));
                }
            }
            // One dump per crashed client; tear the monitor down.
            minidumper::LoopAction::Exit
        }

        fn on_message(&self, _kind: u32, _buffer: Vec<u8>) {}

        fn on_client_disconnected(&self, num_clients: usize) -> minidumper::LoopAction {
            // App exited cleanly (no crash) — don't leave an orphan monitor.
            if num_clients == 0 {
                minidumper::LoopAction::Exit
            } else {
                minidumper::LoopAction::Continue
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn snapshot_bytes(value: &str) -> Vec<u8> {
            serde_json::to_vec(&MonitorMeta {
                extra: serde_json::json!(value),
                ..Default::default()
            })
            .unwrap()
        }

        #[test]
        fn metadata_survives_short_reads_and_keeps_the_last_complete_snapshot() {
            struct Fragmented<'a>(&'a [u8]);
            impl std::io::Read for Fragmented<'_> {
                fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                    let n = buf.len().min(3);
                    self.0.read(&mut buf[..n])
                }
            }

            let large = "diagnostic".repeat(32 * 1024);
            let mut stream = Vec::new();
            for value in ["first", &large] {
                write_snapshot(&mut stream, &snapshot_bytes(value)).unwrap();
            }
            write_snapshot(&mut stream, b"not json").unwrap();
            write_snapshot(&mut stream, &snapshot_bytes("truncated")).unwrap();
            stream.pop();
            let latest = Mutex::new(MonitorMeta::default());
            read_snapshots(Fragmented(&stream), &latest);
            assert_eq!(latest.into_inner().unwrap().extra, large);
        }

        #[test]
        fn oversize_metadata_cannot_replace_a_good_snapshot_or_desync_the_writer() {
            let mut stream = Vec::new();
            let oversized = vec![0; MAX_META_BYTES + 1];
            write_snapshot(&mut stream, &oversized).unwrap();
            assert!(stream.is_empty());
            stream.extend_from_slice(&(oversized.len() as u32).to_le_bytes());
            stream.extend_from_slice(&oversized);
            write_snapshot(&mut stream, &snapshot_bytes("valid")).unwrap();
            stream.extend_from_slice(&u32::MAX.to_le_bytes());
            let latest = Mutex::new(MonitorMeta::default());
            read_snapshots(&stream[..], &latest);
            assert_eq!(latest.into_inner().unwrap().extra, "valid");
        }

        #[test]
        fn send_meta_without_client_is_noop() {
            // No client connected in unit tests — must not panic.
            send_meta(b"{}");
        }

        #[test]
        fn maybe_run_monitor_false_without_flag() {
            // The test harness isn't launched with --crash-monitor.
            assert!(!maybe_run_monitor());
        }
    }
}
