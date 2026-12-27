//! Persistent processes of plugins (ADR-0277): what a plugin declared, whether
//! it may start it, and what the user agreed to.
//!
//! The process itself belongs to `cognia_jobs::persistent`, which knows nothing
//! about plugins. This module turns a declaration into a start and refuses what
//! the declaration does not cover: the renderer resolves parameters and finds
//! programs, but ports, checks, exposure and limits always come from the
//! declaration that the Host mirrored at load.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use cognia_jobs::persistent::{
    Exposure, InstanceKey, OutputQuery, PersistentError, PersistentProcesses, PortBlock,
    PortRequest, ProcessOutput, ProcessReason, ProcessRecord, ProcessRefusal, ProcessRules,
    ProcessScope, ProcessState, ReadyCheck, StartPlan, Stdin, StopSignal, Template,
    MAX_WRITE_BYTES,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{PluginError, PluginRuntimeState, Result};

pub const PERMISSION: &str = "process:persistent";

const MAX_DECLARATIONS: usize = 16;
const MAX_PORTS: usize = 4;
const MAX_ARGS: usize = 256;
const MAX_KEY_CHARS: usize = 200;
/// The parameter values of one start, as JSON.
const MAX_OPTIONS_BYTES: usize = 64 * 1024;
const DEFAULT_START_TIMEOUT_MS: u64 = 60_000;
const MAX_START_TIMEOUT_MS: u64 = 300_000;
const DEFAULT_STOP_TIMEOUT_MS: u64 = 3_000;
const MAX_STOP_TIMEOUT_MS: u64 = 10_000;
/// Ports below this need rights that the Host does not have.
const FIRST_USER_PORT: u16 = 1024;
/// Host variables that every program may need. Anything else is declared in
/// `passEnv`, so that the user can see it.
const BASE_ENV: [&str; 9] = [
    "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
];

/// Where the program comes from. Never templated.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum ProgramRef {
    /// A name from `requires.binaries`.
    Requires { name: String },
    #[serde(rename_all = "camelCase")]
    PluginDir { rel_path: String },
    /// The first of these files that exists in the start directory.
    #[serde(rename_all = "camelCase")]
    Workspace { rel_paths: Vec<String> },
    /// A module in the plugin's own Python environment.
    PluginPython { module: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(untagged)]
enum DeclaredEnv {
    Text(String),
    Port { port: String },
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DeclaredStop {
    signal: StopSignal,
    timeout_ms: Option<u64>,
}

/// The parts of `manifest.persistentProcesses[]` that this Host enforces.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Declaration {
    id: String,
    label: String,
    scope: ProcessScope,
    program: ProgramRef,
    #[serde(default)]
    ports: Vec<PortRequest>,
    #[serde(default)]
    exposure: Exposure,
    #[serde(default)]
    env: BTreeMap<String, DeclaredEnv>,
    #[serde(default)]
    pass_env: Vec<String>,
    ready: ReadyCheck,
    #[serde(default)]
    start_timeout_ms: Option<u64>,
    #[serde(default)]
    stop: DeclaredStop,
    #[serde(default)]
    stdin: Stdin,
}

/// A declaration as mirrored from the manifest.
#[derive(Debug, Clone)]
pub struct MirroredDeclaration {
    declaration: Declaration,
    /// Names the whole content, also what this Host does not read itself: an
    /// argument that changed needs a new agreement.
    digest: String,
}

/// One argument or variable of a start.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(untagged)]
pub enum StartToken {
    Text {
        text: String,
    },
    Port {
        port: String,
        #[serde(default)]
        prefix: String,
    },
}

impl From<StartToken> for Template {
    fn from(token: StartToken) -> Self {
        match token {
            StartToken::Text { text } => Self::Text(text),
            StartToken::Port { port, prefix } => Self::Port { name: port, prefix },
        }
    }
}

/// A start with its parameters already placed into the arguments.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StartRequest {
    pub declaration_id: String,
    /// The workspace root. Only for the scope `workspace`.
    pub root: Option<String>,
    /// Start directory inside the root.
    pub directory: Option<String>,
    pub key: String,
    /// The path that the renderer found for a `requires` program.
    pub program: Option<String>,
    pub args: Vec<StartToken>,
    /// Values for declared variables whose text had to be bound first.
    pub env: BTreeMap<String, String>,
    /// Names the parameter values.
    pub options_digest: String,
    /// The start directory and the parameter values as they were given. Kept
    /// with the instance, so that the user can repeat the start later on.
    pub options: Option<Value>,
    /// The user saw the warning about network exposure for this start.
    pub network_acknowledged: bool,
}

/// What a start would need from the user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalState {
    pub approved: bool,
    pub root: String,
    pub exposure: Exposure,
}

/// One agreement of the user, for the plugin's page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GivenApproval {
    /// `None` when the declaration has changed since. The next start asks again.
    pub declaration_id: Option<String>,
    pub root: String,
    /// Milliseconds since the Unix epoch.
    pub approved_at: i64,
}

/// The error of every command here: a reason that the interface translates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProcessCommandError {
    pub reason: Option<ProcessReason>,
    pub detail: String,
}

impl From<ProcessRefusal> for ProcessCommandError {
    fn from(refusal: ProcessRefusal) -> Self {
        Self {
            reason: Some(refusal.reason),
            detail: refusal.detail,
        }
    }
}

impl From<PersistentError> for ProcessCommandError {
    fn from(error: PersistentError) -> Self {
        match error {
            PersistentError::Refused(refusal) => refusal.into(),
            other => Self {
                reason: None,
                detail: other.to_string(),
            },
        }
    }
}

impl From<PluginError> for ProcessCommandError {
    fn from(error: PluginError) -> Self {
        Self {
            reason: None,
            detail: error.to_string(),
        }
    }
}

type CommandResult<T> = std::result::Result<T, ProcessCommandError>;

fn refuse<T>(reason: ProcessReason, detail: impl Into<String>) -> CommandResult<T> {
    Err(ProcessRefusal::new(reason, detail).into())
}

fn processes() -> CommandResult<Arc<PersistentProcesses>> {
    match cognia_jobs::host::persistent() {
        Some(processes) if PersistentProcesses::supported() => Ok(processes),
        _ => refuse(
            ProcessReason::NotSupported,
            "persistent processes are not available on this system",
        ),
    }
}

// ---------------------------------------------------------------------------
// Declarations
// ---------------------------------------------------------------------------

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn valid_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !matches!(name, "PORT" | "COGNIA_PORT" | "COGNIA_PORT_COUNT")
}

