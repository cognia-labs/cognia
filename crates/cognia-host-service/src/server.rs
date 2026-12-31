//! The always-on server host's own service (ADR-0224).
//!
//! A host install is a directory with a fixed layout (see [`HostLayout`]): the
//! `cognia-server` front door, the brain, its sidecars and a pinned Node.
//! Installing the service copies it into the data dir's install home
//! (`install/versions/<version>`, with `install/current` pointing at it; see
//! [`crate::install_home`]) and runs `cognia-server serve` through `current`, so
//! the host can later swap in a new version itself (ADR-0224). The master
//! key lives in a 0600 file the service account owns, or, for a Linux system
//! service, in a root-only file handed over as a systemd credential.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::install_home::InstallHome;
use crate::{RestartPolicy, ServicePlatform, ServiceScope, ServiceSpec};

/// launchd label of the server host.
pub const SERVER_LABEL: &str = "com.cognia.server";
/// systemd unit stem of the server host.
pub const SERVER_UNIT: &str = "cognia-server";
/// Master key file name inside a data dir (or `/etc/cognia-server`).
pub const MASTER_KEY_FILE_NAME: &str = "master.key";
/// systemd credential name the secret store reads from `$CREDENTIALS_DIRECTORY`.
/// Must match `cognia_secrets::secret_store::MASTER_KEY_CREDENTIAL`.
pub const MASTER_KEY_CREDENTIAL: &str = "cognia-master-key";
/// Where a Linux system service keeps its root-only master key.
pub const LINUX_SYSTEM_KEY_DIR: &str = "/etc/cognia-server";

/// How long a service manager lets the server drain before killing it
/// (systemd's `TimeoutStopSec`). Whoever waits for a stop, a restart or an
/// uninstall must wait at least this long.
pub const SERVER_STOP_TIMEOUT_SECS: u64 = 360;
/// The brain bundle the server runs.
pub const BRAIN_ENTRY_ENV: &str = "COGNIA_BRAIN_ENTRY";
/// The sidecar script the brain runs.
pub const SIDECAR_SCRIPT_ENV: &str = "COGNIA_SIDECAR_SCRIPT";

/// The fixed layout of a host install directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostLayout {
    pub root: PathBuf,
}

impl HostLayout {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// The install a `cognia-server` binary at `<root>/bin/cognia-server` belongs to.
    pub fn from_server_binary(binary: &Path) -> Option<Self> {
        let bin = binary.parent()?;
        if bin.file_name()? != "bin" {
            return None;
        }
        Some(Self::new(bin.parent()?))
    }

    pub fn server_binary(&self) -> PathBuf {
        self.root.join("bin").join("cognia-server")
    }

    pub fn node_bin_dir(&self) -> PathBuf {
        self.root.join("node").join("bin")
    }

    pub fn node(&self) -> PathBuf {
        self.node_bin_dir().join("node")
    }

    pub fn brain_entry(&self) -> PathBuf {
        self.root.join("brain").join("cli.mjs")
    }

    pub fn sidecar_script(&self) -> PathBuf {
        self.root.join("brain").join("sidecar").join("claude-host.mjs")
    }

    /// Bundled managed-desktop release resources directory inside a native host archive (C02).
    pub fn managed_desktop_resources(&self) -> PathBuf {
        self.root.join("resources").join("managed-desktop")
    }

    /// Every file the service needs that is not there.
    pub fn missing(&self, exists: impl Fn(&Path) -> bool) -> Vec<PathBuf> {
        [
            self.server_binary(),
            self.node(),
            self.brain_entry(),
            self.sidecar_script(),
        ]
        .into_iter()
        .filter(|path| !exists(path))
        .collect()
    }
}

/// Where the master key lives for an install.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MasterKeyPlacement {
    /// A file the service account can read, passed as `COGNIA_MASTER_KEY_FILE`.
    File(PathBuf),
    /// A root-only file systemd reads and hands over as a credential.
    SystemdCredential(PathBuf),
}

impl MasterKeyPlacement {
    pub fn path(&self) -> &Path {
        match self {
            MasterKeyPlacement::File(path) | MasterKeyPlacement::SystemdCredential(path) => path,
        }
    }

    /// The default for a platform and scope: a root-only credential for a Linux
    /// system service, otherwise a file in the data dir.
    pub fn default_for(platform: ServicePlatform, scope: ServiceScope, data_dir: &Path) -> Self {
        match (platform, scope) {
            (ServicePlatform::Linux, ServiceScope::System) => MasterKeyPlacement::SystemdCredential(
                PathBuf::from(LINUX_SYSTEM_KEY_DIR).join(MASTER_KEY_FILE_NAME),
            ),
            _ => MasterKeyPlacement::File(data_dir.join(MASTER_KEY_FILE_NAME)),
        }
    }
}

/// Everything that varies between server host installs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerServiceOptions {
    /// The layout the service runs: its install home's `current`.
    pub layout: HostLayout,
    pub data_dir: PathBuf,
    pub port: u16,
    pub public_url: Option<String>,
    /// Account a system-scope service runs as.
    pub run_as: Option<String>,
    /// Home of the account the service runs as (launchd does not set `HOME`
    /// for a daemon).
    pub home: Option<PathBuf>,
    pub master_key: MasterKeyPlacement,
    /// Advertise over mDNS. Off for hosts on shared networks.
    pub mdns: bool,
    /// Local account the host serves (`COGNIA_LOCAL_ACCOUNT_ID`); `None` keeps
    /// the server's own default.
    pub local_account_id: Option<String>,
}

/// The search path a service gets: the bundled Node first, then the system's.
fn service_path(layout: &HostLayout, platform: ServicePlatform) -> String {
    let mut entries = vec![layout.node_bin_dir().to_string_lossy().into_owned()];
    if platform == ServicePlatform::MacOs {
        // Docker Desktop and Homebrew install their CLIs here; the sandbox pool
        // shells out to neither, but agents running on the host do.
        entries.push("/opt/homebrew/bin".into());
    }
    entries.extend(
        ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(String::from),
    );
    entries.join(":")
}

/// The file the service manager appends the server's output to. It only ever
/// adds to it; the running server keeps it within bounds.
pub fn server_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("logs").join("cognia-server.log")
}

/// The service definition for a server host install.
pub fn server_service_spec(opts: &ServerServiceOptions, platform: ServicePlatform) -> ServiceSpec {
    let mut env = BTreeMap::from([
        (
            "COGNIA_DATA_DIR".to_string(),
            opts.data_dir.to_string_lossy().into_owned(),
        ),
        (
            BRAIN_ENTRY_ENV.to_string(),
            opts.layout.brain_entry().to_string_lossy().into_owned(),
        ),
        (
            SIDECAR_SCRIPT_ENV.to_string(),
            opts.layout.sidecar_script().to_string_lossy().into_owned(),
        ),
        ("NODE_ENV".to_string(), "production".to_string()),
        ("PATH".to_string(), service_path(&opts.layout, platform)),
        // The service manager starts it again after an update swaps
        // `current`; without one, the host does not update itself.
        ("COGNIA_SERVICE_MANAGED".to_string(), "1".to_string()),
    ]);
    if let Some(url) = &opts.public_url {
        env.insert("COGNIA_PUBLIC_URL".to_string(), url.clone());
    }
    if let Some(home) = &opts.home {
        env.insert("HOME".to_string(), home.to_string_lossy().into_owned());
    }
    if let Some(account) = &opts.local_account_id {
        env.insert("COGNIA_LOCAL_ACCOUNT_ID".to_string(), account.clone());
    }
    let mut credentials = Vec::new();
    match &opts.master_key {
        MasterKeyPlacement::File(path) => {
            env.insert(
                "COGNIA_MASTER_KEY_FILE".to_string(),
                path.to_string_lossy().into_owned(),
            );
        }
        MasterKeyPlacement::SystemdCredential(path) => {
            credentials.push((MASTER_KEY_CREDENTIAL.to_string(), path.clone()));
        }
    }
    let mut args = vec!["serve".to_string(), "--port".to_string(), opts.port.to_string()];
    if !opts.mdns {
        args.push("--no-mdns".to_string());
    }
    ServiceSpec {
        label: SERVER_LABEL.to_string(),
        unit: SERVER_UNIT.to_string(),
        description: "Cognia always-on host".to_string(),
        program: opts.layout.server_binary(),
        args,
        env,
        working_directory: Some(opts.data_dir.clone()),
        log_path: Some(server_log_path(&opts.data_dir)),
        run_as: opts.run_as.clone(),
        credentials,
        restart: RestartPolicy::Always,
        systemd_notify: true,
        watchdog_secs: Some(60),
        timeout_stop_secs: Some(SERVER_STOP_TIMEOUT_SECS),
    }
}

