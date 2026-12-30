//! Cross-platform process-tree helpers for spawned commands and external agents.
//!
//! On Unix a spawned child is placed in its own process group at spawn
//! (`process_group(0)` → pgid == child pid) and the whole group is signalled on
//! termination (`killpg`). On Windows:
//! - `windows_job::WindowsJobChild` (Windows-only) launches commands suspended inside a
//!   `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object before resuming the leader,
//!   so grandchildren cannot escape tree termination or hold inherited pipe
//!   handles open past timeout/exit/cancellation.
//! - [`kill_process_group`] issues a bounded `taskkill /PID <pid> /T /F`
//!   fallback for callers that hold only a raw PID without a Job Object handle.

use std::collections::BTreeMap;
use std::time::Duration;
use tokio::process::Command;

/// Configure `cmd` so the spawned child leads its own process group. No-op on
/// non-Unix platforms (use `windows_job::WindowsJobChild` on Windows when strict
/// tree-level lifecycle control is required on Windows).
pub fn apply_process_group(cmd: &mut Command) {
    #[cfg(unix)]
    {
        // 0 → a new group whose id equals the child's pid; mirrors std's
        // `CommandExt::process_group` and is honored by tokio's `Command`.
        cmd.process_group(0);
    }
    #[cfg(not(unix))]
    {
        let _ = cmd;
    }
}

/// Ensure the spawned child closes every inherited file descriptor >= 3 across
/// `exec` (ADR-0272 F05). Uses `FD_CLOEXEC` rather than closing descriptors
/// directly inside `pre_exec` so Rust's own internal exec-error pipe survives
/// until `execve` completes while every parent socket/DB/file handle is closed.
pub fn apply_close_inherited_fds(cmd: &mut Command) {
    #[cfg(unix)]
    {
        // SAFETY: only async-signal-safe POSIX calls (`sysconf`, `fcntl`) are
        // invoked between `fork` and `exec`.
        unsafe {
            cmd.pre_exec(|| {
                let raw_max = libc::sysconf(libc::_SC_OPEN_MAX);
                let limit = if raw_max <= 3 {
                    1024
                } else {
                    raw_max.min(65_536) as libc::c_int
                };
                for fd in 3..limit {
                    let flags = libc::fcntl(fd, libc::F_GETFD);
                    if flags != -1 && (flags & libc::FD_CLOEXEC) == 0 {
                        let _ = libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
                    }
                }
                Ok(())
            });
        }
    }
    #[cfg(not(unix))]
    {
        let _ = cmd;
    }
}