impl Declaration {
    fn check(&self) -> std::result::Result<(), String> {
        if !valid_name(&self.id) {
            return Err("the id is not usable".into());
        }
        if self.ports.len() > MAX_PORTS {
            return Err(format!("at most {MAX_PORTS} ports are allowed"));
        }
        let mut names = BTreeSet::new();
        for port in &self.ports {
            if !valid_name(&port.name) || !names.insert(port.name.as_str()) {
                return Err(format!("the port name {:?} is not usable", port.name));
            }
            if port.preferred.is_some() && port.fixed.is_some() {
                return Err(format!("port {} is both preferred and fixed", port.name));
            }
            if [port.preferred, port.fixed]
                .into_iter()
                .flatten()
                .any(|number| number < FIRST_USER_PORT)
            {
                return Err(format!("port {} is below {FIRST_USER_PORT}", port.name));
            }
        }
        if self.ready.port().is_some_and(|name| !names.contains(name)) {
            return Err("the ready check names a port that is not declared".into());
        }
        match &self.ready {
            ReadyCheck::Http { path, .. } if !path.starts_with('/') => {
                return Err("the ready path does not start with /".into());
            }
            ReadyCheck::Output { pattern } if pattern.is_empty() || pattern.len() > 500 => {
                return Err("the ready pattern is empty or too long".into());
            }
            _ => {}
        }
        for (name, value) in &self.env {
            if !valid_env_name(name) {
                return Err(format!("the variable {name:?} cannot be set"));
            }
            if matches!(value, DeclaredEnv::Port { port } if !names.contains(port.as_str())) {
                return Err(format!("the variable {name} names an undeclared port"));
            }
        }
        if let Some(name) = self.pass_env.iter().find(|name| !valid_env_name(name)) {
            return Err(format!("the variable {name:?} cannot be passed on"));
        }
        if matches!(&self.program, ProgramRef::Workspace { .. }) && self.scope == ProcessScope::App
        {
            return Err("a program from the workspace needs the scope workspace".into());
        }
        Ok(())
    }

    fn rules(&self) -> ProcessRules {
        ProcessRules {
            ready: self.ready.clone(),
            exposure: self.exposure,
            start_timeout_ms: self
                .start_timeout_ms
                .unwrap_or(DEFAULT_START_TIMEOUT_MS)
                .clamp(1_000, MAX_START_TIMEOUT_MS),
            stop_signal: self.stop.signal,
            stop_timeout_ms: self
                .stop
                .timeout_ms
                .unwrap_or(DEFAULT_STOP_TIMEOUT_MS)
                .min(MAX_STOP_TIMEOUT_MS),
            stdin: self.stdin,
        }
    }
}