/// What `to` needs changed in an environment made for `from`: the definition
/// names the brain, the sidecar and Node of the version `current` runs, and a
/// version on trial must run its own. A value the operator pointed outside
/// `from` is left alone.
pub fn version_env(
    from: &HostLayout,
    to: &HostLayout,
    var: impl Fn(&str) -> Option<OsString>,
) -> Vec<(&'static str, OsString)> {
    let same = |a: &Path, b: &Path| {
        std::fs::canonicalize(a).is_ok_and(|a| std::fs::canonicalize(b).is_ok_and(|b| a == b))
    };
    let mut changed: Vec<(&'static str, OsString)> = [
        (BRAIN_ENTRY_ENV, from.brain_entry(), to.brain_entry()),
        (SIDECAR_SCRIPT_ENV, from.sidecar_script(), to.sidecar_script()),
    ]
    .into_iter()
    .filter(|(name, old, _)| var(name).is_some_and(|value| same(Path::new(&value), old)))
    .map(|(name, _, new)| (name, new.into_os_string()))
    .collect();
    if let Some(path) = var("PATH") {
        let old = from.node_bin_dir();
        let entries = std::env::split_paths(&path).map(|entry| {
            if same(&entry, &old) {
                to.node_bin_dir()
            } else {
                entry
            }
        });
        // Only an entry holding a separator cannot be joined, and splitting
        // never yields one; the new entry comes from the data dir.
        if let Ok(path) = std::env::join_paths(entries) {
            changed.push(("PATH", path));
        }
    }
    changed
}

/// Start `command` in place of this process, keeping its pid. Returns only when
/// that failed, with this process fit to carry on.
#[cfg(unix)]
pub fn replace_process(mut command: std::process::Command) -> std::io::Error {
    use std::os::unix::process::CommandExt as _;
    let error = command.exec();
    // `exec` restores the default SIGPIPE before it tries, which would end
    // this server at the first client that hangs up.
    // SAFETY: SIG_IGN installs no handler and SIGPIPE is a valid signal.
    unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) };
    error
}

#[cfg(not(unix))]
pub fn replace_process(_command: std::process::Command) -> std::io::Error {
    std::io::Error::from(std::io::ErrorKind::Unsupported)
}

/// An OS account, for running a system service as someone other than root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountRecord {
    pub name: String,
    pub uid: u32,
    pub gid: u32,
    pub home: PathBuf,
}

/// Look an account up by name.
#[cfg(unix)]
pub fn lookup_account(name: &str) -> Option<AccountRecord> {
    use std::ffi::{CStr, CString};
    let c_name = CString::new(name).ok()?;
    let mut record: libc::passwd = unsafe { std::mem::zeroed() };
    let mut buffer = vec![0 as libc::c_char; 16 * 1024];
    let mut result: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: every pointer is valid for the duration of the call and the buffer
    // length matches its allocation; `getpwnam_r` writes only into them.
    let code = unsafe {
        libc::getpwnam_r(
            c_name.as_ptr(),
            &mut record,
            buffer.as_mut_ptr(),
            buffer.len(),
            &mut result,
        )
    };
    if code != 0 || result.is_null() {
        return None;
    }
    // SAFETY: on success `pw_dir` points into `buffer`, NUL-terminated.
    let home = unsafe { CStr::from_ptr(record.pw_dir) }
        .to_string_lossy()
        .into_owned();
    Some(AccountRecord {
        name: name.to_string(),
        uid: record.pw_uid,
        gid: record.pw_gid,
        home: PathBuf::from(home),
    })
}

#[cfg(not(unix))]
pub fn lookup_account(_name: &str) -> Option<AccountRecord> {
    None
}

/// The default data dir of a server host run by `home`'s owner: the same
/// directory `cognia-server` picks when that user runs it by hand, so `pair`
/// and `devices` find the service's state without flags.
pub fn default_data_dir(platform: ServicePlatform, home: &Path) -> PathBuf {
    home.join(data_dir_in_home(platform))
}

/// The default data dir relative to the service account's home, with `/`
/// separators. A remote installer joins it onto a remote home as a string.
pub fn data_dir_in_home(platform: ServicePlatform) -> &'static str {
    match platform {
        ServicePlatform::MacOs => "Library/Application Support/cognia-server",
        ServicePlatform::Linux => ".local/share/cognia-server",
    }
}

/// `bin/cognia-server` inside an install directory, with `/` separators.
pub const SERVER_BINARY_IN_INSTALL: &str = "bin/cognia-server";

/// Whether `raw` is a master key (64 hex characters, surrounding whitespace allowed).
pub fn is_master_key(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
}

/// What [`ensure_master_key_file`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MasterKeyFile {
    Created,
    /// A valid key was already there; it is never replaced.
    Existing,
}

/// Create a master key file (0600, 32 random bytes as hex) unless one exists.
///
/// An existing file is validated and left alone: replacing a master key makes
/// every secret sealed under it unreadable. `owner` hands the file to the
/// service account when root is installing for someone else.
pub fn ensure_master_key_file(
    path: &Path,
    owner: Option<(u32, u32)>,
) -> Result<MasterKeyFile, String> {
    if path.exists() {
        let raw = std::fs::read_to_string(path)
            .map_err(|error| format!("read master key {}: {error}", path.display()))?;
        if !is_master_key(&raw) {
            return Err(format!(
                "{} exists but is not a 64-hex master key; it was left untouched",
                path.display()
            ));
        }
        return Ok(MasterKeyFile::Existing);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("create {}: {error}", parent.display()))?;
    }
    let mut key = [0u8; 32];
    rand::fill(&mut key);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|error| format!("create master key {}: {error}", path.display()))?;
    file.write_all(format!("{}\n", hex::encode(key)).as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|error| format!("write master key {}: {error}", path.display()))?;
    if let Some((uid, gid)) = owner {
        chown(path, uid, gid)?;
    }
    Ok(MasterKeyFile::Created)
}

/// Hand `path` to `uid:gid`.
#[cfg(unix)]
pub fn chown(path: &Path, uid: u32, gid: u32) -> Result<(), String> {
    std::os::unix::fs::chown(path, Some(uid), Some(gid))
        .map_err(|error| format!("chown {}: {error}", path.display()))
}

#[cfg(not(unix))]
pub fn chown(_path: &Path, _uid: u32, _gid: u32) -> Result<(), String> {
    Ok(())
}

/// Hand a whole tree to `uid:gid`, links included, without following them.
#[cfg(unix)]
pub fn chown_tree(root: &Path, uid: u32, gid: u32) -> Result<(), String> {
    std::os::unix::fs::lchown(root, Some(uid), Some(gid))
        .map_err(|error| format!("chown {}: {error}", root.display()))?;
    let metadata = std::fs::symlink_metadata(root)
        .map_err(|error| format!("stat {}: {error}", root.display()))?;
    if metadata.is_dir() {
        let entries =
            std::fs::read_dir(root).map_err(|error| format!("read {}: {error}", root.display()))?;
        for entry in entries {
            let entry = entry.map_err(|error| format!("read {}: {error}", root.display()))?;
            chown_tree(&entry.path(), uid, gid)?;
        }
    }
    Ok(())
}

#[cfg(not(unix))]
pub fn chown_tree(_root: &Path, _uid: u32, _gid: u32) -> Result<(), String> {
    Ok(())
}

/// The ancestors of `dir` strictly below `home` that do not exist yet, i.e.
/// the parents `create_dir_all(dir)` will create inside that home.
fn missing_dirs_below(dir: &Path, home: &Path, exists: &dyn Fn(&Path) -> bool) -> Vec<PathBuf> {
    dir.ancestors()
        .skip(1)
        .take_while(|parent| parent.starts_with(home) && *parent != home)
        .filter(|parent| !exists(parent))
        .map(Path::to_path_buf)
        .collect()
}

/// What `cognia-server service install` was asked to do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallRequest {
    pub scope: ServiceScope,
    /// Install directory; defaults to the one the running binary belongs to.
    pub install_root: Option<PathBuf>,
    pub data_dir: Option<PathBuf>,
    pub port: u16,
    pub public_url: Option<String>,
    /// Account a system service runs as; defaults to `SUDO_USER`.
    pub run_as: Option<String>,
    pub mdns: bool,
    pub local_account_id: Option<String>,
}

/// What an install did, for the operator.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallReport {
    pub definition_path: PathBuf,
    pub data_dir: PathBuf,
    pub master_key: PathBuf,
    pub master_key_created: bool,
    /// The key is a root-only systemd credential: the service account cannot
    /// read it, so a command it runs by hand must be handed the key.
    pub master_key_root_only: bool,
    /// The installed `cognia-server`, which need not be on `PATH`.
    pub server_binary: PathBuf,
    /// The release the install home now runs.
    pub installed_version: String,
    pub run_as: Option<String>,
    pub notes: Vec<String>,
}

/// The facts an install depends on, injected so the decision logic is testable.
pub struct InstallEnvironment<'a> {
    pub platform: ServicePlatform,
    pub ctx: &'a crate::InstallerContext,
    pub is_root: bool,
    pub current_exe: Option<PathBuf>,
    pub sudo_user: Option<String>,
    pub exists: &'a dyn Fn(&Path) -> bool,
    pub lookup: &'a dyn Fn(&str) -> Option<AccountRecord>,
}

impl InstallEnvironment<'_> {
    /// The environment of this process.
    pub fn current<'a>(
        ctx: &'a crate::InstallerContext,
        exists: &'a dyn Fn(&Path) -> bool,
        lookup: &'a dyn Fn(&str) -> Option<AccountRecord>,
    ) -> Result<InstallEnvironment<'a>, crate::ServiceError> {
        Ok(InstallEnvironment {
            platform: ServicePlatform::current()?,
            ctx,
            is_root: crate::running_as_root(),
            current_exe: std::env::current_exe().ok(),
            sudo_user: std::env::var("SUDO_USER").ok().filter(|name| !name.is_empty()),
            exists,
            lookup,
        })
    }
}