/// Attach a one-shot filter to a private worker. Join its cgroup before
/// executing bwrap, so even the first child cannot race host-side placement.
#[cfg(target_os = "linux")]
pub fn prepare_private_worker(
    cmd: &mut Command,
    membership: std::fs::File,
) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    {
        let mut fs = std::mem::MaybeUninit::<libc::statfs>::uninit();
        // SAFETY: fstatfs initializes the structure on success.
        if unsafe { libc::fstatfs(membership.as_raw_fd(), fs.as_mut_ptr()) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        if unsafe { fs.assume_init() }.f_type as u64 != libc::CGROUP2_SUPER_MAGIC as u64 {
            return Err(std::io::Error::other("worker cgroup v2 required"));
        }
    }
    let filter = crate::seccomp::park_desktop_filter()?;
    cmd.args(["--seccomp", &filter.as_raw_fd().to_string()]);
    // SAFETY: post-fork code uses only syscalls, with live owned descriptors.
    // CLOEXEC preserves Rust's exec-error pipe. Only the anonymous BPF program
    // is explicitly inherited by bwrap, which consumes it before exec.
    unsafe {
        cmd.pre_exec(move || {
            if libc::write(membership.as_raw_fd(), b"0".as_ptr().cast(), 1) != 1 {
                return Err(std::io::Error::last_os_error());
            }
            let no_core = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
            let files = libc::rlimit { rlim_cur: 1024, rlim_max: 1024 };
            if libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, libc::CLOSE_RANGE_CLOEXEC) != 0
                || libc::fcntl(filter.as_raw_fd(), libc::F_SETFD, 0) < 0
                || libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
                || libc::setrlimit(libc::RLIMIT_CORE, &no_core) != 0
                || libc::setrlimit(libc::RLIMIT_NOFILE, &files) != 0
            {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(())
}

/// Terminate the process tree led by `pid`.
///
/// - On Unix: sends `SIGKILL` to the process group led by `pid`. Best-effort:
///   an already-reaped group (`ESRCH`) is ignored.
/// - On Windows: runs a bounded `taskkill /PID <pid> /T /F` without opening a
///   console window. Callers that need death confirmation even after the leader
///   exits should spawn inside `windows_job::WindowsJobChild` instead.
pub fn kill_process_group(pid: Option<u32>) {
    #[cfg(unix)]
    {
        if let Some(pid) = pid {
            // SAFETY: `killpg` is async-signal-safe and takes no Rust state.
            unsafe {
                libc::killpg(pid as libc::pid_t, libc::SIGKILL);
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(pid) = pid {
            use std::os::windows::process::CommandExt;
            use std::process::Stdio;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            if let Ok(mut taskkill) = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                let deadline = std::time::Instant::now() + Duration::from_secs(1);
                loop {
                    match taskkill.try_wait() {
                        Ok(Some(_)) => break,
                        Ok(None) if std::time::Instant::now() < deadline => {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        _ => {
                            let _ = taskkill.kill();
                            let _ = taskkill.wait();
                            break;
                        }
                    }
                }
            }
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
    }
}

#[cfg(unix)]
fn process_group_gone(pid: u32, within_budget: bool) -> std::io::Result<bool> {
    // SAFETY: signal zero probes only the group we created for this run.
    if unsafe { libc::killpg(pid as libc::pid_t, 0) } == 0 {
        return Ok(false);
    }
    let error = std::io::Error::last_os_error();
    match error.raw_os_error() {
        Some(libc::ESRCH) => Ok(true),
        // Darwin can report EPERM while the last orphan is being reaped.
        Some(libc::EPERM) if cfg!(target_os = "macos") && within_budget => Ok(false),
        _ => Err(error),
    }
}

/// Stop an owned Unix process group from a blocking context and wait until
/// `killpg(pid, 0)` reports `ESRCH` or `budget` elapses. Returns `true` when
/// disappearance of the group was positively confirmed.
#[cfg(unix)]
pub fn kill_process_group_and_wait_blocking(pid: Option<u32>, budget: Duration) -> bool {
    let Some(pid) = pid else {
        return true;
    };
    kill_process_group(Some(pid));
    let deadline = std::time::Instant::now() + budget;
    loop {
        let within_budget = std::time::Instant::now() < deadline;
        match process_group_gone(pid, within_budget) {
            Ok(true) => return true,
            Ok(false) if within_budget => {}
            _ => return false,
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Stop an owned Unix group and positively observe its disappearance before
/// its writable workspace can be reset or released. Signalling alone is not
/// evidence that a background writer has finished.
#[cfg(unix)]
pub async fn kill_process_group_and_wait(pid: Option<u32>, budget: Duration) -> Result<(), String> {
    let Some(pid) = pid else {
        return Ok(());
    };
    kill_process_group(Some(pid));
    let deadline = tokio::time::Instant::now() + budget;
    loop {
        let within_budget = tokio::time::Instant::now() < deadline;
        if process_group_gone(pid, within_budget)
            .map_err(|error| format!("process group stop could not be observed: {error}"))?
        {
            return Ok(());
        }
        if !within_budget {
            return Err(format!("process group {pid} stop is unproven"));
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// What a program name without one of these stands for, in this order: the
/// extensions tool discovery accepts (`cognia_terminal::path_scan::find_programs`).
#[cfg(any(windows, test))]
const WINDOWS_PROGRAM_EXTENSIONS: [&str; 3] = ["exe", "cmd", "bat"];

#[cfg(any(windows, test))]
fn has_windows_extension(path: &std::path::Path, extensions: &[&str]) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extensions.iter().any(|e| extension.eq_ignore_ascii_case(e)))
}

/// A script `cmd.exe` interprets. `CreateProcessW` can not start one.
#[cfg(any(windows, test))]
fn is_windows_batch_script(path: &std::path::Path) -> bool {
    has_windows_extension(path, &["cmd", "bat"])
}

/// The file `path` names, trying the program extensions when it has none.
#[cfg(any(windows, test))]
fn windows_program_file(path: &std::path::Path) -> Option<std::path::PathBuf> {
    if !has_windows_extension(path, &WINDOWS_PROGRAM_EXTENSIONS) {
        for extension in WINDOWS_PROGRAM_EXTENSIONS {
            // Appended, not replaced: `python3.12` is `python3.12.exe`.
            let mut file = path.as_os_str().to_owned();
            file.push(".");
            file.push(extension);
            let file = std::path::PathBuf::from(file);
            if file.is_file() {
                return Some(file);
            }
        }
    }
    path.is_file().then(|| path.to_owned())
}

#[cfg(any(windows, test))]
fn windows_program_path(
    program: &str,
    environment: &BTreeMap<String, String>,
) -> Result<std::path::PathBuf, String> {
    use std::path::{Path, PathBuf};

    let path = Path::new(program);
    if path.components().count() > 1 {
        return Ok(windows_program_file(path).unwrap_or_else(|| path.to_owned()));
    }

    let mut roots = Vec::new();
    if let Some((_, value)) = environment
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
    {
        roots.extend(std::env::split_paths(value));
    }
    if let Ok(host) = std::env::current_exe() {
        roots.extend(host.parent().map(Path::to_owned));
    }
    if let Some(root) = std::env::var_os("SystemRoot").map(PathBuf::from) {
        roots.extend([root.join("System32"), root]);
    }
    if let Some(value) = std::env::var_os("PATH") {
        roots.extend(std::env::split_paths(&value));
    }

    roots
        .into_iter()
        .filter(|root| !root.as_os_str().is_empty())
        .find_map(|root| windows_program_file(&root.join(path)))
        .ok_or_else(|| format!("program '{program}' not found"))
}

/// The `cmd.exe` command line that runs a batch script with exactly `args`.
///
/// `cmd.exe` reads its line before the script does, so the quoting a program
/// parses is not enough: `%NAME%` expands inside quotes, `\"` does not escape a
/// quote, and a line break ends the command. The rules are the standard
/// library's for the same job (`make_bat_command_line`), with every argument
/// quoted: `"` doubled, `%` led by an empty expansion, line breaks refused.
#[cfg(any(windows, test))]
fn windows_batch_command_line<'a>(
    script: &str,
    args: impl IntoIterator<Item = &'a str>,
) -> Result<String, String> {
    if script.is_empty() || script.contains(['\0', '"', '%', '\r', '\n']) {
        return Err("invalid Windows script name".into());
    }
    // `/E:ON` keeps the empty expansion below working, `/V:OFF` keeps `!`
    // literal and `/D` skips AutoRun hooks. `/C` drops the outer quotes.
    let mut line = format!(
        "cmd.exe /E:ON /V:OFF /D /C \"\"{}\"",
        script.replace('/', "\\")
    );
    for arg in args {
        line.push_str(" \"");
        let mut slashes = 0;
        for ch in arg.chars() {
            match ch {
                '\0' | '\r' | '\n' => {
                    return Err("a script argument can not contain a line break or NUL".into())
                }
                '\\' => slashes += 1,
                '"' => {
                    line.extend(std::iter::repeat_n('\\', slashes));
                    line.push('"');
                    slashes = 0;
                }
                '%' => {
                    line.push_str("%%cd:~,");
                    slashes = 0;
                }
                _ => slashes = 0,
            }
            line.push(ch);
        }
        line.extend(std::iter::repeat_n('\\', slashes));
        line.push('"');
    }
    line.push('"');
    Ok(line)
}

#[cfg(any(windows, test))]
fn windows_program_command_line<'a>(
    program: &str,
    args: impl IntoIterator<Item = &'a str>,
) -> Result<String, String> {
    if program.is_empty() || program.contains(['\0', '"']) {
        return Err("invalid Windows executable name".into());
    }
    let mut line = format!("\"{program}\"");
    for arg in args {
        line.push_str(" \"");
        let mut slashes = 0;
        for ch in arg.chars() {
            match ch {
                '\0' => return Err("NUL in command argument".into()),
                '\\' => {
                    slashes += 1;
                    continue;
                }
                '"' => slashes = slashes * 2 + 1,
                _ => {}
            }
            line.extend(std::iter::repeat_n('\\', slashes));
            slashes = 0;
            line.push(ch);
        }
        line.extend(std::iter::repeat_n('\\', slashes * 2));
        line.push('"');
    }
    Ok(line)
}

/// Build the `cmd.exe` command line for a Windows shell script.
///
/// `/S /C "..."` unconditionally strips only the outer quote pair and passes
/// the inner command string verbatim to `cmd.exe`, preserving embedded quotes,
/// pipelines, and compound operators. `/D` disables AutoRun registry hooks for
/// isolated executions.
pub fn windows_shell_command_line(cmd: &str, inherit_environment: bool) -> String {
    if inherit_environment {
        format!("cmd.exe /S /C \"{cmd}\"")
    } else {
        format!("cmd.exe /D /S /C \"{cmd}\"")
    }
}

/// Merge ambient and explicit environment variables using Windows'
/// case-insensitive variable name semantics, sorted case-insensitively as
/// required by `CreateProcessW(..., CREATE_UNICODE_ENVIRONMENT)`.
pub fn build_windows_env_pairs(
    inherited: impl IntoIterator<Item = (String, String)>,
    overlays: &BTreeMap<String, String>,
    inherit_environment: bool,
) -> Vec<(String, String)> {
    let mut merged: BTreeMap<String, (String, String)> = BTreeMap::new();
    if inherit_environment {
        for (key, value) in inherited {
            merged.insert(key.to_ascii_uppercase(), (key, value));
        }
    }
    for (key, value) in overlays {
        merged.insert(key.to_ascii_uppercase(), (key.clone(), value.clone()));
    }
    merged.into_values().collect()
}

#[cfg(windows)]
pub mod windows_job {
    use super::{build_windows_env_pairs, windows_shell_command_line};
    use std::collections::BTreeMap;
    use std::fs::File;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use std::path::Path;
    use std::time::{Duration, Instant};

    use windows::core::{BOOL, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, SetHandleInformation, HANDLE, HANDLE_FLAGS, HANDLE_FLAG_INHERIT,
        WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::Security::SECURITY_ATTRIBUTES;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
        JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Pipes::CreatePipe;
    use windows::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
        InitializeProcThreadAttributeList, ResumeThread, TerminateProcess,
        UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST,
        PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, STARTF_USESTDHANDLES,
        STARTUPINFOEXW, STARTUPINFOW,
    };

    struct OwnedHandle(HANDLE);

    impl OwnedHandle {
        fn into_file(self) -> File {
            let owned = std::mem::ManuallyDrop::new(self);
            unsafe { File::from_raw_handle(owned.0 .0) }
        }
    }

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    // SAFETY: Win32 HANDLEs owned exclusively by a single struct can move across threads.
    unsafe impl Send for OwnedHandle {}

    fn wide(value: &str) -> Vec<u16> {
        std::ffi::OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn build_env_block(pairs: &[(String, String)]) -> Vec<u16> {
        let mut block = Vec::new();
        for (key, value) in pairs {
            block.extend(wide(&format!("{key}={value}")));
        }
        if block.is_empty() {
            block.push(0);
        }
        block.push(0);
        block
    }

    fn anonymous_pipe(child_reads: bool) -> Result<(OwnedHandle, OwnedHandle), String> {
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: std::ptr::null_mut(),
            bInheritHandle: BOOL(1),
        };
        let mut read = HANDLE::default();
        let mut write = HANDLE::default();
        unsafe { CreatePipe(&mut read, &mut write, Some(&sa), 0) }
            .map_err(|error| format!("CreatePipe failed: {error}"))?;
        let read = OwnedHandle(read);
        let write = OwnedHandle(write);
        let parent = if child_reads { write.0 } else { read.0 };
        unsafe { SetHandleInformation(parent, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0)) }
            .map_err(|error| format!("SetHandleInformation failed: {error}"))?;
        Ok((read, write))
    }

    struct HandleList {
        _storage: Vec<usize>,
        pointer: LPPROC_THREAD_ATTRIBUTE_LIST,
    }

    impl Drop for HandleList {
        fn drop(&mut self) {
            unsafe {
                DeleteProcThreadAttributeList(self.pointer);
            }
        }
    }

    impl HandleList {
        fn new(handles: &[HANDLE]) -> Result<Self, String> {
            let mut bytes = 0usize;
            unsafe {
                let _ = InitializeProcThreadAttributeList(None, 1, None, &mut bytes);
            }
            if bytes == 0 {
                return Err("attribute list size unavailable".into());
            }
            let mut storage = vec![0usize; bytes.div_ceil(std::mem::size_of::<usize>())];
            let pointer = LPPROC_THREAD_ATTRIBUTE_LIST(storage.as_mut_ptr().cast());
            unsafe { InitializeProcThreadAttributeList(Some(pointer), 1, None, &mut bytes) }
                .map_err(|error| format!("initialize handle list failed: {error}"))?;
            let list = Self {
                _storage: storage,
                pointer,
            };
            unsafe {
                UpdateProcThreadAttribute(
                    pointer,
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    Some(handles.as_ptr().cast()),
                    std::mem::size_of_val(handles),
                    None,
                    None,
                )
            }
            .map_err(|error| format!("set handle list failed: {error}"))?;
            Ok(list)
        }
    }

    /// The system's `cmd.exe`; `None` leaves finding it to `CreateProcessW`.
    fn command_processor() -> Option<std::path::PathBuf> {
        std::env::var_os("ComSpec")
            .map(std::path::PathBuf::from)
            .filter(|path| path.is_file())
    }

    /// A Windows process owned by a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
    /// Job Object, assigned while suspended before any grandchild can spawn.
    pub struct WindowsJobChild {
        job: Option<OwnedHandle>,
        process: OwnedHandle,
        pub stdin: Option<File>,
        pub stdout: Option<File>,
        pub stderr: Option<File>,
    }

    impl WindowsJobChild {
        pub fn spawn_shell(
            cmd: &str,
            cwd: &Path,
            environment: &BTreeMap<String, String>,
            inherit_environment: bool,
        ) -> Result<Self, String> {
            Self::spawn(
                command_processor().as_deref(),
                &windows_shell_command_line(cmd, inherit_environment),
                Some(cwd),
                environment,
                inherit_environment,
                false,
            )
        }

        pub fn spawn_program(
            program: &str,
            args: &[String],
            cwd: Option<&Path>,
            environment: &BTreeMap<String, String>,
            pipe_stdin: bool,
        ) -> Result<Self, String> {
            let path = super::windows_program_path(program, environment)?;
            let args = args.iter().map(String::as_str);
            if super::is_windows_batch_script(&path) {
                let line = super::windows_batch_command_line(&path.to_string_lossy(), args)?;
                let cmd = command_processor();
                return Self::spawn(cmd.as_deref(), &line, cwd, environment, true, pipe_stdin);
            }
            let line = super::windows_program_command_line(program, args)?;
            Self::spawn(Some(&path), &line, cwd, environment, true, pipe_stdin)
        }

        fn spawn(
            app: Option<&Path>,
            command_line: &str,
            cwd: Option<&Path>,
            environment: &BTreeMap<String, String>,
            inherit_environment: bool,
            pipe_stdin: bool,
        ) -> Result<Self, String> {
            if cwd.is_some_and(|dir| dir.as_os_str().encode_wide().any(|ch| ch == 0))
                || environment
                    .iter()
                    .any(|(key, value)| key.contains(['\0', '=']) || value.contains('\0'))
            {
                return Err("invalid Windows working directory or environment".into());
            }
            let job = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
                .map_err(|error| format!("CreateJobObjectW failed: {error}"))?;
            let job = OwnedHandle(job);

            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            unsafe {
                SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            }
            .map_err(|error| format!("SetInformationJobObject failed: {error}"))?;

            let (out_read, out_write) = anonymous_pipe(false)?;
            let (err_read, err_write) = anonymous_pipe(false)?;
            let (stdin_read, stdin_write) = anonymous_pipe(true)?;
            let stdin = pipe_stdin.then(|| stdin_write.into_file());

            let inherited_handles = [stdin_read.0, out_write.0, err_write.0];
            let handle_list = HandleList::new(&inherited_handles)?;

            let app_wide = app.map(|path| wide(&path.to_string_lossy()));
            let mut cmdline = wide(command_line);
            let cwd_wide = cwd.map(|path| wide(&path.to_string_lossy()));
            let pairs = build_windows_env_pairs(
                std::env::vars_os()
                    .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))),
                environment,
                inherit_environment,
            );
            let env_block = build_env_block(&pairs);

            let si = STARTUPINFOEXW {
                StartupInfo: STARTUPINFOW {
                    cb: std::mem::size_of::<STARTUPINFOEXW>() as u32,
                    dwFlags: STARTF_USESTDHANDLES,
                    hStdOutput: out_write.0,
                    hStdError: err_write.0,
                    hStdInput: stdin_read.0,
                    ..Default::default()
                },
                lpAttributeList: handle_list.pointer,
            };
            let mut pi = PROCESS_INFORMATION::default();

            unsafe {
                CreateProcessW(
                    app_wide
                        .as_ref()
                        .map_or(PCWSTR::null(), |buf| PCWSTR(buf.as_ptr())),
                    Some(PWSTR(cmdline.as_mut_ptr())),
                    None,
                    None,
                    true,
                    CREATE_SUSPENDED
                        | CREATE_NO_WINDOW
                        | CREATE_UNICODE_ENVIRONMENT
                        | EXTENDED_STARTUPINFO_PRESENT,
                    Some(env_block.as_ptr().cast()),
                    cwd_wide
                        .as_ref()
                        .map_or(PCWSTR::null(), |buf| PCWSTR(buf.as_ptr())),
                    &si.StartupInfo,
                    &mut pi,
                )
            }
            .map_err(|error| format!("spawn process: {error}"))?;

            let process = OwnedHandle(pi.hProcess);
            let thread = OwnedHandle(pi.hThread);

            if let Err(error) = unsafe { AssignProcessToJobObject(job.0, process.0) } {
                unsafe {
                    let _ = TerminateProcess(process.0, 1);
                }
                return Err(format!("AssignProcessToJobObject failed: {error}"));
            }
            if unsafe { ResumeThread(thread.0) } == u32::MAX {
                let error = windows::core::Error::from_thread();
                unsafe {
                    let _ = TerminateProcess(process.0, 1);
                }
                return Err(format!("ResumeThread failed: {error}"));
            }
            drop(thread);
            drop(out_write);
            drop(err_write);
            drop(stdin_read);

            Ok(Self {
                job: Some(job),
                process,
                stdin,
                stdout: Some(out_read.into_file()),
                stderr: Some(err_read.into_file()),
            })
        }

        /// Wait up to `slice` for the leader process to exit. Returns
        /// `Ok(Some(code))` when exited, `Ok(None)` when still running.
        pub fn wait_slice(&self, slice: Duration) -> Result<Option<i32>, String> {
            let millis = slice.as_millis().min(u32::MAX as u128 - 1) as u32;
            let wait = unsafe { WaitForSingleObject(self.process.0, millis) };
            if wait == WAIT_OBJECT_0 {
                let mut code: u32 = 0;
                unsafe { GetExitCodeProcess(self.process.0, &mut code) }
                    .map_err(|error| format!("GetExitCodeProcess failed: {error}"))?;
                Ok(Some(code as i32))
            } else if wait == WAIT_TIMEOUT {
                Ok(None)
            } else {
                Err(format!("WaitForSingleObject returned 0x{:x}", wait.0))
            }
        }

        /// Terminate every process in the Job Object (including descendants
        /// surviving after the leader exited) and wait within `budget` until
        /// `ActiveProcesses == 0` and the leader handle signals, then close the
        /// Job Object. Returns `true` when full tree termination was confirmed.
        pub fn terminate_tree_and_wait(&mut self, budget: Duration) -> bool {
            self.request_termination();
            self.wait_for_termination(Instant::now() + budget)
        }

        pub async fn terminate_tree_and_wait_async(
            mut self,
            budget: Duration,
        ) -> Result<bool, String> {
            // The pipe readers can occupy every blocking worker until this job exits.
            self.request_termination();
            let deadline = Instant::now() + budget;
            tokio::task::spawn_blocking(move || self.wait_for_termination(deadline))
                .await
                .map_err(|error| error.to_string())
        }

        fn request_termination(&self) {
            if let Some(job) = &self.job {
                unsafe {
                    let _ = TerminateJobObject(job.0, 1);
                }
            }
            unsafe {
                let _ = TerminateProcess(self.process.0, 1);
            }
        }

        fn wait_for_termination(&mut self, deadline: Instant) -> bool {
            let mut confirmed = false;
            if let Some(job) = &self.job {
                loop {
                    let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
                    let ok = unsafe {
                        QueryInformationJobObject(
                            Some(job.0),
                            JobObjectBasicAccountingInformation,
                            &mut accounting as *mut _ as *mut core::ffi::c_void,
                            std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                            None,
                        )
                    };
                    if ok.is_ok() && accounting.ActiveProcesses == 0 {
                        confirmed = true;
                        break;
                    }
                    if Instant::now() >= deadline {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            }

            let remaining = deadline.saturating_duration_since(Instant::now());
            let millis = remaining.as_millis().min(u32::MAX as u128 - 1) as u32;
            let leader_reaped =
                unsafe { WaitForSingleObject(self.process.0, millis) } == WAIT_OBJECT_0;
            // Closing the kill-on-close Job Object guarantees any straggler
            // is terminated even if the query loop timed out.
            self.job.take();
            confirmed && leader_reaped
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "linux")]
    #[test]
    fn worker_cannot_use_an_ordinary_file_as_a_cgroup() {
        let mut cmd = tokio::process::Command::new("/usr/bin/bwrap");
        let file = tempfile::tempfile().unwrap();
        assert!(super::prepare_private_worker(&mut cmd, file).is_err());
    }

    use super::*;

    #[test]
    fn kill_process_group_none_is_noop() {
        // Must not panic for a process that never started / has no pid.
        kill_process_group(None);
    }

    #[test]
    fn windows_program_lookup_uses_explicit_paths_and_child_path_before_the_host() {
        let child = tempfile::tempdir().unwrap();
        let pinned = tempfile::tempdir().unwrap();
        let name = "cognia-cli-job-fixture";
        let file = format!("{name}.exe");
        std::fs::write(child.path().join(&file), []).unwrap();
        std::fs::write(pinned.path().join(&file), []).unwrap();
        let env = BTreeMap::from([(
            "Path".to_owned(),
            child.path().to_string_lossy().into_owned(),
        )]);
        assert_eq!(
            windows_program_path(name, &env).unwrap(),
            child.path().join(&file)
        );
        assert_eq!(
            windows_program_path(&file, &env).unwrap(),
            child.path().join(&file)
        );
        assert_eq!(
            windows_program_path(&pinned.path().join(name).to_string_lossy(), &env).unwrap(),
            pinned.path().join(&file),
        );
        assert!(windows_program_path(name, &BTreeMap::new()).is_err());
    }

    #[test]
    fn windows_program_arguments_keep_shell_literals_and_backslashes() {
        let args = [
            "",
            "hello world",
            "x&y|z",
            "one%TWO%",
            r#"a\"b"#,
            r"C:\space dir\",
            "🌻",
        ];
        let line = windows_program_command_line(r"C:\app dir\tool.exe", args).unwrap();
        assert_eq!(
            line,
            r#""C:\app dir\tool.exe" "" "hello world" "x&y|z" "one%TWO%" "a\\\"b" "C:\space dir\\" "🌻""#
        );
        assert!(windows_program_command_line("test.exe", ["truncated\0late"]).is_err());
        assert!(windows_program_command_line("test\".exe", ["a"]).is_err());
    }

    /// Discovery reports `.cmd` and `.bat` tools (npm installs its own that way),
    /// so running one by the same name must find the same file.
    #[test]
    fn windows_program_lookup_finds_what_tool_discovery_reports() {
        let dir = tempfile::tempdir().unwrap();
        let env = BTreeMap::from([(
            "PATH".to_owned(),
            dir.path().to_string_lossy().into_owned(),
        )]);
        let at = |file: &str| dir.path().join(file);
        for file in ["cognia-npm-fixture.cmd", "cognia-npm-fixture"] {
            std::fs::write(at(file), []).unwrap();
        }
        // The extensionless file beside it is a script for another system.
        assert_eq!(
            windows_program_path("cognia-npm-fixture", &env).unwrap(),
            at("cognia-npm-fixture.cmd")
        );
        std::fs::write(at("cognia-npm-fixture.exe"), []).unwrap();
        assert_eq!(
            windows_program_path("cognia-npm-fixture", &env).unwrap(),
            at("cognia-npm-fixture.exe")
        );
        std::fs::write(at("cognia-py3.12.bat"), []).unwrap();
        assert_eq!(
            windows_program_path("cognia-py3.12", &env).unwrap(),
            at("cognia-py3.12.bat")
        );
        assert!(is_windows_batch_script(&at("cognia-py3.12.bat")));
        assert!(is_windows_batch_script(&at("TOOL.CMD")));
        assert!(!is_windows_batch_script(&at("cognia-npm-fixture.exe")));
    }

    #[test]
    fn windows_batch_command_line_hands_the_script_its_arguments_unread_by_cmd() {
        let args = [
            "",
            "hello world",
            "x&y|z>out",
            "%PATH%",
            r#"say "hi""#,
            r#"a\"b"#,
            r"C:\space dir\",
            "中文 参数",
        ];
        let line = windows_batch_command_line("C:/工具 dir/tool.cmd", args).unwrap();
        assert_eq!(
            line,
            concat!(
                r#"cmd.exe /E:ON /V:OFF /D /C ""C:\工具 dir\tool.cmd" "" "hello world" "x&y|z>out" "#,
                r#""%%cd:~,%PATH%%cd:~,%" "say ""hi""" "a\\""b" "C:\space dir\\" "中文 参数"""#
            )
        );
    }

    #[test]
    fn windows_batch_command_line_refuses_what_would_end_the_command_early() {
        for arg in ["one\ntwo", "one\rtwo", "one\0two"] {
            assert!(windows_batch_command_line("tool.cmd", [arg]).is_err());
        }
        for script in ["", "a\"b.cmd", "%TEMP%.cmd", "a\nb.cmd"] {
            assert!(windows_batch_command_line(script, []).is_err());
        }
    }

    #[test]
    fn windows_shell_command_line_preserves_quotes_and_isolation_switch() {
        assert_eq!(
            windows_shell_command_line("echo \"hi\"", true),
            "cmd.exe /S /C \"echo \"hi\"\""
        );
        assert_eq!(
            windows_shell_command_line("mise install", false),
            "cmd.exe /D /S /C \"mise install\""
        );
    }

    #[test]
    fn windows_env_pairs_merge_case_insensitively_and_respect_isolation() {
        let overlays = BTreeMap::from([
            ("PATH".into(), "C:\\override".into()),
            ("APP_ENV".into(), "test".into()),
        ]);
        let inherited = vec![
            ("Path".into(), "C:\\Windows".into()),
            ("SystemRoot".into(), "C:\\Windows".into()),
        ];
        let merged = build_windows_env_pairs(inherited.clone(), &overlays, true);
        assert_eq!(
            merged,
            vec![
                ("APP_ENV".into(), "test".into()),
                ("PATH".into(), "C:\\override".into()),
                ("SystemRoot".into(), "C:\\Windows".into()),
            ]
        );
        let isolated = build_windows_env_pairs(inherited, &overlays, false);
        assert_eq!(
            isolated,
            vec![
                ("APP_ENV".into(), "test".into()),
                ("PATH".into(), "C:\\override".into()),
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn blocking_confirmed_stop_reaps_a_group_after_leader_exits() {
        use std::os::unix::process::CommandExt;
        let mut cmd = std::process::Command::new("sh");
        cmd.arg("-c")
            .arg("sleep 30 </dev/null >/dev/null 2>&1 &")
            .process_group(0);
        let mut child = cmd.spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(kill_process_group_and_wait_blocking(
            Some(pid),
            Duration::from_secs(2)
        ));
        assert_ne!(unsafe { libc::killpg(pid as libc::pid_t, 0) }, 0);
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ESRCH)
        );
        assert!(kill_process_group_and_wait_blocking(None, Duration::ZERO));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn confirmed_stop_reaps_a_group_after_its_leader_exits() {
        let mut cmd = Command::new("sh");
        cmd.arg("-c")
            .arg("sleep 30 </dev/null >/dev/null 2>&1 &")
            .kill_on_drop(true);
        apply_process_group(&mut cmd);
        let mut child = cmd.spawn().unwrap();
        let pid = child.id();
        child.wait().await.unwrap();
        kill_process_group_and_wait(pid, Duration::from_secs(2))
            .await
            .unwrap();
        assert_ne!(unsafe { libc::killpg(pid.unwrap() as libc::pid_t, 0) }, 0);
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ESRCH)
        );
        kill_process_group_and_wait(None, Duration::ZERO)
            .await
            .unwrap();
    }

    #[test]
    fn apply_process_group_is_callable() {
        let mut cmd = Command::new("echo");
        apply_process_group(&mut cmd);
        // No assertion beyond "does not panic": the effect is observable only in
        // a spawned child, exercised by the Unix-gated test below.
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_process_group_terminates_grandchild() {
        use std::process::Stdio;
        use tokio::io::{AsyncBufReadExt, BufReader};

        // Parent shell spawns a long-lived grandchild (sleep) in the same group,
        // prints its pid, then waits. Killing the group must take the grandchild
        // down too — the whole point of process-group cleanup.
        let mut cmd = Command::new("sh");
        cmd.arg("-c")
            .arg("sleep 30 & echo $!; wait")
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        apply_process_group(&mut cmd);
        let mut child = cmd.spawn().expect("spawn sh");
        let pid = child.id();

        let stdout = child.stdout.take().expect("stdout");
        let mut lines = BufReader::new(stdout).lines();
        let line = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .expect("read grandchild pid in time")
            .expect("line ok")
            .expect("some line");
        let grandchild: i32 = line.trim().parse().expect("pid parse");

        kill_process_group(pid);
        let _ = child.wait().await;
        tokio::time::sleep(Duration::from_millis(200)).await;

        // signal 0 → existence probe; non-zero (ESRCH) means it's gone.
        let alive = unsafe { libc::kill(grandchild as libc::pid_t, 0) } == 0;
        assert!(
            !alive,
            "grandchild {grandchild} should have been killed with the group"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn apply_close_inherited_fds_closes_non_cloexec_parent_descriptors_in_child() {
        use std::os::unix::io::AsRawFd;
        use std::process::Stdio;

        let temp = tempfile::NamedTempFile::new().expect("temp file");
        let fd = temp.as_file().as_raw_fd();
        // Explicitly clear FD_CLOEXEC to simulate an inheritable parent descriptor.
        let orig = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        assert_ne!(orig, -1);
        assert_eq!(
            unsafe { libc::fcntl(fd, libc::F_SETFD, orig & !libc::FD_CLOEXEC) },
            0
        );

        let mut cmd = Command::new("sh");
        cmd.arg("-c")
            .arg(format!("if exec <&{fd} 2>/dev/null; then echo OPEN; else echo CLOSED; fi"))
            .stdout(Stdio::piped());
        apply_close_inherited_fds(&mut cmd);
        let output = cmd.output().await.expect("run child");
        // Restore FD_CLOEXEC on parent fd before drop.
        let _ = unsafe { libc::fcntl(fd, libc::F_SETFD, orig | libc::FD_CLOEXEC) };
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "CLOSED");
    }
}