fn digest(value: &Value) -> Result<String> {
    let bytes = cognia_canonical_json::canonical_bytes(value)
        .map_err(|error| PluginError::InvalidManifest(error.to_string()))?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

fn mirror(declarations: Vec<Value>) -> Result<BTreeMap<String, MirroredDeclaration>> {
    if declarations.len() > MAX_DECLARATIONS {
        return Err(PluginError::InvalidManifest(format!(
            "at most {MAX_DECLARATIONS} persistentProcesses are allowed"
        )));
    }
    let mut mirrored = BTreeMap::new();
    for value in declarations {
        let digest = digest(&value)?;
        let declaration: Declaration = serde_json::from_value(value).map_err(|error| {
            PluginError::InvalidManifest(format!("persistentProcesses: {error}"))
        })?;
        declaration.check().map_err(|error| {
            PluginError::InvalidManifest(format!("persistentProcesses {}: {error}", declaration.id))
        })?;
        let id = declaration.id.clone();
        if mirrored
            .insert(
                id.clone(),
                MirroredDeclaration {
                    declaration,
                    digest,
                },
            )
            .is_some()
        {
            return Err(PluginError::InvalidManifest(format!(
                "persistentProcesses: {id} is declared twice"
            )));
        }
    }
    Ok(mirrored)
}

/// Take over the declarations of a plugin that was loaded. Its processes from
/// before go on when their declaration is still the same, and end otherwise.
pub async fn declare(
    state: &PluginRuntimeState,
    plugin_id: &str,
    declarations: Vec<Value>,
) -> CommandResult<Vec<ProcessRecord>> {
    let mirrored = mirror(declarations)?;
    let digests: BTreeMap<String, String> = mirrored
        .iter()
        .map(|(id, declaration)| (id.clone(), declaration.digest.clone()))
        .collect();
    state
        .persistent_declarations
        .write()
        .insert(plugin_id.to_string(), mirrored);
    // Without processes there is nothing to go on. Declaring them is no error on
    // a system that cannot run them: the plugin may do more than that.
    let (Ok(processes), Ok(account)) = (processes(), state.active_account_id()) else {
        return Ok(Vec::new());
    };
    let of_plugin = |record: &ProcessRecord| {
        record.key.owner_id == plugin_id && record.key.account_id == account
    };
    let same = |record: &ProcessRecord| {
        digests.get(&record.key.declaration_id) == Some(&record.declaration_digest)
    };
    if state.has_permission(plugin_id, PERMISSION) {
        processes.confirm(|record| of_plugin(record) && same(record));
        processes
            .stop_where(Some(ProcessReason::OwnerRemoved), |record| {
                of_plugin(record) && !same(record)
            })
            .await;
        watch_expiry(state, plugin_id);
    } else {
        processes
            .stop_where(Some(ProcessReason::PermissionDenied), of_plugin)
            .await;
    }
    Ok(processes.list().into_iter().filter(of_plugin).collect())
}

fn declared(
    state: &PluginRuntimeState,
    plugin_id: &str,
    declaration_id: &str,
) -> CommandResult<MirroredDeclaration> {
    state
        .persistent_declarations
        .read()
        .get(plugin_id)
        .and_then(|declarations| declarations.get(declaration_id))
        .cloned()
        .ok_or_else(|| {
            PluginError::InvalidArgument(format!(
                "{plugin_id} declares no persistent process {declaration_id:?}"
            ))
            .into()
        })
}

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

struct Place {
    root: PathBuf,
    cwd: PathBuf,
}

/// The directory that the scope stands for, and the one to start in.
fn place(
    state: &PluginRuntimeState,
    plugin_id: &str,
    declaration: &Declaration,
    root: Option<&str>,
    directory: Option<&str>,
) -> CommandResult<Place> {
    match declaration.scope {
        ProcessScope::App => {
            // Below the plugin's data, so that a backup or an uninstall that
            // handles the plugin's data handles this too.
            let root = crate::plugin_data::data_dir(state, plugin_id)?
                .join("processes")
                .join(&declaration.id);
            std::fs::create_dir_all(&root).map_err(PluginError::from)?;
            let root = root.canonicalize().map_err(PluginError::from)?;
            Ok(Place {
                cwd: root.clone(),
                root,
            })
        }
        ProcessScope::Workspace => {
            let Some(root) = root.filter(|root| Path::new(root).is_absolute()) else {
                return refuse(
                    ProcessReason::DirectoryOutsideWorkspace,
                    "the start names no workspace",
                );
            };
            let Ok(root) = Path::new(root).canonicalize() else {
                return refuse(
                    ProcessReason::DirectoryOutsideWorkspace,
                    format!("{root} does not exist"),
                );
            };
            let cwd = match directory.filter(|directory| !directory.is_empty()) {
                Some(directory) => root.join(directory).canonicalize().ok(),
                None => Some(root.clone()),
            };
            match cwd.filter(|cwd| cwd.starts_with(&root) && cwd.is_dir()) {
                Some(cwd) => Ok(Place { root, cwd }),
                None => refuse(
                    ProcessReason::DirectoryOutsideWorkspace,
                    format!(
                        "{} is no directory inside {}",
                        directory.unwrap_or_default(),
                        root.display()
                    ),
                ),
            }
        }
    }
}

fn install_dir(state: &PluginRuntimeState, plugin_id: &str) -> PathBuf {
    state
        .plugins
        .read()
        .get(plugin_id)
        .map(|record| PathBuf::from(&record.snapshot.install_path))
        .unwrap_or_else(|| state.plugin_dir(plugin_id))
}

/// The program, and the arguments that belong to it.
fn program(
    state: &PluginRuntimeState,
    plugin_id: &str,
    declaration: &Declaration,
    place: &Place,
    found: Option<&str>,
    python: Option<Vec<String>>,
) -> CommandResult<(String, Vec<String>)> {
    let missing = |detail: String| refuse(ProcessReason::ProgramNotFound, detail);
    match &declaration.program {
        ProgramRef::Requires { name } => {
            // The renderer looked it up and checked its version. Only a path
            // that ends in the declared name can be the answer.
            let path = found.map(Path::new).filter(|path| path.is_absolute());
            let is_named = path
                .and_then(Path::file_stem)
                .is_some_and(|stem| stem.eq_ignore_ascii_case(name.as_str()));
            match path {
                Some(path) if is_named && path.is_file() => {
                    Ok((path.to_string_lossy().into_owned(), Vec::new()))
                }
                _ => missing(format!("{name} was not found")),
            }
        }
        ProgramRef::PluginDir { rel_path } => {
            let install = install_dir(state, plugin_id);
            match crate::contained_path::resolve_existing_plugin_file(&install, rel_path) {
                Ok(path) => Ok((path.to_string_lossy().into_owned(), Vec::new())),
                Err(error) => missing(error),
            }
        }
        ProgramRef::Workspace { rel_paths } => {
            for relative in rel_paths {
                let path = place.cwd.join(relative);
                let Ok(real) = path.canonicalize() else {
                    continue;
                };
                // A link may lead anywhere. What runs must be in the workspace.
                if !real.starts_with(&place.root) {
                    return refuse(
                        ProcessReason::DirectoryOutsideWorkspace,
                        format!("{relative} leads to {}", real.display()),
                    );
                }
                if real.is_file() {
                    // Not the real path: package managers link commands to
                    // files that find their parts by the name they are run as.
                    return Ok((path.to_string_lossy().into_owned(), Vec::new()));
                }
            }
            missing(format!(
                "none of {} exists in {}",
                rel_paths.join(", "),
                place.cwd.display()
            ))
        }
        ProgramRef::PluginPython { module } => {
            let mut argv = python.unwrap_or_default().into_iter();
            let Some(interpreter) = argv.next() else {
                return missing("the plugin has no Python environment yet".into());
            };
            let mut args: Vec<String> = argv.collect();
            args.extend(["-m".to_string(), module.clone()]);
            Ok((interpreter, args))
        }
    }
}

fn environment(
    declaration: &Declaration,
    bound: &BTreeMap<String, String>,
    workspace: Option<&BTreeMap<String, String>>,
    host: impl Fn(&str) -> Option<String>,
) -> BTreeMap<String, Template> {
    let mut env = BTreeMap::new();
    let path = host("PATH").unwrap_or_default();
    env.insert(
        "PATH".to_string(),
        Template::Text(cognia_terminal::path_scan::augmented_user_path(&path)),
    );
    for name in BASE_ENV
        .into_iter()
        .chain(declaration.pass_env.iter().map(String::as_str))
    {
        if let Some(value) = host(name) {
            env.insert(name.to_string(), Template::Text(value));
        }
    }
    for (name, value) in &declaration.env {
        let value = match value {
            DeclaredEnv::Text(text) => {
                Template::Text(bound.get(name).cloned().unwrap_or_else(|| text.clone()))
            }
            DeclaredEnv::Port { port } => Template::Port {
                name: port.clone(),
                prefix: String::new(),
            },
        };
        env.insert(name.clone(), value);
    }
    for (name, value) in workspace.into_iter().flatten() {
        env.insert(name.clone(), Template::Text(value.clone()));
    }
    env
}

/// The leased ports of `root` (ADR-0229). None without a lease, for example for
/// a plugin's own directory: the process then gets any free port and keeps it.
async fn workspace_env(root: &Path) -> CommandResult<Option<BTreeMap<String, String>>> {
    cognia_core::workspace_env::resolve_workspace_env_async(
        cognia_core::workspace_env::WorkspaceEnvQuery {
            cwd: root.to_path_buf(),
            workspace_id: None,
            namespace: cognia_core::workspace_env::HOST_LOOPBACK_NAMESPACE.into(),
        },
    )
    .await
    .map_err(|detail| ProcessCommandError {
        reason: Some(ProcessReason::PortsExhausted),
        detail,
    })
}

fn port_block(env: Option<&BTreeMap<String, String>>) -> Option<PortBlock> {
    let number = |name: &str| env?.get(name)?.parse::<u16>().ok();
    Some(PortBlock {
        first: number("COGNIA_PORT")?,
        count: number("COGNIA_PORT_COUNT")?,
    })
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Whether the user has already agreed to this declaration in this place.
pub fn approval(
    state: &PluginRuntimeState,
    plugin_id: &str,
    declaration_id: &str,
    root: Option<&str>,
) -> CommandResult<ApprovalState> {
    let processes = processes()?;
    let account = state.active_account_id()?;
    let mirrored = declared(state, plugin_id, declaration_id)?;
    let place = place(state, plugin_id, &mirrored.declaration, root, None)?;
    let root = place.root.to_string_lossy().into_owned();
    let approved = processes
        .store()
        .process_approved(&account, plugin_id, &mirrored.digest, &root)
        .map_err(PersistentError::from)?;
    Ok(ApprovalState {
        approved,
        root,
        exposure: mirrored.declaration.exposure,
    })
}

/// Record the user's agreement. Called by the dialog, never by a plugin.
pub fn approve(
    state: &PluginRuntimeState,
    plugin_id: &str,
    declaration_id: &str,
    root: Option<&str>,
) -> CommandResult<()> {
    let processes = processes()?;
    let account = state.active_account_id()?;
    let mirrored = declared(state, plugin_id, declaration_id)?;
    let place = place(state, plugin_id, &mirrored.declaration, root, None)?;
    processes
        .store()
        .approve_process(
            &account,
            plugin_id,
            &mirrored.digest,
            &place.root.to_string_lossy(),
            cognia_jobs::types::now_ms(),
        )
        .map_err(PersistentError::from)?;
    Ok(())
}

/// What the user has agreed to for this plugin.
pub fn approvals(state: &PluginRuntimeState, plugin_id: &str) -> CommandResult<Vec<GivenApproval>> {
    let processes = processes()?;
    approvals_in(&processes, state, plugin_id)
}

fn approvals_in(
    processes: &PersistentProcesses,
    state: &PluginRuntimeState,
    plugin_id: &str,
) -> CommandResult<Vec<GivenApproval>> {
    let account = state.active_account_id()?;
    let given = processes
        .store()
        .list_process_approvals(&account, plugin_id)
        .map_err(PersistentError::from)?;
    let declarations = state.persistent_declarations.read();
    let declared = declarations.get(plugin_id);
    Ok(given
        .into_iter()
        .map(|approval| GivenApproval {
            declaration_id: declared.and_then(|declared| {
                declared
                    .iter()
                    .find(|(_, mirrored)| mirrored.digest == approval.declaration_digest)
                    .map(|(id, _)| id.clone())
            }),
            root: approval.root,
            approved_at: approval.approved_at,
        })
        .collect())
}

/// Start a declared process. `python` is the interpreter of the plugin's own
/// environment, when it has one.
pub async fn start(
    state: &PluginRuntimeState,
    plugin_id: &str,
    request: StartRequest,
    python: Option<Vec<String>>,
) -> CommandResult<ProcessRecord> {
    let processes = processes()?;
    start_with(&processes, state, plugin_id, request, python).await
}

async fn start_with(
    processes: &Arc<PersistentProcesses>,
    state: &PluginRuntimeState,
    plugin_id: &str,
    request: StartRequest,
    python: Option<Vec<String>>,
) -> CommandResult<ProcessRecord> {
    let account = state.active_account_id()?;
    let denied = || {
        refuse(
            ProcessReason::PermissionDenied,
            format!("{plugin_id} does not hold {PERMISSION}"),
        )
    };
    if !state.has_permission(plugin_id, PERMISSION) {
        return denied();
    }
    let MirroredDeclaration {
        declaration,
        digest,
    } = declared(state, plugin_id, &request.declaration_id)?;
    if request.key.chars().count() > MAX_KEY_CHARS
        || request.args.len() > MAX_ARGS
        || request
            .options
            .as_ref()
            .is_some_and(|options| options.to_string().len() > MAX_OPTIONS_BYTES)
    {
        return Err(PluginError::InvalidArgument("the start has too many values".into()).into());
    }
    if let Some(name) = request.args.iter().find_map(|token| match token {
        StartToken::Port { port, .. }
            if !declaration
                .ports
                .iter()
                .any(|declared| &declared.name == port) =>
        {
            Some(port)
        }
        _ => None,
    }) {
        return Err(
            PluginError::InvalidArgument(format!("the port {name} is not declared")).into(),
        );
    }
    let place = place(
        state,
        plugin_id,
        &declaration,
        request.root.as_deref(),
        request.directory.as_deref(),
    )?;
    let root = place.root.to_string_lossy().into_owned();
    let approved = processes
        .store()
        .process_approved(&account, plugin_id, &digest, &root)
        .map_err(PersistentError::from)?;
    if !approved || (declaration.exposure == Exposure::Network && !request.network_acknowledged) {
        return refuse(
            ProcessReason::ApprovalDeclined,
            "the user has not agreed to this start",
        );
    }
    let (program, mut own_args) = program(
        state,
        plugin_id,
        &declaration,
        &place,
        request.program.as_deref(),
        python,
    )?;
    let workspace = workspace_env(&place.root).await?;
    let mut args: Vec<Template> = own_args.drain(..).map(Template::Text).collect();
    args.extend(request.args.into_iter().map(Template::from));
    let mut env = environment(&declaration, &request.env, workspace.as_ref(), |name| {
        std::env::var(name).ok()
    });
    if matches!(declaration.program, ProgramRef::PluginPython { .. }) {
        // The process starts in the workspace, and its module is in the plugin.
        env.entry("PYTHONPATH".into()).or_insert_with(|| {
            Template::Text(install_dir(state, plugin_id).to_string_lossy().into_owned())
        });
    }
    let plan = StartPlan {
        key: InstanceKey {
            account_id: account,
            owner_id: plugin_id.to_string(),
            declaration_id: declaration.id.clone(),
            scope: declaration.scope,
            root,
            key: request.key,
        },
        label: declaration.label.clone(),
        declaration_digest: digest,
        options_digest: request.options_digest,
        options: request.options,
        program,
        args,
        cwd: place.cwd,
        env,
        ports: declaration.ports.clone(),
        port_block: port_block(workspace.as_ref()),
        rules: declaration.rules(),
    };
    let record = processes.start(plan).await?;
    // The grant could not be held while the process started. A revocation in
    // between found nothing to stop.
    if record.state.is_live() && !state.has_permission(plugin_id, PERMISSION) {
        processes
            .stop(&record.instance_id, Some(ProcessReason::PermissionDenied))
            .await?;
        return denied();
    }
    watch_expiry(state, plugin_id);
    Ok(record)
}

/// The instances of the active account. `plugin_id` limits them to a plugin.
pub fn list(state: &PluginRuntimeState, plugin_id: Option<&str>) -> Vec<ProcessRecord> {
    let (Ok(processes), Ok(account)) = (processes(), state.active_account_id()) else {
        return Vec::new();
    };
    processes
        .list()
        .into_iter()
        .filter(|record| {
            record.key.account_id == account
                && plugin_id.is_none_or(|plugin| record.key.owner_id == plugin)
        })
        .collect()
}

/// An instance that the caller may see. Another plugin's is as good as missing.
fn visible(
    state: &PluginRuntimeState,
    plugin_id: Option<&str>,
    instance_id: &str,
) -> CommandResult<ProcessRecord> {
    list(state, plugin_id)
        .into_iter()
        .find(|record| record.instance_id == instance_id)
        .ok_or_else(|| PersistentError::NotFound(instance_id.into()).into())
}

pub async fn stop(
    state: &PluginRuntimeState,
    plugin_id: Option<&str>,
    instance_id: &str,
) -> CommandResult<ProcessRecord> {
    visible(state, plugin_id, instance_id)?;
    Ok(processes()?.stop(instance_id, None).await?)
}

pub async fn read_output(
    state: &PluginRuntimeState,
    plugin_id: Option<&str>,
    instance_id: &str,
    query: OutputQuery,
) -> CommandResult<ProcessOutput> {
    visible(state, plugin_id, instance_id)?;
    Ok(processes()?.read_output(instance_id, query).await?)
}

/// Write to a process of the plugin. Nobody else may: what the process expects
/// is between the two.
pub async fn write_input(
    state: &PluginRuntimeState,
    plugin_id: &str,
    instance_id: &str,
    text: &str,
    end: bool,
) -> CommandResult<()> {
    if text.len() > MAX_WRITE_BYTES {
        return Err(PluginError::InvalidArgument(format!(
            "one write takes at most {} KiB",
            MAX_WRITE_BYTES / 1024
        ))
        .into());
    }
    visible(state, Some(plugin_id), instance_id)?;
    Ok(processes()?.write_input(instance_id, text, end).await?)
}

// ---------------------------------------------------------------------------
// Release
// ---------------------------------------------------------------------------

/// The plugin was disabled, updated or removed. `forget` also drops what is
/// kept of it: its rows, their output and the user's agreements.
pub async fn release_plugin(state: &PluginRuntimeState, plugin_id: &str, forget: bool) {
    state.persistent_declarations.write().remove(plugin_id);
    let Ok(processes) = processes() else { return };
    processes
        .stop_where(Some(ProcessReason::OwnerRemoved), |record| {
            record.key.owner_id == plugin_id
        })
        .await;
    if forget {
        processes.forget_where(|record| record.key.owner_id == plugin_id);
        if let Err(error) = processes
            .store()
            .revoke_process_approvals(None, Some(plugin_id), None)
        {
            log::warn!("persistent processes: agreements of {plugin_id} stay: {error}");
        }
    }
}

/// The account was locked, signed out or switched. Processes that wait for the
/// first unlock after a restart are left to their deadline.
pub(crate) async fn release_accounts() {
    let Ok(processes) = processes() else { return };
    processes
        .stop_where(Some(ProcessReason::OwnerRemoved), |record| {
            record.released_until.is_none()
        })
        .await;
}

/// The grant was taken back.
pub(crate) fn release_grant(plugin_id: &str) {
    let (Ok(processes), Ok(runtime)) = (processes(), tokio::runtime::Handle::try_current()) else {
        return;
    };
    let plugin_id = plugin_id.to_string();
    runtime.spawn(async move {
        processes
            .stop_where(Some(ProcessReason::PermissionDenied), |record| {
                record.key.owner_id == plugin_id
            })
            .await;
    });
}

/// Stop the plugin's processes when its grant runs out. A grant without an end
/// needs no timer, and one that was renewed meanwhile is asked again.
pub(crate) fn watch_expiry(state: &PluginRuntimeState, plugin_id: &str) {
    let Some(expires_at) = state
        .permissions
        .read()
        .get(plugin_id)
        .and_then(|grants| {
            grants
                .iter()
                .find(|grant| grant.permission == PERMISSION)
                .and_then(|grant| grant.expires_at.clone())
        })
        .and_then(|raw| chrono::DateTime::parse_from_rfc3339(&raw).ok())
    else {
        return;
    };
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let state = state.clone();
    let plugin_id = plugin_id.to_string();
    runtime.spawn(async move {
        let left = expires_at.signed_duration_since(chrono::Utc::now());
        // One second more, because a grant that ends now still counts.
        tokio::time::sleep(left.to_std().unwrap_or_default() + std::time::Duration::from_secs(1))
            .await;
        if !state.has_permission(&plugin_id, PERMISSION) {
            release_grant(&plugin_id);
        }
    });
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/// Access of a plugin to a port of its own process, from
/// `manifest.networkAccess.processes`. The port is only known at run time, so
/// an ordinary rule cannot name it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessAccessRule {
    /// The id of the declaration.
    pub process: String,
    /// The name of its port.
    pub port: String,
    pub methods: Vec<String>,
    pub paths: Vec<String>,
}

impl ProcessAccessRule {
    /// Whether the rule names this port of one of `records`, which are the
    /// instances of the plugin that asks. Only a process that has been ready
    /// counts: before that, nobody has shown that the port is its own.
    fn reaches(&self, records: &[ProcessRecord], port: u16) -> bool {
        records.iter().any(|record| {
            record.key.declaration_id == self.process
                && matches!(record.state, ProcessState::Ready | ProcessState::Unhealthy)
                && record.ports.get(&self.port) == Some(&port)
        })
    }

    fn admits(&self, method: &str, path: &str) -> bool {
        self.methods
            .iter()
            .any(|candidate| candidate.trim().eq_ignore_ascii_case(method))
            && self
                .paths
                .iter()
                .any(|pattern| crate::wildcard_path_matches(path, pattern))
    }
}

fn any_rule(
    state: &PluginRuntimeState,
    plugin_id: &str,
    url: &url::Url,
    admits: impl Fn(&ProcessAccessRule) -> bool,
) -> bool {
    let rules = state.network_process_rules.read();
    // Most plugins have none, and the list of instances is not free.
    match rules.get(plugin_id).filter(|rules| !rules.is_empty()) {
        Some(rules) => matches_rule(rules, &list(state, Some(plugin_id)), url, admits),
        None => false,
    }
}

fn matches_rule(
    rules: &[ProcessAccessRule],
    records: &[ProcessRecord],
    url: &url::Url,
    admits: impl Fn(&ProcessAccessRule) -> bool,
) -> bool {
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") {
        return false;
    }
    let Some(port) = url.port_or_known_default() else {
        return false;
    };
    rules
        .iter()
        .any(|rule| admits(rule) && rule.reaches(records, port))
}

/// Whether a request goes to a running process of the same plugin and one of
/// its rules covers it.
pub(crate) fn request_allowed(
    state: &PluginRuntimeState,
    plugin_id: &str,
    url: &url::Url,
    method: &str,
) -> bool {
    any_rule(state, plugin_id, url, |rule| {
        rule.admits(method.trim(), url.path())
    })
}

/// Whether the address is a port of the plugin's own process at all. It lifts
/// the general refusal of private addresses, not the rules above.
pub(crate) fn reaches_own_process(
    state: &PluginRuntimeState,
    plugin_id: &str,
    url: &url::Url,
) -> bool {
    any_rule(state, plugin_id, url, |_| true)
}

// ---------------------------------------------------------------------------
// The end of the app
// ---------------------------------------------------------------------------

/// How long an announced restart counts. A restart follows its announcement at
/// once. A later one has another cause, such as safe mode, and stops everything.
const RESTART_WINDOW: Duration = Duration::from_secs(60);

/// The question at a quit that follows an opened update. The renderer writes the
/// texts, because it knows the user's language.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct HandoverQuestion {
    pub title: String,
    pub message: String,
    pub keep: String,
    pub stop: String,
}