/// A fully resolved install, before anything is written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedInstall {
    /// The install directory being installed (an unpacked archive).
    pub source: HostLayout,
    /// Where it is copied to and run from.
    pub home: InstallHome,
    pub options: ServerServiceOptions,
    pub spec: ServiceSpec,
    /// Owner of the data dir and a file master key in the system scope.
    pub owner: Option<(u32, u32)>,
}

/// Decide everything an install will do, refusing what it must not do.
pub fn resolve_install(
    request: &InstallRequest,
    env: &InstallEnvironment<'_>,
) -> Result<ResolvedInstall, crate::ServiceError> {
    use crate::ServiceError;
    let layout = match &request.install_root {
        Some(root) => HostLayout::new(root),
        None => env
            .current_exe
            .as_deref()
            .and_then(HostLayout::from_server_binary)
            .ok_or_else(|| {
                ServiceError::Invalid(
                    "this cognia-server is not inside a host install (`<root>/bin/cognia-server`); \
                     pass --install-root, or install the host archive first"
                        .into(),
                )
            })?,
    };
    let missing = layout.missing(env.exists);
    if !missing.is_empty() {
        let list = missing
            .iter()
            .map(|path| path.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        return Err(ServiceError::Invalid(format!(
            "{} is not a complete host install; missing: {list}",
            layout.root.display()
        )));
    }
    let (account, owner) = match request.scope {
        ServiceScope::System => {
            if !env.is_root {
                return Err(ServiceError::NotRoot);
            }
            let name = request
                .run_as
                .clone()
                .or_else(|| env.sudo_user.clone())
                .ok_or(ServiceError::SystemScopeWithoutUser)?;
            if name == "root" {
                return Err(ServiceError::Invalid(
                    "the host must not run as root; pass --run-as <account>".into(),
                ));
            }
            let record = (env.lookup)(&name).ok_or_else(|| {
                ServiceError::Invalid(format!("no such account: {name}"))
            })?;
            let owner = Some((record.uid, record.gid));
            (Some(record), owner)
        }
        ServiceScope::User => {
            // Under sudo, root's launchd domain or user manager would take the
            // service, and the data dir and key would be created root-owned.
            if env.is_root {
                return Err(ServiceError::Invalid(
                    "a user-scope service is installed by its own user; rerun without sudo, \
                     or choose --scope system"
                        .into(),
                ));
            }
            (None, None)
        }
    };
    let home = account
        .as_ref()
        .map(|record| record.home.clone())
        .unwrap_or_else(|| env.ctx.home.clone());
    let data_dir = request
        .data_dir
        .clone()
        .unwrap_or_else(|| default_data_dir(env.platform, &home));
    let install_home = InstallHome::in_data_dir(&data_dir);
    let options = ServerServiceOptions {
        master_key: MasterKeyPlacement::default_for(env.platform, request.scope, &data_dir),
        layout: install_home.current_layout(),
        data_dir,
        port: request.port,
        public_url: request.public_url.clone(),
        run_as: account.as_ref().map(|record| record.name.clone()),
        home: Some(home),
        mdns: request.mdns,
        local_account_id: request.local_account_id.clone(),
    };
    let spec = server_service_spec(&options, env.platform);
    Ok(ResolvedInstall {
        source: layout,
        home: install_home,
        options,
        spec,
        owner,
    })
}

/// Install the server host as a service: data dir, master key, definition.
pub fn install_server_service(
    request: &InstallRequest,
    env: &InstallEnvironment<'_>,
    io: &dyn crate::ServiceIo,
) -> Result<InstallReport, crate::ServiceError> {
    use crate::ServiceError;
    let resolved = resolve_install(request, env)?;
    let opts = &resolved.options;
    let logs = opts.data_dir.join("logs");
    // Parents created for a data dir in the service account's home (a fresh
    // `~/.local/share`) must be theirs too, not root's.
    let new_parents = match (resolved.owner, opts.home.as_deref()) {
        (Some(_), Some(home)) => missing_dirs_below(&opts.data_dir, home, &|dir| io.exists(dir)),
        _ => Vec::new(),
    };
    for dir in [&opts.data_dir, &logs] {
        io.create_dir_all(dir).map_err(|error| ServiceError::Io {
            action: format!("create {}", dir.display()),
            detail: error.to_string(),
        })?;
        if let Some((uid, gid)) = resolved.owner {
            chown(dir, uid, gid).map_err(ServiceError::Invalid)?;
        }
    }
    if let Some((uid, gid)) = resolved.owner {
        for dir in &new_parents {
            chown(dir, uid, gid).map_err(ServiceError::Invalid)?;
        }
    }
    let key_owner = match &opts.master_key {
        // systemd reads a credential as root; it stays root-only.
        MasterKeyPlacement::SystemdCredential(_) => None,
        MasterKeyPlacement::File(_) => resolved.owner,
    };
    let created = ensure_master_key_file(opts.master_key.path(), key_owner)
        .map_err(ServiceError::Invalid)?;
    // Everything that can still fail without having changed the install home
    // comes before `current` moves.
    let prepared =
        crate::prepare_install(&resolved.spec, request.scope, env.platform, env.ctx, io)?;
    let mut adopted = resolved
        .home
        .adopt_transaction(&resolved.source.root)
        .map_err(|error| ServiceError::Invalid(error.to_string()))?;
    let installed_version = adopted.version.clone();
    // The service account updates its own install later.
    if let Some((uid, gid)) = resolved.owner {
        if let Err(error) = chown_tree(resolved.home.root(), uid, gid) {
            let _ = adopted.rollback();
            return Err(ServiceError::Invalid(error));
        }
    }
    let owner = resolved.owner;
    let home_root = resolved.home.root().to_path_buf();
    let plan = crate::install_prepared(
        prepared,
        &resolved.spec,
        request.scope,
        env.platform,
        env.ctx,
        io,
        || {
            let result = adopted.rollback();
            if let Some((uid, gid)) = owner {
                let _ = chown_tree(&home_root, uid, gid);
            }
            result
        },
    )?;
    adopted.commit();
    Ok(InstallReport {
        definition_path: plan.definition_path,
        data_dir: opts.data_dir.clone(),
        master_key: opts.master_key.path().to_path_buf(),
        master_key_created: created == MasterKeyFile::Created,
        master_key_root_only: matches!(opts.master_key, MasterKeyPlacement::SystemdCredential(_)),
        server_binary: opts.layout.server_binary(),
        installed_version,
        run_as: opts.run_as.clone(),
        notes: plan.notes,
    })
}

/// What `cognia-server service status --json` reports: the facts a remote
/// installer plans a fresh install, a repair, a re-pair or an uninstall from
/// (ADR-0235). Readiness is probed over the network by the binary and added
/// beside this.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatusReport {
    /// `user` or `system`.
    pub scope: String,
    pub definition_path: PathBuf,
    pub installed: bool,
    /// The service manager has it loaded (launchd) or active (systemd).
    /// `None` when it would not say; `manager_error` tells why.
    pub running: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager_error: Option<String>,
    pub data_dir: PathBuf,
    /// Where the master key of this scope lives, and whether it exists there.
    /// An installer must keep it: without it the host's secrets cannot be
    /// read, and `service install` never replaces one.
    pub master_key_path: PathBuf,
    pub master_key_present: bool,
    /// The version the install home's `current` points at.
    pub current_version: Option<String>,
    pub installed_versions: Vec<String>,
    /// A self-update that has not proven itself yet.
    pub pending_update: Option<crate::install_home::PendingUpdate>,
    /// Why the update in progress cannot be read, when it cannot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_update_error: Option<String>,
    /// How the last self-update ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_update: Option<crate::install_home::UpdateOutcome>,
    /// What the server's recent runs went through, latest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recent_runs: Vec<crate::run_history::HostRun>,
    /// The server's `/readyz` on its loopback port. Filled by the binary,
    /// which owns the HTTP client; [`status_report`] leaves it unset.
    #[serde(default)]
    pub readiness: Option<Readiness>,
}

/// Safe-boot / startup-recovery state reported by `/readyz` (ADR-0260 §6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessRecovery {
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default)]
    pub user_plugins_skipped: bool,
    #[serde(default)]
    pub skipped_plugins: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_plugins: Option<u64>,
    #[serde(default)]
    pub replays_held: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_replays: Option<u64>,
}

/// A loopback `/readyz` answer, as data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Readiness {
    /// The server answered at all.
    pub answered: bool,
    pub ready: bool,
    /// Checks holding readiness back, sorted.
    #[serde(default)]
    pub failing: Vec<String>,
    /// Why the server refused the brain, when it did.
    #[serde(default)]
    pub brain_refusal: Option<String>,
    /// Why the server stopped starting its brain, when it did: nothing starts
    /// it again until an operator acts (ADR-0260 §6).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brain_parked: Option<String>,
    /// Why there was no answer, or why the answer is not this Host's.
    #[serde(default)]
    pub error: Option<String>,
    /// The version this data dir's server runs, once the answer is bound to
    /// it ([`bind_readiness`]).
    #[serde(default)]
    pub version: Option<String>,
    /// Whether the answer came from the server this data dir runs
    /// ([`bind_readiness`]); `None` when nothing answered or the data dir's
    /// server has written no marker yet.
    #[serde(default)]
    pub same_host: Option<bool>,
    /// Startup/recovery mode from `/readyz` (`"normal"`, `"safe"`, `"minimal"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// Detailed startup-recovery policy and held work from `/readyz`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<ReadinessRecovery>,
    /// Whether `/readyz` flagged degraded optional runtimes.
    #[serde(default)]
    pub degraded: bool,
    /// Optional runtimes reported failed by `/readyz`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failed_runtimes: Vec<String>,
}