/// What the renderer announces about the end of the app.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HandoverPlan {
    /// The app is about to restart itself.
    Restart,
    /// The restart did not happen.
    CancelRestart,
    /// The user opened an installer that replaces the app while it is closed.
    Update { question: HandoverQuestion },
}

struct Plans {
    restart: Option<Instant>,
    question: Option<HandoverQuestion>,
}

static PLANS: Mutex<Plans> = Mutex::new(Plans {
    restart: None,
    question: None,
});

#[cfg(any(test, feature = "tauri-host"))]
fn plan_in(plans: &mut Plans, plan: HandoverPlan, now: Instant) {
    match plan {
        HandoverPlan::Restart => plans.restart = Some(now),
        HandoverPlan::CancelRestart => plans.restart = None,
        HandoverPlan::Update { question } => plans.question = Some(question),
    }
}

fn restart_in(plans: &Plans, now: Instant) -> bool {
    plans
        .restart
        .is_some_and(|since| now.duration_since(since) < RESTART_WINDOW)
}

/// Whether the restart that is under way was announced, so that the processes go
/// on. The exit code does not tell: safe mode uses the same one.
pub fn restart_keeps_processes() -> bool {
    restart_in(&PLANS.lock(), Instant::now())
}

/// Forget what was announced: the coming restart is to stop everything.
pub fn drop_handover_plans() {
    let mut plans = PLANS.lock();
    plans.restart = None;
    plans.question = None;
}

/// The question to ask before a quit, if an update was opened and a process runs.
pub fn quit_question() -> Option<HandoverQuestion> {
    let question = PLANS.lock().question.clone()?;
    (cognia_jobs::host::persistent()?.releasable() > 0).then_some(question)
}

// ---------------------------------------------------------------------------
// Desktop commands
// ---------------------------------------------------------------------------

#[cfg(feature = "tauri-host")]
pub mod commands {
    //! Callable by the app's own renderer only. `plugin_id` limits a call to
    //! what that plugin may see. Without it the call comes from the Job Center.

    use super::*;
    use crate::python::commands::PythonHostSettings;
    use crate::python::PythonRuntimeState;
    use cognia_jobs::persistent::OutputStream;
    use tauri::{AppHandle, Emitter, Manager, State};

    /// Carries a [`ProcessRecord`] of the active account after every change.
    pub const CHANGED_EVENT: &str = "plugin://persistent-process";

    /// Report changes to the renderer. Called once, after the job supervisor
    /// has been installed.
    pub fn report_changes(app: &AppHandle) {
        let Some(processes) = cognia_jobs::host::persistent() else {
            return;
        };
        let app = app.clone();
        processes.on_change(Arc::new(move |record| {
            let active = app
                .try_state::<PluginRuntimeState>()
                .and_then(|state| state.active_account_id().ok());
            if active.as_deref() == Some(record.key.account_id.as_str()) {
                let _ = app.emit(CHANGED_EVENT, record);
            }
        }));
    }