impl Readiness {
    pub fn unanswered(error: String) -> Self {
        Self {
            answered: false,
            ready: false,
            failing: Vec::new(),
            brain_refusal: None,
            brain_parked: None,
            error: Some(error),
            version: None,
            same_host: None,
            mode: None,
            recovery: None,
            degraded: false,
            failed_runtimes: Vec::new(),
        }
    }

    /// Effective startup mode from `mode` or `recovery.mode`.
    pub fn effective_mode(&self) -> Option<&str> {
        self.mode
            .as_deref()
            .or_else(|| self.recovery.as_ref().map(|r| r.mode.as_str()))
    }

    /// Whether the Host booted into a restricted recovery mode (`safe` or
    /// `minimal`) rather than normal startup.
    pub fn is_restricted_mode(&self) -> bool {
        matches!(self.effective_mode(), Some("safe" | "minimal"))
    }

    /// Whether boot replays are held by startup policy.
    pub fn replays_held(&self) -> bool {
        self.recovery.as_ref().is_some_and(|r| {
            r.replays_held || r.held_replays.is_some_and(|count| count > 0)
        })
    }

    /// Count of held replays when reported by `/readyz`.
    pub fn held_replays(&self) -> Option<u64> {
        self.recovery.as_ref().and_then(|r| r.held_replays)
    }

    /// Whether the Host answered ready but with safe/minimal mode, held
    /// replays/plugins, or failed optional runtimes.
    pub fn is_degraded(&self) -> bool {
        self.degraded
            || !self.failed_runtimes.is_empty()
            || self.is_restricted_mode()
            || self.replays_held()
            || self.recovery.as_ref().is_some_and(|r| {
                r.user_plugins_skipped
                    || !r.skipped_plugins.is_empty()
                    || r.held_plugins.is_some_and(|count| count > 0)
            })
    }

    /// Short human-readable breakdown of safe-mode/degraded qualifications.
    pub fn degraded_notes(&self) -> Vec<String> {
        let mut notes = Vec::new();
        if let Some(mode) = self.effective_mode().filter(|m| matches!(*m, "safe" | "minimal")) {
            notes.push(format!("{mode} mode"));
        }
        if let Some(recovery) = &self.recovery {
            if recovery.replays_held || recovery.held_replays.is_some_and(|n| n > 0) {
                match recovery.held_replays {
                    Some(count) => notes.push(format!("replays held: {count}")),
                    None => notes.push("replays held".to_owned()),
                }
            }
            if recovery.user_plugins_skipped {
                match recovery.held_plugins {
                    Some(count) if count > 0 => {
                        notes.push(format!("user plugins skipped ({count} held)"))
                    }
                    _ => notes.push("user plugins skipped".to_owned()),
                }
            } else if !recovery.skipped_plugins.is_empty() {
                notes.push(format!(
                    "skipped plugins: {}",
                    recovery.skipped_plugins.join(", ")
                ));
            }
        }
        if !self.failed_runtimes.is_empty() {
            notes.push(format!(
                "failed runtimes: {}",
                self.failed_runtimes.join(", ")
            ));
        } else if self.degraded {
            notes.push("degraded".to_owned());
        }
        notes
    }

    /// Project a `/readyz` HTTP status + JSON body into [`Readiness`].
    pub fn from_readyz_json(ok: bool, body: &serde_json::Value) -> Self {
        let mut failing: Vec<String> = body
            .get("checks")
            .and_then(serde_json::Value::as_object)
            .map(|checks| {
                checks
                    .iter()
                    .filter(|(name, value)| match name.as_str() {
                        "draining" => value.as_bool() == Some(true),
                        _ => value.as_bool() == Some(false),
                    })
                    .map(|(name, _)| name.clone())
                    .collect()
            })
            .unwrap_or_default();
        failing.sort_unstable();
        let recovery = body
            .get("recovery")
            .and_then(|value| serde_json::from_value::<ReadinessRecovery>(value.clone()).ok());
        let mode = body
            .get("mode")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
            .or_else(|| recovery.as_ref().map(|r| r.mode.clone()));
        let mut failed_runtimes: Vec<String> = body
            .get("failedRuntimes")
            .and_then(serde_json::Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        failed_runtimes.sort_unstable();
        let degraded = body
            .get("degraded")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false)
            || !failed_runtimes.is_empty();
        Self {
            answered: true,
            ready: ok && failing.is_empty(),
            failing,
            brain_refusal: describe_brain_refusal_json(body),
            brain_parked: describe_brain_parked_json(body),
            error: None,
            version: None,
            same_host: None,
            mode,
            recovery,
            degraded,
            failed_runtimes,
        }
    }

    /// One-line human summary for `service status`: ready (with any safe-boot
    /// or degraded qualifications), the checks holding it back, or why nothing
    /// answered.
    pub fn describe(&self) -> String {
        if !self.answered {
            return match &self.error {
                Some(error) if error.starts_with("no loopback client") => {
                    format!("unknown ({error})")
                }
                Some(error) => error.clone(),
                None => "unknown".to_owned(),
            };
        }
        let notes = self.degraded_notes();
        let summary = if self.ready {
            if notes.is_empty() {
                "ready".to_owned()
            } else {
                format!("ready ({})", notes.join("; "))
            }
        } else if let Some(error) = &self.error {
            format!("not ready ({error})")
        } else if self.failing.is_empty() {
            "not ready".to_owned()
        } else {
            format!("not ready ({})", self.failing.join(", "))
        };
        // A refused brain is parked too; the refusal says more.
        match self.brain_refusal.as_ref().or(self.brain_parked.as_ref()) {
            Some(why) => format!("{summary}; {why}"),
            None => summary,
        }
    }

    /// Why waiting longer cannot make this Host ready.
    pub fn terminal_reason(&self) -> Option<&str> {
        self.brain_refusal
            .as_deref()
            .or(self.brain_parked.as_deref())
    }
}

/// Why the server parked its brain, from `/readyz`'s `reason` and
/// `parkedReason`, with what starts it again.
pub fn describe_brain_parked_json(body: &serde_json::Value) -> Option<String> {
    if body.get("reason")?.as_str()? != "brainParked" {
        return None;
    }
    let reason = body
        .get("parkedReason")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown");
    Some(format!(
        "the server stopped restarting its brain ({reason}); \
         `cognia-server recovery status` shows why and `cognia-server recovery restart-brain` starts it again"
    ))
}

/// Why the server refused the brain, from `/readyz`'s `brainRefusal`.
pub fn describe_brain_refusal_json(body: &serde_json::Value) -> Option<String> {
    let refusal = body.get("brainRefusal")?;
    let side = |name: &str| {
        let side = &refusal[name];
        format!(
            "{name} {} contract {}",
            side["version"].as_str().unwrap_or("unknown"),
            side["contractVersion"]
                .as_u64()
                .map_or_else(|| "?".to_owned(), |v| v.to_string()),
        )
    };
    Some(format!(
        "the server refused the brain ({}: {}, {}); update the host so both come from one build",
        refusal["reason"].as_str().unwrap_or("mismatch"),
        side("brain"),
        side("server"),
    ))
}

/// The data dir `install` uses for a scope when none is passed. A system
/// service's data dir belongs to the account it runs as, which only `install`
/// knows; status callers pass it explicitly there.
pub fn default_status_data_dir(
    platform: ServicePlatform,
    ctx: &crate::InstallerContext,
) -> PathBuf {
    default_data_dir(platform, &ctx.home)
}

/// The server service's state and its install home under `data_dir`.
pub fn status_report(
    scope: ServiceScope,
    platform: ServicePlatform,
    ctx: &crate::InstallerContext,
    io: &dyn crate::ServiceIo,
    data_dir: &Path,
) -> ServerStatusReport {
    let service = crate::status(&server_service_identity(), scope, platform, ctx, io);
    let home = InstallHome::in_data_dir(data_dir);
    let master_key = MasterKeyPlacement::default_for(platform, scope, data_dir);
    let (running, manager_error) = match service.manager {
        crate::ManagerState::Active => (Some(true), None),
        crate::ManagerState::Stopped => (Some(false), None),
        crate::ManagerState::Unknown(detail) => (None, Some(detail)),
    };
    let (pending_update, pending_update_error) = match home.read_pending() {
        Ok(pending) => (pending, None),
        Err(error) => (None, Some(error.to_string())),
    };
    ServerStatusReport {
        scope: scope.as_str().to_owned(),
        definition_path: service.definition_path,
        installed: service.installed,
        running,
        manager_error,
        data_dir: data_dir.to_path_buf(),
        master_key_present: io.exists(master_key.path()),
        master_key_path: master_key.path().to_path_buf(),
        current_version: home.current_version(),
        installed_versions: home.installed_versions(),
        pending_update,
        pending_update_error,
        last_update: home.last_outcome(),
        recent_runs: crate::run_history::recent_runs(data_dir),
        readiness: None,
    }
}

/// How an installed server service runs, read back from its definition: what
/// a remote installer keeps when it repairs the service (ADR-0235), and how
/// it finds an install that is not where the defaults put it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledServerService {
    pub program: PathBuf,
    pub data_dir: PathBuf,
    pub port: u16,
    pub public_url: Option<String>,
    pub mdns: bool,
    pub local_account_id: Option<String>,
}