    #[tauri::command]
    pub fn plugin_persistent_process_supported() -> bool {
        PersistentProcesses::supported()
    }

    #[tauri::command]
    pub async fn plugin_persistent_process_declare(
        state: State<'_, PluginRuntimeState>,
        plugin_id: String,
        declarations: Vec<Value>,
        network_rules: Vec<ProcessAccessRule>,
    ) -> CommandResult<Vec<ProcessRecord>> {
        state.set_network_process_rules(&plugin_id, network_rules);
        declare(state.inner(), &plugin_id, declarations).await
    }

    #[tauri::command]
    pub async fn plugin_persistent_process_approval(
        state: State<'_, PluginRuntimeState>,
        plugin_id: String,
        declaration_id: String,
        root: Option<String>,
    ) -> CommandResult<ApprovalState> {
        approval(state.inner(), &plugin_id, &declaration_id, root.as_deref())
    }

    #[tauri::command]
    pub async fn plugin_persistent_process_approve(
        state: State<'_, PluginRuntimeState>,
        plugin_id: String,
        declaration_id: String,
        root: Option<String>,
    ) -> CommandResult<()> {
        approve(state.inner(), &plugin_id, &declaration_id, root.as_deref())
    }

    #[tauri::command]
    pub async fn plugin_persistent_process_approvals(
        state: State<'_, PluginRuntimeState>,
        plugin_id: String,
    ) -> CommandResult<Vec<GivenApproval>> {
        approvals(state.inner(), &plugin_id)
    }

    /// Announce how the app is going to end. See [`HandoverPlan`].
    #[tauri::command]
    pub fn plugin_persistent_process_plan_handover(plan: HandoverPlan) {
        plan_in(&mut PLANS.lock(), plan, Instant::now());
    }

    /// Withdraw what the user agreed to for this plugin. Running processes go
    /// on: the user stops them one by one.
    #[tauri::command]
    pub async fn plugin_persistent_process_withdraw(
        state: State<'_, PluginRuntimeState>,
        plugin_id: String,
    ) -> CommandResult<()> {
        let account = state.active_account_id()?;
        processes()?
            .store()
            .revoke_process_approvals(Some(&account), Some(&plugin_id), None)
            .map_err(PersistentError::from)?;
        Ok(())
    }

    #[tauri::command]
    pub async fn plugin_persistent_process_start(
        state: State<'_, PluginRuntimeState>,
        python: State<'_, PythonRuntimeState>,
        plugin_id: String,
        request: StartRequest,
        python_settings: Option<PythonHostSettings>,
    ) -> CommandResult<ProcessRecord> {
        let interpreter = crate::python::commands::interpreter_argv(
            python.inner(),
            &plugin_id,
            &python_settings.unwrap_or_default(),
        );
        start(state.inner(), &plugin_id, request, interpreter).await
    }

    #[tauri::command]
    pub async fn plugin_persistent_process_stop(
        state: State<'_, PluginRuntimeState>,
        plugin_id: Option<String>,
        instance_id: String,
    ) -> CommandResult<ProcessRecord> {
        stop(state.inner(), plugin_id.as_deref(), &instance_id).await
    }

    #[tauri::command]
    pub async fn plugin_persistent_process_list(
        state: State<'_, PluginRuntimeState>,
        plugin_id: Option<String>,
    ) -> CommandResult<Vec<ProcessRecord>> {
        Ok(list(state.inner(), plugin_id.as_deref()))
    }

    #[tauri::command]
    pub async fn plugin_persistent_process_read_output(
        state: State<'_, PluginRuntimeState>,
        plugin_id: Option<String>,
        instance_id: String,
        stream: OutputStream,
        from_offset: u64,
        max_bytes: usize,
        wait_ms: u64,
    ) -> CommandResult<ProcessOutput> {
        let query = OutputQuery {
            stream,
            from_offset,
            max_bytes,
            wait: Duration::from_millis(wait_ms),
        };
        read_output(state.inner(), plugin_id.as_deref(), &instance_id, query).await
    }

    #[tauri::command]
    pub async fn plugin_persistent_process_write(
        state: State<'_, PluginRuntimeState>,
        plugin_id: String,
        instance_id: String,
        text: String,
        end: bool,
    ) -> CommandResult<()> {
        write_input(state.inner(), &plugin_id, &instance_id, &text, end).await
    }

    /// The plugin was disabled or updated, or with `forget` removed. The
    /// renderer says so, because a plugin that is only suspended looks the same
    /// from here and keeps its processes.
    #[tauri::command]
    pub async fn plugin_persistent_process_release(
        state: State<'_, PluginRuntimeState>,
        plugin_id: String,
        forget: bool,
    ) -> CommandResult<()> {
        release_plugin(state.inner(), &plugin_id, forget).await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{PermissionGrant, PluginRecord, PluginRuntimeSnapshot};
    use cognia_jobs::{JobStore, JobSupervisor};
    use serde_json::json;
    use tempfile::TempDir;

    fn declaration() -> Value {
        json!({
            "id": "watcher",
            "label": "Watcher",
            "scope": "workspace",
            "program": { "kind": "workspace", "relPaths": ["bin/watch"] },
            "argv": [{ "literal": "--now" }],
            "ready": { "kind": "alive", "afterMs": 50 }
        })
    }

    fn with(change: impl FnOnce(&mut Value)) -> Vec<Value> {
        let mut value = declaration();
        change(&mut value);
        vec![value]
    }

    /// Shared with the manifest validation and the renderer's network check.
    fn fixtures() -> Value {
        serde_json::from_str(include_str!(
            "../../../protocol/persistent-process-fixtures.json"
        ))
        .unwrap()
    }

    #[test]
    fn a_declaration_that_cannot_be_kept_is_refused() {
        let fixtures = fixtures();
        for case in fixtures["declarations"].as_array().unwrap() {
            let mut declaration = fixtures["base"].clone();
            for (name, value) in case["change"].as_object().unwrap() {
                declaration[name] = value.clone();
            }
            let mirrored = mirror(vec![declaration]);
            assert_eq!(
                mirrored.is_ok(),
                case["valid"].as_bool().unwrap(),
                "{}: {:?}",
                case["name"],
                mirrored.err()
            );
        }
        assert!(mirror(vec![declaration(), declaration()]).is_err(), "twice");
    }

    #[test]
    fn limits_come_from_the_host_and_every_change_needs_a_new_agreement() {
        let mirrored = mirror(with(|d| {
            d["startTimeoutMs"] = json!(9_000_000);
            d["stop"] = json!({ "signal": "SIGINT", "timeoutMs": 60_000 });
        }))
        .unwrap();
        let rules = mirrored["watcher"].declaration.rules();
        assert_eq!(rules.start_timeout_ms, MAX_START_TIMEOUT_MS);
        assert_eq!(rules.stop_timeout_ms, MAX_STOP_TIMEOUT_MS);
        assert_eq!(rules.stop_signal, StopSignal::Interrupt);
        assert_eq!(rules.stdin, Stdin::Closed);
        let open = mirror(with(|d| d["stdin"] = json!("open"))).unwrap();
        assert_eq!(open["watcher"].declaration.rules().stdin, Stdin::Open);

        let one = mirror(vec![declaration()]).unwrap()["watcher"]
            .digest
            .clone();
        let other = mirror(with(|d| d["argv"] = json!([{ "literal": "--later" }]))).unwrap();
        assert_ne!(one, other["watcher"].digest);
        // An input that is opened later on needs a new agreement as well.
        assert_ne!(one, open["watcher"].digest);
        // The order of the keys says nothing.
        let text = serde_json::to_string(&declaration()).unwrap();
        let again: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(one, mirror(vec![again]).unwrap()["watcher"].digest);
    }

    #[test]
    fn the_environment_shows_only_what_was_declared() {
        let mirrored = mirror(with(|d| {
            d["ports"] = json!([{ "name": "http" }]);
            d["env"] = json!({ "MODE": "dev", "URL_PORT": { "port": "http" } });
            d["passEnv"] = json!(["API_TOKEN", "ABSENT"]);
        }))
        .unwrap();
        let host = |name: &str| match name {
            "PATH" => Some("/usr/bin".to_string()),
            "HOME" => Some("/home/me".to_string()),
            "API_TOKEN" => Some("t".to_string()),
            "OTHER_SECRET" => Some("s".to_string()),
            _ => None,
        };
        let lease = BTreeMap::from([
            ("COGNIA_PORT".to_string(), "41000".to_string()),
            ("COGNIA_PORT_COUNT".to_string(), "10".to_string()),
        ]);
        let env = environment(
            &mirrored["watcher"].declaration,
            &BTreeMap::from([("MODE".to_string(), "bound".to_string())]),
            Some(&lease),
            host,
        );
        let text = |name: &str| match env.get(name) {
            Some(Template::Text(text)) => Some(text.as_str()),
            _ => None,
        };
        assert_eq!(text("HOME"), Some("/home/me"));
        assert_eq!(text("API_TOKEN"), Some("t"));
        assert_eq!(text("MODE"), Some("bound"));
        assert_eq!(text("COGNIA_PORT"), Some("41000"));
        assert!(text("PATH").unwrap().starts_with("/usr/bin"));
        assert!(matches!(env.get("URL_PORT"), Some(Template::Port { name, .. }) if name == "http"));
        assert!(!env.contains_key("OTHER_SECRET") && !env.contains_key("ABSENT"));
        assert_eq!(
            port_block(Some(&lease)),
            Some(PortBlock {
                first: 41000,
                count: 10
            })
        );
        assert_eq!(port_block(None), None);
    }

    fn state(dir: &TempDir) -> PluginRuntimeState {
        let state = PluginRuntimeState::new(dir.path().join("plugins"));
        state.activate_account("acct").unwrap();
        state.plugins.write().insert(
            "demo".into(),
            PluginRecord {
                snapshot: PluginRuntimeSnapshot {
                    plugin_id: "demo".into(),
                    version: "1.0.0".into(),
                    status: "loaded".into(),
                    last_error: None,
                    loaded_at: None,
                    install_path: dir
                        .path()
                        .join("plugins/demo")
                        .to_string_lossy()
                        .into_owned(),
                },
                runtime_state: Value::Null,
            },
        );
        state
    }

    fn grant(state: &PluginRuntimeState) {
        state.permissions.write().insert(
            "demo".into(),
            vec![PermissionGrant {
                plugin_id: "demo".into(),
                permission: PERMISSION.into(),
                granted_by: "test".into(),
                granted_at: chrono::Utc::now().to_rfc3339(),
                expires_at: None,
            }],
        );
    }

    #[test]
    fn a_start_stays_inside_the_workspace() {
        let dir = TempDir::new().unwrap();
        let state = state(&dir);
        let root = dir.path().join("repo");
        std::fs::create_dir_all(root.join("packages/app")).unwrap();
        std::fs::create_dir_all(dir.path().join("other")).unwrap();
        let declaration = &mirror(vec![declaration()]).unwrap()["watcher"].declaration;
        let root_text = root.to_string_lossy().into_owned();
        let at = |root: Option<&str>, directory: Option<&str>| {
            place(&state, "demo", declaration, root, directory)
                .map(|place| place.cwd)
                .map_err(|error| error.reason)
        };
        let real = root.canonicalize().unwrap();
        assert_eq!(at(Some(&root_text), None).unwrap(), real);
        assert_eq!(
            at(Some(&root_text), Some("packages/app")).unwrap(),
            real.join("packages/app")
        );
        let outside = Some(ProcessReason::DirectoryOutsideWorkspace);
        for (root, directory) in [
            (None, None),
            (Some("repo"), None),
            (Some(root_text.as_str()), Some("../other")),
            (Some(root_text.as_str()), Some("missing")),
        ] {
            assert_eq!(at(root, directory).unwrap_err(), outside);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_program_is_what_the_declaration_names() {
        let dir = TempDir::new().unwrap();
        let state = state(&dir);
        let root = dir.path().join("repo");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::create_dir_all(dir.path().join("plugins/demo")).unwrap();
        std::fs::write(root.join("real"), "").unwrap();
        std::fs::write(dir.path().join("outside"), "").unwrap();
        std::fs::write(dir.path().join("plugins/demo/tool"), "").unwrap();
        let place = Place {
            root: root.canonicalize().unwrap(),
            cwd: root.canonicalize().unwrap(),
        };
        let find = |reference: Value, found: Option<&str>, python: Option<Vec<String>>| {
            let declarations = with(|d| d["program"] = reference);
            let declaration = &mirror(declarations).unwrap()["watcher"].declaration;
            program(&state, "demo", declaration, &place, found, python).map_err(|e| e.reason)
        };
        let missing = Err(Some(ProcessReason::ProgramNotFound));

        let named = json!({ "kind": "requires", "name": "sh" });
        assert_eq!(
            find(named.clone(), Some("/bin/sh"), None).unwrap().0,
            "/bin/sh"
        );
        assert_eq!(find(named.clone(), Some("/bin/ls"), None), missing);
        assert_eq!(find(named.clone(), Some("sh"), None), missing);
        assert_eq!(find(named, None, None), missing);

        let own = |path: &str| json!({ "kind": "plugin-dir", "relPath": path });
        assert!(find(own("tool"), None, None)
            .unwrap()
            .0
            .ends_with("demo/tool"));
        assert_eq!(find(own("../../outside"), None, None), missing);

        let local = json!({ "kind": "workspace", "relPaths": ["bin/none", "bin/watch"] });
        assert_eq!(find(local.clone(), None, None), missing);
        std::os::unix::fs::symlink(root.join("real"), root.join("bin/watch")).unwrap();
        // Run by its name, although it is a link.
        assert!(find(local.clone(), None, None)
            .unwrap()
            .0
            .ends_with("bin/watch"));
        std::fs::remove_file(root.join("bin/watch")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("outside"), root.join("bin/watch")).unwrap();
        assert_eq!(
            find(local, None, None),
            Err(Some(ProcessReason::DirectoryOutsideWorkspace))
        );

        let module = json!({ "kind": "plugin-python", "module": "demo.serve" });
        assert_eq!(find(module.clone(), None, None), missing);
        assert_eq!(
            find(module, None, Some(vec!["/venv/python".into()])).unwrap(),
            (
                "/venv/python".to_string(),
                vec!["-m".to_string(), "demo.serve".to_string()]
            )
        );
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_start_needs_the_grant_and_the_agreement() {
        let dir = TempDir::new().unwrap();
        let state = state(&dir);
        let root = dir.path().join("repo");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::os::unix::fs::symlink("/bin/sleep", root.join("bin/outside")).unwrap();
        // A script, so that it is a file of the workspace.
        let script = root.join("bin/watch");
        std::fs::write(&script, "#!/bin/sh\nexec sleep 30\n").unwrap();
        std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        let store = Arc::new(JobStore::new(dir.path().join("jobs.sqlite")).unwrap());
        let jobs = Arc::new(JobSupervisor::new(
            Arc::clone(&store),
            dir.path().join("logs"),
        ));
        let processes = PersistentProcesses::new(jobs, store).unwrap();
        processes.reconcile_on_boot().await;

        let mirrored = mirror(vec![declaration()]).unwrap();
        let digest = mirrored["watcher"].digest.clone();
        state
            .persistent_declarations
            .write()
            .insert("demo".into(), mirrored);
        let request = StartRequest {
            declaration_id: "watcher".into(),
            root: Some(root.to_string_lossy().into_owned()),
            args: vec![StartToken::Text {
                text: "--now".into(),
            }],
            options: Some(json!({ "params": { "mode": "dev" } })),
            ..StartRequest::default()
        };
        let start = || start_with(&processes, &state, "demo", request.clone(), None);
        assert_eq!(
            start().await.unwrap_err().reason,
            Some(ProcessReason::PermissionDenied)
        );
        grant(&state);
        assert_eq!(
            start().await.unwrap_err().reason,
            Some(ProcessReason::ApprovalDeclined)
        );
        let real = root.canonicalize().unwrap();
        processes
            .store()
            .approve_process("acct", "demo", &digest, &real.to_string_lossy(), 1)
            .unwrap();
        // One given for an earlier form of the declaration.
        processes
            .store()
            .approve_process("acct", "demo", "changed", "/old", 0)
            .unwrap();
        let given: Vec<_> = approvals_in(&processes, &state, "demo")
            .unwrap()
            .into_iter()
            .map(|approval| (approval.declaration_id, approval.root))
            .collect();
        assert_eq!(
            given,
            [
                (Some("watcher".into()), real.to_string_lossy().into_owned()),
                (None, "/old".into())
            ]
        );
        let mut long = request.clone();
        long.options = Some(json!("x".repeat(MAX_OPTIONS_BYTES)));
        let refused = start_with(&processes, &state, "demo", long, None).await;
        assert!(refused.unwrap_err().detail.contains("too many values"));
        let started = start().await.unwrap();
        assert_eq!(started.options, request.options);
        assert_eq!(started.state, ProcessState::Starting, "{started:?}");
        assert_eq!(started.command, "watch --now");
        assert_eq!(started.key.owner_id, "demo");
        assert_eq!(processes.shutdown().await.len(), 1);
    }

    #[tokio::test]
    async fn a_write_is_small_and_goes_to_the_plugins_own_process() {
        let dir = TempDir::new().unwrap();
        let state = state(&dir);
        let long = "x".repeat(MAX_WRITE_BYTES + 1);
        let error = write_input(&state, "demo", "other", &long, false).await;
        assert!(error.unwrap_err().detail.contains("1024 KiB"));
        let error = write_input(&state, "demo", "other", "text", false).await;
        assert!(error.unwrap_err().detail.contains("other"));
    }

    #[test]
    fn an_announced_restart_counts_for_a_short_time() {
        let mut plans = Plans {
            restart: None,
            question: None,
        };
        let plan = |value: Value| serde_json::from_value::<HandoverPlan>(value).unwrap();
        let now = Instant::now();
        assert!(!restart_in(&plans, now));
        plan_in(&mut plans, plan(json!({ "kind": "restart" })), now);
        assert!(restart_in(&plans, now + Duration::from_secs(5)));
        assert!(!restart_in(&plans, now + RESTART_WINDOW));
        plan_in(&mut plans, plan(json!({ "kind": "cancelRestart" })), now);
        assert!(!restart_in(&plans, now));

        let question = json!({ "title": "t", "message": "m", "keep": "k", "stop": "s" });
        plan_in(
            &mut plans,
            plan(json!({ "kind": "update", "question": question })),
            now,
        );
        assert_eq!(plans.question.unwrap().keep, "k");
        assert!(plans.restart.is_none());
    }

    #[test]
    fn a_plugin_reaches_the_port_of_its_running_process_only() {
        let fixtures = fixtures();
        let access = &fixtures["access"];
        let rules: Vec<ProcessAccessRule> =
            serde_json::from_value(access["rules"].clone()).unwrap();
        let records: Vec<ProcessRecord> = access["processes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|process| {
                let mut record = json!({
                    "instanceId": "i", "accountId": "a", "ownerId": "demo",
                    "scope": "workspace", "root": "/repo", "label": "l",
                    "command": "c", "cwd": "/repo", "declarationDigest": "d",
                    "optionsDigest": "o", "startedAt": 1, "outputOffset": 0,
                    "rules": {
                        "ready": { "kind": "listen", "port": "http" },
                        "startTimeoutMs": 1, "stopTimeoutMs": 1
                    },
                    "revision": 1
                });
                for (name, value) in process.as_object().unwrap() {
                    record[name] = value.clone();
                }
                serde_json::from_value(record).unwrap()
            })
            .collect();
        for request in access["requests"].as_array().unwrap() {
            let url = url::Url::parse(request["url"].as_str().unwrap()).unwrap();
            let method = request["method"].as_str().unwrap();
            assert_eq!(
                matches_rule(&rules, &records, &url, |rule| {
                    rule.admits(method, url.path())
                }),
                request["allowed"].as_bool().unwrap(),
                "{method} {url}"
            );
        }
    }
}