impl InstalledServerService {
    /// The options [`server_service_spec`] wrote into `definition`.
    pub fn from_definition(definition: &crate::InstalledDefinition) -> Result<Self, String> {
        let data_dir = definition
            .env
            .get("COGNIA_DATA_DIR")
            .filter(|dir| !dir.is_empty())
            .ok_or("the service names no COGNIA_DATA_DIR")?;
        let port = definition
            .args
            .iter()
            .position(|arg| arg == "--port")
            .and_then(|at| definition.args.get(at + 1))
            .ok_or("the service names no --port")?;
        let port = port
            .parse::<u16>()
            .map_err(|_| format!("the service's --port {port:?} is not a port"))?;
        Ok(Self {
            program: definition.program.clone(),
            data_dir: PathBuf::from(data_dir),
            port,
            public_url: definition.env.get("COGNIA_PUBLIC_URL").cloned(),
            mdns: !definition.args.iter().any(|arg| arg == "--no-mdns"),
            local_account_id: definition.env.get("COGNIA_LOCAL_ACCOUNT_ID").cloned(),
        })
    }
}

/// Written by a serving host into its data dir once it listens: which process
/// (by a random per-start id) serves this data dir, on which port. `service
/// status` compares the id a port answers with against it, so another server
/// on the same port is never mistaken for this install.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServeMarker {
    pub boot_id: String,
    pub pid: u32,
    pub port: u16,
    pub version: String,
}

/// `<data dir>/run/serve.json`.
pub fn serve_marker_path(data_dir: &Path) -> PathBuf {
    data_dir.join("run").join("serve.json")
}

pub fn write_serve_marker(data_dir: &Path, marker: &ServeMarker) -> std::io::Result<()> {
    let path = serve_marker_path(data_dir);
    std::fs::create_dir_all(path.parent().expect("marker has a parent"))?;
    let body = serde_json::to_vec(marker).map_err(std::io::Error::other)?;
    crate::write_with_mode(&path, &body, 0o600)
}

pub fn read_serve_marker(data_dir: &Path) -> Option<ServeMarker> {
    serde_json::from_slice(&std::fs::read(serve_marker_path(data_dir)).ok()?).ok()
}

/// Bind a loopback answer to this install: `answered_boot_id` is what the
/// port said, `marker` what the data dir's own server wrote. An answer from
/// another process is not this Host's readiness, however healthy it is; one
/// from this data dir's server carries the version that server runs.
pub fn bind_readiness(
    readiness: &mut Readiness,
    marker: Option<&ServeMarker>,
    answered_boot_id: Option<&str>,
) {
    if !readiness.answered {
        return;
    }
    let same = marker.map(|marker| answered_boot_id == Some(marker.boot_id.as_str()));
    readiness.same_host = same;
    readiness.version = marker
        .filter(|_| same == Some(true))
        .map(|marker| marker.version.clone());
    if same != Some(true) {
        readiness.ready = false;
        readiness.error = Some(match marker {
            Some(marker) => format!(
                "the server answering on port {} is not the one this data dir runs",
                marker.port
            ),
            None => "this data dir's server has not started serving yet".to_owned(),
        });
    }
}

/// The service identity `uninstall` and `status` act on: the server's label and
/// unit, independent of how it was installed.
pub fn server_service_identity() -> ServiceSpec {
    ServiceSpec {
        label: SERVER_LABEL.to_string(),
        unit: SERVER_UNIT.to_string(),
        description: "Cognia always-on host".to_string(),
        program: PathBuf::from("/"),
        args: Vec::new(),
        env: BTreeMap::new(),
        working_directory: None,
        log_path: None,
        run_as: None,
        credentials: Vec::new(),
        restart: RestartPolicy::Always,
        systemd_notify: false,
        watchdog_secs: None,
        timeout_stop_secs: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(platform: ServicePlatform, scope: ServiceScope) -> ServerServiceOptions {
        let data_dir = PathBuf::from("/srv/cognia");
        ServerServiceOptions {
            layout: HostLayout::new("/opt/cognia"),
            master_key: MasterKeyPlacement::default_for(platform, scope, &data_dir),
            data_dir,
            port: 27890,
            public_url: Some("https://host.example".into()),
            run_as: Some("max".into()),
            home: Some(PathBuf::from("/home/max")),
            mdns: false,
            local_account_id: Some("local_acct_b".into()),
        }
    }

    /// F19: a repair reinstalls with the options the service ran with.
    #[test]
    fn an_installed_service_reads_back_its_options() {
        for platform in [ServicePlatform::Linux, ServicePlatform::MacOs] {
            let mut opts = options(platform, ServiceScope::User);
            opts.port = 28890;
            let spec = server_service_spec(&opts, platform);
            let text = match platform {
                ServicePlatform::Linux => crate::render_systemd_unit(&spec, ServiceScope::User),
                ServicePlatform::MacOs => crate::render_launchd_plist(&spec, ServiceScope::User),
            };
            let definition = crate::parse_definition(platform, &text).unwrap();
            let installed = InstalledServerService::from_definition(&definition).unwrap();
            assert_eq!(installed.data_dir, PathBuf::from("/srv/cognia"));
            assert_eq!(installed.port, 28890);
            assert_eq!(
                installed.public_url.as_deref(),
                Some("https://host.example")
            );
            assert!(!installed.mdns);
            assert_eq!(installed.local_account_id.as_deref(), Some("local_acct_b"));
            assert_eq!(installed.program, opts.layout.server_binary());
        }
        let mut definition = crate::InstalledDefinition {
            program: PathBuf::from("/x/bin/cognia-server"),
            args: vec!["serve".into(), "--port".into(), "27890".into()],
            env: BTreeMap::new(),
        };
        assert!(InstalledServerService::from_definition(&definition).is_err());
        definition.env.insert("COGNIA_DATA_DIR".into(), "/d".into());
        let installed = InstalledServerService::from_definition(&definition).unwrap();
        assert!(installed.mdns && installed.public_url.is_none());
        definition.args = vec!["serve".into(), "--port".into(), "x".into()];
        assert!(InstalledServerService::from_definition(&definition).is_err());
    }

    /// F24: a healthy answer from another process is not this Host's
    /// readiness.
    #[test]
    fn readiness_counts_only_when_this_data_dirs_server_answers() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(read_serve_marker(tmp.path()), None);
        let marker = ServeMarker {
            boot_id: "boot-a".into(),
            pid: 7,
            port: 28890,
            version: "1.5.0".into(),
        };
        write_serve_marker(tmp.path(), &marker).unwrap();
        assert_eq!(read_serve_marker(tmp.path()), Some(marker.clone()));

        let answered = || Readiness {
            answered: true,
            ready: true,
            failing: Vec::new(),
            brain_refusal: None,
            brain_parked: None,
            error: None,
            version: None,
            same_host: None,
            mode: None,
            recovery: None,
            degraded: false,
            failed_runtimes: Vec::new(),
        };
        let mut ours = answered();
        bind_readiness(&mut ours, Some(&marker), Some("boot-a"));
        assert!(ours.ready && ours.same_host == Some(true));
        assert_eq!(ours.version.as_deref(), Some("1.5.0"));

        let mut other = answered();
        bind_readiness(&mut other, Some(&marker), Some("boot-b"));
        assert!(!other.ready && other.same_host == Some(false));
        assert_eq!(other.version, None);
        assert!(other.error.unwrap().contains("28890"));

        let mut unmarked = answered();
        bind_readiness(&mut unmarked, None, Some("boot-a"));
        assert!(!unmarked.ready && unmarked.same_host.is_none());

        let mut silent = Readiness::unanswered("refused".into());
        bind_readiness(&mut silent, Some(&marker), None);
        assert_eq!(silent.error.as_deref(), Some("refused"));
    }

    #[test]
    fn layout_is_found_from_the_binary_and_reports_what_is_missing() {
        let layout = HostLayout::from_server_binary(Path::new("/opt/cognia/bin/cognia-server"))
            .expect("bin/ layout");
        assert_eq!(layout.root, PathBuf::from("/opt/cognia"));
        assert_eq!(layout.brain_entry(), PathBuf::from("/opt/cognia/brain/cli.mjs"));
        // The desktop bundle's copy lives in Contents/MacOS, which is not an install.
        assert!(HostLayout::from_server_binary(Path::new(
            "/Applications/Cognia.app/Contents/MacOS/cognia-server"
        ))
        .is_none());
        let missing = layout.missing(|path| path.ends_with("cognia-server"));
        assert_eq!(missing.len(), 3);
        assert!(missing.contains(&layout.node()));
    }

    #[test]
    fn the_service_runs_serve_from_the_install_against_the_data_dir() {
        let spec = server_service_spec(
            &options(ServicePlatform::MacOs, ServiceScope::System),
            ServicePlatform::MacOs,
        );
        assert_eq!(spec.label, SERVER_LABEL);
        assert_eq!(spec.program, PathBuf::from("/opt/cognia/bin/cognia-server"));
        assert_eq!(spec.args, vec!["serve", "--port", "27890", "--no-mdns"]);
        assert_eq!(spec.env["COGNIA_DATA_DIR"], "/srv/cognia");
        assert_eq!(spec.env["COGNIA_BRAIN_ENTRY"], "/opt/cognia/brain/cli.mjs");
        assert_eq!(
            spec.env["COGNIA_SIDECAR_SCRIPT"],
            "/opt/cognia/brain/sidecar/claude-host.mjs"
        );
        assert_eq!(spec.env["COGNIA_MASTER_KEY_FILE"], "/srv/cognia/master.key");
        assert_eq!(spec.env["COGNIA_PUBLIC_URL"], "https://host.example");
        assert_eq!(spec.env["HOME"], "/home/max");
        assert_eq!(spec.env["COGNIA_LOCAL_ACCOUNT_ID"], "local_acct_b");
        assert!(spec.env["PATH"].starts_with("/opt/cognia/node/bin:"));
        assert!(spec.credentials.is_empty());
        assert_eq!(spec.run_as.as_deref(), Some("max"));
    }

    #[test]
    fn a_linux_system_service_gets_its_key_as_a_root_only_credential() {
        let spec = server_service_spec(
            &options(ServicePlatform::Linux, ServiceScope::System),
            ServicePlatform::Linux,
        );
        assert!(!spec.env.contains_key("COGNIA_MASTER_KEY_FILE"));
        assert_eq!(
            spec.credentials,
            vec![(
                MASTER_KEY_CREDENTIAL.to_string(),
                PathBuf::from("/etc/cognia-server/master.key")
            )]
        );
        let user = MasterKeyPlacement::default_for(
            ServicePlatform::Linux,
            ServiceScope::User,
            Path::new("/d"),
        );
        assert_eq!(user, MasterKeyPlacement::File(PathBuf::from("/d/master.key")));
    }

    #[test]
    fn default_data_dir_matches_the_interactive_default() {
        assert_eq!(
            default_data_dir(ServicePlatform::MacOs, Path::new("/Users/max")),
            PathBuf::from("/Users/max/Library/Application Support/cognia-server")
        );
        assert_eq!(
            default_data_dir(ServicePlatform::Linux, Path::new("/home/max")),
            PathBuf::from("/home/max/.local/share/cognia-server")
        );
    }

    #[test]
    fn a_master_key_file_is_created_once_and_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join(MASTER_KEY_FILE_NAME);
        assert_eq!(ensure_master_key_file(&path, None).unwrap(), MasterKeyFile::Created);
        let first = std::fs::read_to_string(&path).unwrap();
        assert!(is_master_key(&first));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert_eq!(ensure_master_key_file(&path, None).unwrap(), MasterKeyFile::Existing);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), first);

        let junk = dir.path().join("junk.key");
        std::fs::write(&junk, "not a key").unwrap();
        let error = ensure_master_key_file(&junk, None).unwrap_err();
        assert!(error.contains("left untouched"));
        assert_eq!(std::fs::read_to_string(&junk).unwrap(), "not a key");
    }

    fn installer_ctx() -> crate::InstallerContext {
        crate::InstallerContext {
            home: PathBuf::from("/Users/admin"),
            uid: 0,
        }
    }

    fn account(name: &str) -> Option<AccountRecord> {
        (name == "max").then(|| AccountRecord {
            name: "max".into(),
            uid: 501,
            gid: 20,
            home: PathBuf::from("/Users/max"),
        })
    }

    fn request(scope: ServiceScope) -> InstallRequest {
        InstallRequest {
            scope,
            install_root: None,
            data_dir: None,
            port: 27890,
            public_url: None,
            run_as: None,
            mdns: true,
            local_account_id: None,
        }
    }

    fn env<'a>(
        ctx: &'a crate::InstallerContext,
        exists: &'a dyn Fn(&Path) -> bool,
        lookup: &'a dyn Fn(&str) -> Option<AccountRecord>,
        is_root: bool,
    ) -> InstallEnvironment<'a> {
        InstallEnvironment {
            platform: ServicePlatform::MacOs,
            ctx,
            is_root,
            current_exe: Some(PathBuf::from("/opt/cognia/bin/cognia-server")),
            sudo_user: Some("max".into()),
            exists,
            lookup,
        }
    }

    #[test]
    fn a_system_install_runs_as_the_sudo_user_in_their_data_dir() {
        let ctx = installer_ctx();
        let everything = |_: &Path| true;
        let resolved =
            resolve_install(&request(ServiceScope::System), &env(&ctx, &everything, &account, true))
                .unwrap();
        assert_eq!(resolved.options.run_as.as_deref(), Some("max"));
        assert_eq!(resolved.owner, Some((501, 20)));
        assert_eq!(
            resolved.options.data_dir,
            PathBuf::from("/Users/max/Library/Application Support/cognia-server")
        );
        assert_eq!(resolved.spec.env["HOME"], "/Users/max");
        // The archive is copied into the data dir's install home and run
        // through `current`, so the host can swap versions itself.
        assert_eq!(resolved.source.root, PathBuf::from("/opt/cognia"));
        let data = PathBuf::from("/Users/max/Library/Application Support/cognia-server");
        assert_eq!(resolved.options.layout.root, data.join("install/current"));
        assert_eq!(
            resolved.spec.program,
            data.join("install/current/bin/cognia-server")
        );
        assert_eq!(resolved.spec.env["COGNIA_SERVICE_MANAGED"], "1");
    }

    #[test]
    fn an_install_refuses_what_it_must_not_do() {
        let ctx = installer_ctx();
        let everything = |_: &Path| true;
        let nothing = |_: &Path| false;
        let system = request(ServiceScope::System);

        assert_eq!(
            resolve_install(&system, &env(&ctx, &everything, &account, false)),
            Err(crate::ServiceError::NotRoot)
        );
        let mut as_root = system.clone();
        as_root.run_as = Some("root".into());
        assert!(matches!(
            resolve_install(&as_root, &env(&ctx, &everything, &account, true)),
            Err(crate::ServiceError::Invalid(message)) if message.contains("must not run as root")
        ));
        let mut unknown = system.clone();
        unknown.run_as = Some("ghost".into());
        assert!(matches!(
            resolve_install(&unknown, &env(&ctx, &everything, &account, true)),
            Err(crate::ServiceError::Invalid(message)) if message.contains("no such account")
        ));
        assert!(matches!(
            resolve_install(&system, &env(&ctx, &nothing, &account, true)),
            Err(crate::ServiceError::Invalid(message)) if message.contains("not a complete host install")
        ));
        let mut desktop_copy = env(&ctx, &everything, &account, true);
        desktop_copy.current_exe =
            Some(PathBuf::from("/Applications/Cognia.app/Contents/MacOS/cognia-server"));
        assert!(matches!(
            resolve_install(&system, &desktop_copy),
            Err(crate::ServiceError::Invalid(message)) if message.contains("--install-root")
        ));
    }

    #[test]
    fn a_user_install_is_refused_under_sudo() {
        let ctx = installer_ctx();
        let everything = |_: &Path| true;
        assert!(matches!(
            resolve_install(&request(ServiceScope::User), &env(&ctx, &everything, &account, true)),
            Err(crate::ServiceError::Invalid(message)) if message.contains("without sudo")
        ));
    }

    #[test]
    fn only_new_parents_inside_the_home_are_handed_over() {
        let existing = [PathBuf::from("/home/max/.local")];
        let exists = |dir: &Path| existing.iter().any(|known| known == dir);
        assert_eq!(
            missing_dirs_below(
                Path::new("/home/max/.local/share/cognia-server"),
                Path::new("/home/max"),
                &exists
            ),
            vec![PathBuf::from("/home/max/.local/share")]
        );
        // A data dir outside the home never touches system directories.
        assert!(missing_dirs_below(Path::new("/srv/cognia"), Path::new("/home/max"), &|_| false)
            .is_empty());
    }

    #[test]
    fn a_user_install_uses_the_installing_users_home() {
        let ctx = installer_ctx();
        let everything = |_: &Path| true;
        let resolved =
            resolve_install(&request(ServiceScope::User), &env(&ctx, &everything, &account, false))
                .unwrap();
        assert_eq!(resolved.owner, None);
        assert_eq!(resolved.options.run_as, None);
        assert_eq!(
            resolved.options.data_dir,
            PathBuf::from("/Users/admin/Library/Application Support/cognia-server")
        );
    }

    #[test]
    fn installing_creates_the_data_dir_and_key_then_loads_the_definition() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::InstallerContext {
            home: dir.path().join("home"),
            uid: 501,
        };
        let everything = |_: &Path| true;
        let unpacked = dir.path().join("cognia-host-1.4.0-darwin-arm64");
        crate::test_support::write_install(&unpacked, "1.4.0", "darwin-arm64");
        let mut req = request(ServiceScope::User);
        req.data_dir = Some(dir.path().join("data"));
        req.install_root = Some(unpacked.clone());
        let io = RecordingIo::default();
        let report = install_server_service(&req, &env(&ctx, &everything, &account, false), &io)
            .unwrap();
        assert!(report.master_key_created);
        assert_eq!(report.installed_version, "1.4.0");
        let home = InstallHome::in_data_dir(&dir.path().join("data"));
        assert_eq!(home.current_version().as_deref(), Some("1.4.0"));
        assert_eq!(report.server_binary, home.current_layout().server_binary());
        assert!(report.server_binary.exists(), "the service runs the copy");
        assert!(is_master_key(&std::fs::read_to_string(&report.master_key).unwrap()));
        assert!(dir.path().join("data").join("logs").is_dir());
        assert_eq!(
            report.definition_path,
            dir.path().join("home/Library/LaunchAgents/com.cognia.server.plist")
        );
        assert!(io.ran.borrow().iter().any(|argv| argv.get(1).is_some_and(|a| a == "bootstrap")));
        // A second install keeps the key.
        let again = install_server_service(&req, &env(&ctx, &everything, &account, false), &io)
            .unwrap();
        assert!(!again.master_key_created);
    }

    #[test]
    fn the_status_report_names_what_an_installer_must_keep() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::InstallerContext {
            home: dir.path().join("home"),
            uid: 501,
        };
        let data = dir.path().join("data");
        let io = RecordingIo::default();

        let fresh = status_report(ServiceScope::User, ServicePlatform::Linux, &ctx, &io, &data);
        assert!(!fresh.installed);
        assert!(!fresh.master_key_present);
        assert_eq!(fresh.master_key_path, data.join(MASTER_KEY_FILE_NAME));
        assert_eq!(fresh.current_version, None);
        assert!(fresh.installed_versions.is_empty());
        assert_eq!(
            fresh.definition_path,
            dir.path()
                .join("home/.config/systemd/user/cognia-server.service")
        );

        let everything = |_: &Path| true;
        let unpacked = dir.path().join("cognia-host-1.4.0-linux-x64");
        crate::test_support::write_install(&unpacked, "1.4.0", "linux-x64");
        let mut req = request(ServiceScope::User);
        req.data_dir = Some(data.clone());
        req.install_root = Some(unpacked);
        let mut install_env = env(&ctx, &everything, &account, false);
        install_env.platform = ServicePlatform::Linux;
        install_server_service(&req, &install_env, &io).unwrap();

        let installed = status_report(ServiceScope::User, ServicePlatform::Linux, &ctx, &io, &data);
        assert!(installed.installed);
        assert_eq!(installed.running, Some(true));
        assert_eq!(installed.manager_error, None);
        assert!(installed.master_key_present);
        assert_eq!(installed.current_version.as_deref(), Some("1.4.0"));
        assert_eq!(installed.installed_versions, vec!["1.4.0".to_string()]);
        assert_eq!(installed.pending_update, None);
        let json = serde_json::to_value(&installed).unwrap();
        assert_eq!(json["scope"], "user");
        assert_eq!(json["masterKeyPresent"], true);
        assert_eq!(json["currentVersion"], "1.4.0");
        assert!(json["pendingUpdate"].is_null());
        // The installer reads the binary's output back into the same type.
        let mut with_readiness = installed.clone();
        with_readiness.readiness = Some(Readiness::unanswered("no answer".into()));
        let round_trip: ServerStatusReport =
            serde_json::from_value(serde_json::to_value(&with_readiness).unwrap()).unwrap();
        assert_eq!(round_trip, with_readiness);
    }

    #[test]
    fn the_string_layout_names_the_same_paths_as_the_path_layout() {
        let layout = HostLayout::new("/opt/cognia");
        assert_eq!(
            layout.server_binary(),
            Path::new("/opt/cognia").join(SERVER_BINARY_IN_INSTALL)
        );
        for platform in [ServicePlatform::Linux, ServicePlatform::MacOs] {
            assert_eq!(
                default_data_dir(platform, Path::new("/h")),
                Path::new("/h").join(data_dir_in_home(platform))
            );
        }
    }

    #[test]
    fn a_status_defaults_to_the_data_dir_install_uses() {
        let ctx = installer_ctx();
        assert_eq!(
            default_status_data_dir(ServicePlatform::Linux, &ctx),
            PathBuf::from("/Users/admin/.local/share/cognia-server")
        );
        assert_eq!(
            default_status_data_dir(ServicePlatform::MacOs, &ctx),
            PathBuf::from("/Users/admin/Library/Application Support/cognia-server")
        );
    }

    #[derive(Default)]
    struct RecordingIo {
        ran: std::cell::RefCell<Vec<Vec<String>>>,
        fail_once: std::cell::RefCell<Option<&'static str>>,
        active: std::cell::RefCell<bool>,
    }

    impl crate::ServiceIo for RecordingIo {
        fn create_dir_all(&self, path: &Path) -> std::io::Result<()> {
            std::fs::create_dir_all(path)
        }
        fn read_file(&self, path: &Path) -> std::io::Result<String> {
            std::fs::read_to_string(path)
        }
        fn write_file(&self, path: &Path, contents: &str, mode: u32) -> std::io::Result<()> {
            std::fs::create_dir_all(path.parent().unwrap())?;
            crate::write_with_mode(path, contents.as_bytes(), mode)
        }
        fn remove_file(&self, path: &Path) -> std::io::Result<()> {
            std::fs::remove_file(path)
        }
        fn exists(&self, path: &Path) -> bool {
            path.exists()
        }
        fn run(&self, argv: &[String]) -> std::io::Result<crate::CommandOutcome> {
            self.ran.borrow_mut().push(argv.to_vec());
            let has = |word: &str| argv.iter().any(|arg| arg == word);
            if has("show") {
                let active = *self.active.borrow();
                return Ok(crate::CommandOutcome {
                    success: true,
                    exit_code: Some(0),
                    stdout: if active {
                        "LoadState=loaded\nActiveState=active\nSubState=running\n".into()
                    } else {
                        "LoadState=not-found\nActiveState=inactive\nSubState=dead\n".into()
                    },
                    stderr: String::new(),
                });
            }
            if has("print") {
                let active = *self.active.borrow();
                return Ok(crate::CommandOutcome {
                    success: active,
                    exit_code: Some(if active { 0 } else { 113 }),
                    stdout: String::new(),
                    stderr: if active {
                        String::new()
                    } else {
                        "Could not find service".into()
                    },
                });
            }
            let failed = {
                let mut once = self.fail_once.borrow_mut();
                if once.is_some_and(has) {
                    *once = None;
                    true
                } else {
                    false
                }
            };
            if !failed {
                if has("restart") || has("bootstrap") {
                    *self.active.borrow_mut() = true;
                } else if has("disable") || has("bootout") {
                    *self.active.borrow_mut() = false;
                }
            }
            Ok(crate::CommandOutcome {
                success: !failed,
                exit_code: Some(if failed { 1 } else { 0 }),
                stdout: String::new(),
                stderr: if failed { "load failed".into() } else { String::new() },
            })
        }
    }

    /// Issue #2: failing to start a newly installed version during repair or
    /// upgrade restores `install/current`, the previous service definition, and
    /// the previously running service (plus the old version directory on a
    /// same-version repair).
    #[test]
    fn failed_server_service_reinstall_rolls_back_current_link_definition_and_running_service() {
        for (platform, target, fail_cmd) in [
            (ServicePlatform::MacOs, "darwin-arm64", "bootstrap"),
            (ServicePlatform::Linux, "linux-x64", "restart"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let home_dir = dir.path().join("home");
            let data = dir.path().join("data");
            let ctx = crate::InstallerContext {
                home: home_dir,
                uid: 501,
            };
            let io = RecordingIo::default();
            let everything = |_: &Path| true;
            let account = |_: &str| None;

            let v1 = dir.path().join("src-1.4.0");
            crate::test_support::write_install(&v1, "1.4.0", target);
            let mut req1 = request(ServiceScope::User);
            req1.data_dir = Some(data.clone());
            req1.install_root = Some(v1);
            let mut env1 = env(&ctx, &everything, &account, false);
            env1.platform = platform;
            let first = install_server_service(&req1, &env1, &io).unwrap();
            let old_def = std::fs::read_to_string(&first.definition_path).unwrap();
            assert!(*io.active.borrow());
            assert_eq!(
                InstallHome::in_data_dir(&data).current_version().as_deref(),
                Some("1.4.0")
            );

            // Upgrade 1.4.0 -> 1.5.0 fails on service load: `current` and the
            // old service definition must revert to 1.4.0, and the service must
            // be running again.
            let v2 = dir.path().join("src-1.5.0");
            crate::test_support::write_install(&v2, "1.5.0", target);
            let mut req2 = request(ServiceScope::User);
            req2.port = 29999;
            req2.data_dir = Some(data.clone());
            req2.install_root = Some(v2);
            *io.fail_once.borrow_mut() = Some(fail_cmd);
            let err = install_server_service(&req2, &env1, &io).unwrap_err();
            assert!(matches!(err, crate::ServiceError::Command { .. }), "{platform:?}: {err}");
            assert_eq!(
                InstallHome::in_data_dir(&data).current_version().as_deref(),
                Some("1.4.0"),
                "{platform:?}: current must roll back to 1.4.0"
            );
            assert_eq!(
                std::fs::read_to_string(&first.definition_path).unwrap(),
                old_def,
                "{platform:?}: definition must roll back"
            );
            assert!(
                *io.active.borrow(),
                "{platform:?}: previous service must be running again"
            );

            // Same-version repair failure must also restore the previous
            // `versions/1.4.0` contents rather than leaving the failed copy.
            let v1_new = dir.path().join("src-1.4.0-repair");
            crate::test_support::write_install(&v1_new, "1.4.0", target);
            std::fs::write(v1_new.join("bin/cognia-server"), "repaired 1.4.0").unwrap();
            let mut manifest = crate::install_home::HostManifest::read(&v1_new).unwrap();
            manifest.files.insert(
                "bin/cognia-server".into(),
                crate::install_home::sha256_file(&v1_new.join("bin/cognia-server")).unwrap(),
            );
            std::fs::write(
                v1_new.join(crate::install_home::MANIFEST_FILE),
                serde_json::to_vec(&manifest).unwrap(),
            )
            .unwrap();
            let mut req_repair = request(ServiceScope::User);
            req_repair.data_dir = Some(data.clone());
            req_repair.install_root = Some(v1_new);
            *io.fail_once.borrow_mut() = Some(fail_cmd);
            assert!(install_server_service(&req_repair, &env1, &io).is_err());
            assert_eq!(
                std::fs::read_to_string(
                    InstallHome::in_data_dir(&data)
                        .version_dir("1.4.0")
                        .join("bin/cognia-server")
                )
                .unwrap(),
                "server 1.4.0"
            );
            assert!(*io.active.borrow());
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_replacement_leaves_broken_pipes_ignored() {
        let error = replace_process(std::process::Command::new("/no/such/cognia-server"));
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
        // SAFETY: reads the disposition by swapping it for the same one.
        let sigpipe = unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) };
        assert_eq!(sigpipe, libc::SIG_IGN);
    }

    /// H11: a failure between resolving the install and loading the service
    /// leaves `current` and the definition as they were.
    #[cfg(unix)]
    #[test]
    fn an_unreadable_definition_stops_the_install_before_current_moves() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::InstallerContext {
            home: dir.path().join("home"),
            uid: 501,
        };
        let data = dir.path().join("data");
        let io = RecordingIo::default();
        let everything = |_: &Path| true;
        let account = |_: &str| None;
        let install = |version: &str| {
            let source = dir.path().join(format!("src-{version}"));
            crate::test_support::write_install(&source, version, "darwin-arm64");
            let mut req = request(ServiceScope::User);
            req.data_dir = Some(data.clone());
            req.install_root = Some(source);
            install_server_service(&req, &env(&ctx, &everything, &account, false), &io)
        };
        let first = install("1.4.0").unwrap();
        // Not UTF-8: it exists and cannot be read back.
        std::fs::write(&first.definition_path, [0xff, 0xfe]).unwrap();
        let error = install("1.5.0").unwrap_err();
        assert!(matches!(error, crate::ServiceError::Io { .. }), "{error}");
        let home = InstallHome::in_data_dir(&data);
        assert_eq!(home.current_version().as_deref(), Some("1.4.0"));
        assert_eq!(home.installed_versions(), vec!["1.4.0".to_string()]);
        assert_eq!(
            std::fs::read(&first.definition_path).unwrap(),
            [0xff, 0xfe]
        );
    }

    #[test]
    fn a_status_report_says_what_it_could_not_find_out() {
        struct Mute(RecordingIo);
        impl crate::ServiceIo for Mute {
            fn create_dir_all(&self, path: &Path) -> std::io::Result<()> {
                self.0.create_dir_all(path)
            }
            fn read_file(&self, path: &Path) -> std::io::Result<String> {
                self.0.read_file(path)
            }
            fn write_file(&self, path: &Path, text: &str, mode: u32) -> std::io::Result<()> {
                self.0.write_file(path, text, mode)
            }
            fn remove_file(&self, path: &Path) -> std::io::Result<()> {
                self.0.remove_file(path)
            }
            fn exists(&self, path: &Path) -> bool {
                self.0.exists(path)
            }
            fn run(&self, _: &[String]) -> std::io::Result<crate::CommandOutcome> {
                Err(std::io::Error::other("no bus"))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let ctx = crate::InstallerContext {
            home: dir.path().join("home"),
            uid: 501,
        };
        let data = dir.path().join("data");
        std::fs::create_dir_all(data.join("install")).unwrap();
        std::fs::write(data.join("install/pending-update.json"), "{\"attem").unwrap();
        let report = status_report(
            ServiceScope::User,
            ServicePlatform::Linux,
            &ctx,
            &Mute(RecordingIo::default()),
            &data,
        );
        assert_eq!(report.running, None);
        assert!(report.manager_error.unwrap().contains("no bus"));
        assert_eq!(report.pending_update, None);
        assert!(report.pending_update_error.is_some());
        // A host that predates the field still reads as what it said.
        let mut older = serde_json::to_value(status_report(
            ServiceScope::User,
            ServicePlatform::Linux,
            &ctx,
            &RecordingIo::default(),
            &data,
        ))
        .unwrap();
        older["running"] = true.into();
        let older: ServerStatusReport = serde_json::from_value(older).unwrap();
        assert_eq!(older.running, Some(true));
    }

    #[test]
    fn a_parked_brain_is_a_terminal_answer_with_its_way_out() {
        let parked = Readiness::from_readyz_json(
            false,
            &serde_json::json!({
                "checks": { "brain": false },
                "reason": "brainParked",
                "parkedReason": "safeBootFailed",
            }),
        );
        let why = parked.terminal_reason().unwrap();
        assert!(why.contains("safeBootFailed") && why.contains("restart-brain"), "{why}");
        assert!(parked.describe().contains(why));
        let starting =
            Readiness::from_readyz_json(false, &serde_json::json!({ "checks": { "brain": false } }));
        assert_eq!(starting.terminal_reason(), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_version_on_trial_runs_its_own_brain_sidecar_and_node() {
        let dir = tempfile::tempdir().unwrap();
        let home = InstallHome::in_data_dir(dir.path());
        for version in ["1.4.0", "1.5.0"] {
            crate::test_support::write_install(&home.version_dir(version), version, "linux-x64");
        }
        home.point_current_at("1.4.0").unwrap();
        let mut opts = options(ServicePlatform::Linux, ServiceScope::User);
        opts.layout = home.current_layout();
        let definition = server_service_spec(&opts, ServicePlatform::Linux).env;
        let from = HostLayout::new(home.version_dir("1.4.0"));
        let to = HostLayout::new(home.version_dir("1.5.0"));
        let changed: BTreeMap<_, _> =
            version_env(&from, &to, |name| definition.get(name).map(OsString::from))
                .into_iter()
                .collect();
        assert_eq!(changed[BRAIN_ENTRY_ENV], to.brain_entry().into_os_string());
        assert_eq!(changed[SIDECAR_SCRIPT_ENV], to.sidecar_script().into_os_string());
        let path: Vec<_> = std::env::split_paths(&changed["PATH"]).collect();
        assert_eq!(path[0], to.node_bin_dir());
        assert!(path.contains(&PathBuf::from("/usr/bin")));
        // Values the operator pointed elsewhere stay.
        let own = version_env(&from, &to, |name| {
            (name != "PATH").then(|| OsString::from("/opt/mine/cli.mjs"))
        });
        assert!(own.is_empty(), "{own:?}");
    }

    #[test]
    fn readiness_round_trips_safe_mode_and_held_replays() {
        let safe = Readiness {
            answered: true,
            ready: true,
            failing: Vec::new(),
            brain_refusal: None,
            brain_parked: None,
            error: None,
            version: Some("1.5.0".into()),
            same_host: Some(true),
            mode: Some("safe".into()),
            recovery: Some(ReadinessRecovery {
                mode: "safe".into(),
                reason: Some("crashLoop".into()),
                user_plugins_skipped: true,
                skipped_plugins: vec!["plug-a".into()],
                held_plugins: Some(1),
                replays_held: true,
                held_replays: Some(3),
            }),
            degraded: true,
            failed_runtimes: vec!["bots".into()],
        };
        assert!(safe.is_restricted_mode());
        assert!(safe.replays_held());
        assert_eq!(safe.held_replays(), Some(3));
        assert!(safe.is_degraded());
        let notes = safe.degraded_notes();
        assert!(notes.iter().any(|n| n == "safe mode"));
        assert!(notes.iter().any(|n| n == "replays held: 3"));
        assert!(notes.iter().any(|n| n.contains("user plugins skipped")));
        assert!(notes.iter().any(|n| n == "failed runtimes: bots"));
        let round_trip: Readiness =
            serde_json::from_value(serde_json::to_value(&safe).unwrap()).unwrap();
        assert_eq!(round_trip, safe);
        // Legacy payloads without the new fields still deserialize cleanly.
        let legacy: Readiness = serde_json::from_value(serde_json::json!({
            "answered": true,
            "ready": true
        }))
        .unwrap();
        assert!(!legacy.is_degraded());

        // Projecting `/readyz` JSON directly preserves mode, recovery & held
        // replays in both data and the CLI text description.
        let projected = Readiness::from_readyz_json(
            true,
            &serde_json::json!({
                "status": "ready",
                "checks": { "brain": true, "storage": true },
                "mode": "safe",
                "recovery": {
                    "mode": "safe",
                    "reason": "crashLoop",
                    "userPluginsSkipped": true,
                    "skippedPlugins": ["plug-a"],
                    "heldPlugins": 1,
                    "replaysHeld": true,
                    "heldReplays": 4
                }
            }),
        );
        assert!(projected.ready);
        assert_eq!(projected.mode.as_deref(), Some("safe"));
        assert!(projected.replays_held());
        assert_eq!(projected.held_replays(), Some(4));
        let text = projected.describe();
        assert!(text.starts_with("ready ("), "{text}");
        assert!(text.contains("safe mode"), "{text}");
        assert!(text.contains("replays held: 4"), "{text}");
        assert!(text.contains("user plugins skipped (1 held)"), "{text}");
        let normal = Readiness::from_readyz_json(
            true,
            &serde_json::json!({ "status": "ready", "checks": { "brain": true }, "mode": "normal" }),
        );
        assert_eq!(normal.describe(), "ready");
    }

    #[cfg(unix)]
    #[test]
    fn the_current_account_can_be_looked_up() {
        let name = std::env::var("USER").unwrap_or_default();
        if name.is_empty() {
            return;
        }
        let record = lookup_account(&name).expect("current user resolves");
        assert_eq!(record.uid, unsafe { libc::geteuid() });
        assert!(lookup_account("no-such-cognia-account-xyz").is_none());
    }
}
