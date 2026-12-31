//! Brain supervisor (ADR-0059 / R8) — spawns and supervises the headless
//! Node brain (`cognia-agent serve`) exactly as the desktop supervises the
//! sidecar: spawn lock, generation epochs, crash backoff (shared
//! `supervision_backoff`), a readiness watchdog, and log piping.
//!
//! # Readiness
//!
//! The brain is "ready" when it completes the bridge WS handshake — the
//! `hello` frame flips `ws_bridge`'s readiness watch. A child that never
//! hellos within [`BrainConfig::ready_timeout`] is killed and the crash
//! backoff escalates.
//!
//! # Restart budget (ADR-0260 §5)
//!
//! The operator brain's start is unhealthy when it exits (any code but 78),
//! never hellos, leaves three heartbeats in a row unanswered, or its required
//! runtimes have not started 120 s after its hello. Each unhealthy start blames
//! the plugins it was activating (the next start skips them once); a second
//! unhealthy start within ten minutes with no plugin to blame turns safe boot
//! on, and a start that skipped every user plugin and still failed that way
//! parks the supervisor until an admin restarts the brain or replaces it.
//! Every spawn carries the decision it claimed from the startup policy
//! ([`STARTUP_DECISION_ENV`]) and where to write its activation marks
//! ([`RECOVERY_DIR_ENV`]).
//!
//! # Env contract (canonical, keep in sync with `cli/src/serve`)
//!
//! `COGNIA_SERVER_URL`, `COGNIA_SERVICE_TOKEN` (env-only, never argv, re-
//! minted per spawn), `COGNIA_BRIDGE_URL`, `COGNIA_TLS_FINGERPRINT`,
//! `COGNIA_DATA_DIR`, `COGNIA_LOCAL_ACCOUNT_ID`, and `NODE_EXTRA_CA_CERTS`
//! pointed at the companion `tls.pem` (the self-signed cert's SANs include
//! `127.0.0.1` / `localhost` — verified in `companion_api/tls.rs`).
//! Optional `COGNIA_COLLAB_URL` / `COGNIA_COLLAB_ORG_ID` are inherited by the
//! child as a pair; credentials are never forwarded and come from the CLI's
//! 0600 Logto session file. A multi-tenant server sets `COGNIA_COLLAB_URL`
//! alone for its own standing checks, which is not a brain collaboration
//! config, so the URL is withheld from the child unless the org id is set too
//! (see [`withhold_unpaired_collab_url`]).

mod person_isolation;

use std::borrow::Cow;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::AsyncRead;
use tokio::process::Command;
use tokio::sync::{watch, Mutex};

use cognia_companion::bridge_transport::BridgeTransport as _;
use cognia_companion::host_startup::{self, HostBrainStartup, HostStartupStatus};
use cognia_companion::jwt::issue_service_jwt;
use cognia_companion::{ws_bridge, SharedState};
use cognia_core::bounded_lines::{BoundedLines, MAX_LOG_LINE_BYTES};
use cognia_core::supervision_backoff::CrashBackoff;
use cognia_core::host_runtime::{RuntimeConfig, RuntimeError, RuntimeRole};
use cognia_host_service::recovery_socket::{BrainParkReason, BrainRecoveryStatus};
use cognia_observability::recovery::HEALTH_WINDOW_MS;
use cognia_observability::startup_policy::{LaunchOverrides, StartupDecision, StartupMode};
use cognia_observability::startup_policy_store::StartupPolicyRuntime;

/// Env var naming the brain entry script. Set by `Dockerfile.cognia-server`.
pub use cognia_companion::runtime::BRAIN_ENTRY_ENV;

/// How often the supervisor re-mints and pushes a fresh service token over
/// the bridge (tokens live 24h; refresh at half-life).
const TOKEN_REFRESH_INTERVAL: Duration = Duration::from_secs(12 * 3600);

/// Pause after a failed `spawn` attempt (binary missing etc.) so a
/// permanently-broken config doesn't hot-loop between backoff table entries.
const SPAWN_ERROR_PAUSE: Duration = Duration::from_secs(1);

/// Exit code of a brain the server refused (`BRAIN_REFUSED_EXIT_CODE` in
/// `cli/src/serve/protocol.ts`, EX_CONFIG).
pub const BRAIN_REFUSED_EXIT_CODE: i32 = 78;

/// How often a parked supervisor looks for a replaced brain entry.
const PARKED_ENTRY_POLL: Duration = Duration::from_secs(30);

/// How long the operator brain's required runtimes may take to finish starting
/// after its hello before the supervisor kills it (ADR-0260 §4.4).
const RUNTIME_READY_TIMEOUT: Duration = Duration::from_secs(120);

/// How often the supervisor reads the reported runtime health while it waits.
const RUNTIME_READY_POLL: Duration = Duration::from_millis(500);

/// Unhealthy starts inside [`HEALTH_WINDOW_MS`] that spend the budget
/// (ADR-0260 §4.4, the desktop's rule).
const UNHEALTHY_STARTS_BUDGET: usize = 2;

/// How long a brain asked to stop may take to stop its runtimes and close its
/// store. A Host shutdown stops the person brains together and then the
/// operator brain, so two of these fit in the time it keeps for that.
const STOP_GRACE: Duration = Duration::from_secs(20);

/// The same for a brain that never became ready: it has no work to finish.
const UNREADY_STOP_GRACE: Duration = Duration::from_secs(2);

/// Tells the child its [`BrainConfig::stop_grace`], in ms, so it finishes
/// inside it (`runtimeStopBudget` in `cli/src/serve/serve-command.ts`).
const STOP_GRACE_ENV: &str = "COGNIA_BRAIN_STOP_GRACE_MS";

/// How long an admin's restart waits for the next brain to spawn.
const RESTART_SPAWN_TIMEOUT: Duration = Duration::from_secs(30);

/// The startup decision the child's plugin boot claimed, as JSON.
pub const STARTUP_DECISION_ENV: &str = "COGNIA_STARTUP_DECISION";

/// Where the child appends its plugin activation marks.
pub const RECOVERY_DIR_ENV: &str = "COGNIA_RECOVERY_DIR";

/// Event telling the running brain its boot replay gate may open.
pub const RECOVERY_BOOT_EVENT: &str = "recovery://boot";

/// How one child's run ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChildOutcome {
    /// Exited, crashed or was killed for being unhealthy (no hello, no pongs,
    /// runtimes not started): an unhealthy start, then respawn.
    Unhealthy,
    /// Bun exited before ready and the next spawn falls back to Node: not the
    /// brain's fault, so respawn without spending the budget.
    RuntimeFallback,
    /// An admin asked for a fresh brain (`cognia-server recovery restart-brain`).
    Restarted,
    /// The server refused it. This build will be refused again, so stop.
    Refused,
    /// Shutdown was requested.
    Shutdown,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Clone, Copy)]
struct StartupEvidence {
    accepted: u64,
    refused: u64,
}

impl StartupEvidence {
    fn capture() -> Self {
        Self {
            accepted: ws_bridge::accepted_brain_generation(),
            refused: *ws_bridge::subscribe_refusals().borrow(),
        }
    }
    fn was_accepted(self) -> bool { ws_bridge::accepted_brain_generation() != self.accepted }
    fn was_refused(self) -> bool { *ws_bridge::subscribe_refusals().borrow() != self.refused }
}

/// What identifies the installed brain build: replacing it changes the
/// entry's size or modification time.
fn entry_identity(entry: &std::path::Path) -> Option<(u64, std::time::SystemTime)> {
    let meta = std::fs::metadata(entry).ok()?;
    Some((meta.len(), meta.modified().ok()?))
}

/// Everything needed to launch one brain child. Pure data — env construction
/// is unit-tested via [`build_brain_env`].
#[derive(Debug, Clone)]
pub struct BrainConfig {
    /// Absolute path to the brain bundle (`cognia-agent` entry, run as
    /// `node <entry> serve`).
    pub entry: PathBuf,
    /// `https://127.0.0.1:<bound port>` — loopback; the service token is
    /// loopback-gated.
    pub server_url: String,
    /// `wss://127.0.0.1:<bound port>/internal/bridge`.
    pub bridge_url: String,
    pub data_dir: PathBuf,
    pub local_account_id: String,
    /// Stable 256-bit DEK from the encrypted server secret store. It is sent
    /// only through the child environment and never argv or logs.
    pub account_content_key: String,
    pub host_id: String,
    pub tls_fingerprint: String,
    /// Path to the companion `tls.pem`, exported as `NODE_EXTRA_CA_CERTS`
    /// so Node trusts the self-signed loopback cert.
    pub node_extra_ca_certs: Option<PathBuf>,
    /// How long a fresh child has to complete the bridge hello.
    pub ready_timeout: Duration,
    /// How long its required runtimes may take after the hello.
    pub runtime_ready_timeout: Duration,
    /// How long a ready child may take to stop before it is killed.
    pub stop_grace: Duration,
    /// How often a parked supervisor looks for a replaced brain entry.
    pub parked_entry_poll: Duration,
    /// The startup policy's directory (`<data>/diagnostics/recovery`). The
    /// operator brain's starts follow it; `None` admits every plugin.
    pub recovery_dir: Option<PathBuf>,
}

impl BrainConfig {
    /// Standard config for a bound server port. `entry` comes from
    /// `COGNIA_BRAIN_ENTRY`.
    // The constructor deliberately names every credential/path field at the
    // process-spawn boundary so no security-sensitive value is defaulted.
    #[allow(clippy::too_many_arguments)]
    pub fn for_port(
        entry: PathBuf,
        port: u16,
        data_dir: PathBuf,
        local_account_id: String,
        account_content_key: String,
        host_id: String,
        tls_fingerprint: String,
        node_extra_ca_certs: Option<PathBuf>,
    ) -> Self {
        let recovery_dir = cognia_observability::recovery_runtime::headless_recovery_dir(&data_dir);
        Self {
            entry,
            server_url: format!("https://127.0.0.1:{port}"),
            bridge_url: format!("wss://127.0.0.1:{port}/internal/bridge"),
            data_dir,
            local_account_id,
            account_content_key,
            host_id,
            tls_fingerprint,
            node_extra_ca_certs,
            ready_timeout: Duration::from_secs(90),
            runtime_ready_timeout: RUNTIME_READY_TIMEOUT,
            stop_grace: STOP_GRACE,
            parked_entry_poll: PARKED_ENTRY_POLL,
            recovery_dir: Some(recovery_dir),
        }
    }
}

/// Build the child env per the canonical contract. Pure — unit-tested.
/// The service token travels ONLY here (never argv).
pub fn build_brain_env(config: &BrainConfig, service_token: &str) -> Vec<(String, String)> {
    let mut env = vec![
        ("COGNIA_SERVER_URL".to_string(), config.server_url.clone()),
        (
            "COGNIA_SERVICE_TOKEN".to_string(),
            service_token.to_string(),
        ),
        ("COGNIA_BRIDGE_URL".to_string(), config.bridge_url.clone()),
        (
            "COGNIA_TLS_FINGERPRINT".to_string(),
            config.tls_fingerprint.clone(),
        ),
        (
            "COGNIA_DATA_DIR".to_string(),
            config.data_dir.display().to_string(),
        ),
        (
            "COGNIA_LOCAL_ACCOUNT_ID".to_string(),
            config.local_account_id.clone(),
        ),
        (
            "COGNIA_ACCOUNT_CONTENT_KEY".to_string(),
            config.account_content_key.clone(),
        ),
        ("COGNIA_HOST_ID".to_string(), config.host_id.clone()),
    ];
    if let Some(pem) = &config.node_extra_ca_certs {
        env.push(("NODE_EXTRA_CA_CERTS".to_string(), pem.display().to_string()));
    }
    env
}

/// Whether to withhold `COGNIA_COLLAB_URL` from the brain child.
///
/// `cognia serve` refuses a URL without an org id (half a collaboration
/// endpoint), and a multi-tenant server always sets the URL for its own
/// collab standing checks. Inherited as is, that refusal crash-looped the
/// brain on every multi-tenant deploy that had no single collaboration org.
pub fn withhold_unpaired_collab_url(url: Option<&str>, org_id: Option<&str>) -> bool {
    let set = |value: Option<&str>| value.is_some_and(|value| !value.trim().is_empty());
    set(url) && !set(org_id)
}

/// Snapshot for `/healthz` — see [`brain_status`]. Defined by the companion
/// core, which reads it through `companion_api::runtime::BRAIN`.
pub use cognia_companion::runtime::BrainStatus;

/// Publish the supervisor so `/healthz` and `/metrics` can report the brain
/// without threading through `CompanionState` (same idiom as
/// `TLS_FINGERPRINT`). `None` clears it.
pub fn install_brain(supervisor: Option<Arc<BrainSupervisor>>) {
    use cognia_companion::runtime::BRAIN;
    match supervisor {
        Some(supervisor) => {
            BRAIN.set(supervisor);
        }
        None => {
            BRAIN.clear();
        }
    }
}

/// The installed supervisor's status, if any (`None` on desktop).
pub fn brain_status() -> Option<BrainStatus> {
    cognia_companion::runtime::brain_status()
}

impl cognia_companion::runtime::BrainProbe for BrainSupervisor {
    fn status(&self) -> BrainStatus {
        BrainSupervisor::status(self)
    }
}

pub struct BrainSupervisor {
    config: BrainConfig,
    person: bool,
    person_authority: Option<Arc<cognia_companion::person_partition::PersonBrainAuthority>>,
    /// Signing secret source for token minting (rotations picked up on the
    /// next spawn / refresh).
    state: SharedState,
    backoff: Mutex<CrashBackoff>,
    running: AtomicBool,
    runtime_config: std::sync::OnceLock<Result<RuntimeConfig, RuntimeError>>,
    bun_active: AtomicBool,
    bun_disabled: AtomicBool,
    /// Respawning stopped: refused, or unhealthy in safe boot too.
    parked: AtomicBool,
    park_reason: parking_lot::Mutex<Option<BrainParkReason>>,
    restart_count: AtomicU64,
    /// ADR-0260: the operator brain's startup policy and activation log.
    /// `None` for a person brain and for a config without a recovery dir.
    startup: Option<StartupPolicyRuntime>,
    /// The decision the current (or last) operator start claimed.
    decision: parking_lot::Mutex<Option<StartupDecision>>,
    /// When recent operator starts were unhealthy (epoch ms).
    unhealthy_starts: parking_lot::Mutex<Vec<i64>>,
    /// An admin's restart is pending; the next spawn satisfies it.
    restart_requested: AtomicBool,
    restart_signal: tokio::sync::Notify,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
}

#[derive(Debug, Default)]
struct ReadyWatchdog {
    fired: bool,
}

impl ReadyWatchdog {
    fn is_armed(&self, was_ready: bool) -> bool {
        !was_ready && !self.fired
    }

    fn mark_fired(&mut self) {
        self.fired = true;
    }
}

/// Level tags the brain can put in front of a line. `fatal` has no `log`
/// counterpart and collapses to `Error`, matching the frontend's mapping.
const BRAIN_LEVEL_TAGS: [(&str, log::Level); 6] = [
    ("TRACE", log::Level::Trace),
    ("DEBUG", log::Level::Debug),
    ("INFO", log::Level::Info),
    ("WARN", log::Level::Warn),
    ("ERROR", log::Level::Error),
    ("FATAL", log::Level::Error),
];

/// How far into a line a level tag may sit. Past that we would start eating
/// message text that merely happens to bracket a level word.
const BRAIN_TAG_SCAN_CHARS: usize = 48;

/// Drop ANSI escape sequences, borrowing when there are none.
///
/// A supervised child emits no colour — `packages/logging` yields the clock,
/// the icon and the colour the moment it sees a piped stdout — but
/// `FORCE_COLOR` is the documented way to keep colour in `docker logs`, and a
/// coloured line begins `\x1b[34m[INFO]\x1b[0m …`. The CSI introducer is
/// itself a `[`, so the tag scan below would pair it with the `]` of the real
/// tag, test `"34m[INFO"` against the level table, miss, and resume PAST the
/// tag — flattening every child line to the supervisor's default level with
/// the escapes still embedded.
fn strip_ansi(line: &str) -> Cow<'_, str> {
    if !line.contains('\x1b') {
        return Cow::Borrowed(line);
    }
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(ch) = chars.next() {
        if ch != '\x1b' {
            out.push(ch);
            continue;
        }
        // CSI (`\x1b[`) runs to a final byte in `@`..=`~`. Any other escape is
        // two bytes, so dropping the introducer alone is enough.
        if let Some('[') = chars.next() {
            for c in chars.by_ref() {
                if ('\u{40}'..='\u{7e}').contains(&c) {
                    break;
                }
            }
        }
    }
    Cow::Owned(out)
}

/// The level a line claims, and the byte offset its message starts at.
/// `None` when no bracketed group in the head names a level.
fn scan_brain_level(line: &str) -> Option<(log::Level, usize)> {
    let head_end = line
        .char_indices()
        .nth(BRAIN_TAG_SCAN_CHARS)
        .map_or(line.len(), |(index, _)| index);
    let mut cursor = 0usize;
    while cursor < head_end {
        let open = cursor + line[cursor..head_end].find('[')?;
        let close = open + line[open..head_end].find(']')?;
        if let Some((_, level)) = BRAIN_LEVEL_TAGS
            .iter()
            .find(|(name, _)| line[open + 1..close].eq_ignore_ascii_case(name))
        {
            return Some((*level, close + 1));
        }
        cursor = close + 1;
    }
    None
}

/// Split a child line into the level it claims and the message after it.
///
/// The brain runs `packages/logging`, which prints its own `[LEVEL]` tag —
/// and, on a terminal, a clock and an icon in front of it. Stamping the
/// supervisor's own `[INFO]` on top buried real child warnings and printed
/// two level tags per line (`[INFO] [brain] [3:34:42 PM] i [INFO] ...`), so
/// take the first bracketed group that names a level, drop everything up to
/// and including it, and report at that level. Untagged lines — the CLI's own
/// `serve: ...` writes — come back whole at `default_level`.
///
/// Colour is stripped first; see [`strip_ansi`] for why the scan cannot see it.
fn classify_brain_line(line: &str, default_level: log::Level) -> (log::Level, Cow<'_, str>) {
    let clean = strip_ansi(line);
    let Some((level, start)) = scan_brain_level(&clean) else {
        // Untagged lines come back byte-for-byte (minus colour): a `serve:`
        // write is the message, not a prefix around one.
        return (default_level, clean);
    };
    let message = match clean {
        Cow::Borrowed(text) => Cow::Borrowed(text[start..].trim_start()),
        Cow::Owned(text) => Cow::Owned(text[start..].trim_start().to_owned()),
    };
    (level, message)
}

/// Pass what the child prints to `write`, at the level each line claims.
async fn relay_brain_output(
    output: impl AsyncRead + Unpin,
    default_level: log::Level,
    write: impl Fn(log::Level, &str),
) {
    let mut lines = BoundedLines::new(output, MAX_LOG_LINE_BYTES);
    // A line that is too long arrives in pieces, and only the first has the tag.
    let mut continued = None;
    while let Ok(Some(piece)) = lines.next_piece().await {
        let (level, message) = match continued {
            Some(level) => (level, strip_ansi(&piece.text)),
            None => classify_brain_line(&piece.text, default_level),
        };
        write(level, &message);
        continued = piece.continues.then_some(level);
    }
}

impl BrainSupervisor {
    pub fn new(config: BrainConfig, state: SharedState) -> Arc<Self> {
        Self::with_profile(config, state, false)
    }

    pub fn new_person(config: BrainConfig, state: SharedState) -> Arc<Self> {
        Self::with_profile(config, state, true)
    }

    fn with_profile(config: BrainConfig, state: SharedState, person: bool) -> Arc<Self> {
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let startup = (!person)
            .then(|| config.recovery_dir.as_ref().map(StartupPolicyRuntime::new))
            .flatten();
        Arc::new(Self {
            person_authority: person.then(|| cognia_companion::person_partition::PersonBrainAuthority::new(config.local_account_id.clone())),
            startup,
            decision: parking_lot::Mutex::new(None),
            unhealthy_starts: parking_lot::Mutex::new(Vec::new()),
            restart_requested: AtomicBool::new(false),
            restart_signal: tokio::sync::Notify::new(),
            park_reason: parking_lot::Mutex::new(None),
            config,
            person,
            state,
            backoff: Mutex::new(CrashBackoff::default()),
            running: AtomicBool::new(false),
            runtime_config: std::sync::OnceLock::new(),
            bun_active: AtomicBool::new(false),
            bun_disabled: AtomicBool::new(false),
            parked: AtomicBool::new(false),
            restart_count: AtomicU64::new(0),
            shutdown_tx,
            shutdown_rx,
        })
    }

    pub fn status(&self) -> BrainStatus {
        BrainStatus {
            running: self.running.load(Ordering::SeqCst),
            ready: self.ready(),
            restart_count: self.restart_count.load(Ordering::SeqCst),
            rss_bytes: if self.person { ws_bridge::account_rss_bytes(&self.config.local_account_id) } else { ws_bridge::brain_rss_bytes() },
            version: if self.person { None } else { ws_bridge::brain_hello().map(|h| h.brain_version) },
            refusal: if self.person { None } else { ws_bridge::brain_refusal() },
            parked: self.parked.load(Ordering::SeqCst),
            parked_reason: *self.park_reason.lock(),
            startup: self.decision.lock().clone(),
        }
    }

    /// What `cognia-server recovery status` shows of the running brain.
    pub fn recovery_status(&self) -> BrainRecoveryStatus {
        let decision = self.decision.lock().clone();
        BrainRecoveryStatus {
            generation: self.restart_count.load(Ordering::SeqCst),
            running: self.running.load(Ordering::SeqCst),
            ready: self.ready(),
            parked: (*self.park_reason.lock()).filter(|_| self.parked.load(Ordering::SeqCst)),
            replays_held: decision
                .as_ref()
                .is_some_and(|decision| decision.replays_held),
            decision: decision.and_then(|decision| serde_json::to_value(decision).ok()),
            held_replays: ws_bridge::brain_startup_holds().map_or(0, |holds| holds.replays),
            unhealthy_starts: self.unhealthy_starts_in_window(now_ms()) as u32,
        }
    }

    /// What a paired client reads about this Host's start (ADR-0260 §8): the
    /// policy, the decision the running brain claimed, and the brain itself.
    /// Answers while the brain is down. `None` for a person brain, which
    /// follows no startup policy.
    pub fn host_startup_status(&self) -> Option<HostStartupStatus> {
        let startup = self.startup.as_ref()?;
        let status = startup.status(None, &LaunchOverrides::default());
        let current = self.decision.lock().clone();
        let parked = self.parked.load(Ordering::SeqCst);
        let holds = ws_bridge::brain_startup_holds();
        Some(host_startup::startup_status_view(
            &status,
            current.as_ref(),
            Some(HostBrainStartup {
                parked,
                parked_reason: (*self.park_reason.lock()).filter(|_| parked),
                held_plugins: holds.map_or(0, |holds| holds.plugins),
                held_replays: holds.map_or(0, |holds| holds.replays),
            }),
        ))
    }

    /// Answer paired clients' `recovery_startup_status` from this supervisor,
    /// and tell them on the event bus each time it changes (ADR-0260 §8).
    /// The operator supervisor's; a person brain follows no policy.
    pub fn publish_host_startup(self: &Arc<Self>) {
        let Some(startup) = &self.startup else {
            return;
        };
        let bus = Arc::clone(&self.state.event_bus);
        startup.observe(Arc::new(move || host_startup::publish_changed(&bus)));
        let supervisor = Arc::downgrade(self);
        host_startup::install(Arc::new(move || {
            supervisor.upgrade()?.host_startup_status()
        }));
    }

    /// What a paired client reads of this start changed: the brain's own
    /// state (parked, unparked), or a policy another process wrote
    /// (`cognia-server recovery`, which then asks this server to reload).
    pub fn startup_changed(&self) {
        if let Some(startup) = &self.startup {
            startup.notify_changed();
        }
    }

    fn unhealthy_starts_in_window(&self, now: i64) -> usize {
        let mut starts = self.unhealthy_starts.lock();
        starts.retain(|at| *at <= now && now - at <= HEALTH_WINDOW_MS);
        starts.len()
    }

    /// The startup policy this supervisor follows, if any.
    pub fn startup_policy(&self) -> Option<&StartupPolicyRuntime> {
        self.startup.as_ref()
    }

    /// The policy no longer holds interrupted work: tell the running brain to
    /// open its boot replay gate (ADR-0260 §4). Returns whether it was told.
    ///
    /// The brain hears it over its bridge socket, not the event bus (which
    /// only reaches paired devices). A brain that has not said hello yet is
    /// told at its hello, so the running start keeps reading as held until
    /// it really was told.
    pub fn release_replays(&self) -> bool {
        self.release_replays_with(|payload| {
            let transport = ws_bridge::socket_bridge_transport()
                .ok_or_else(|| "no brain is connected".to_string())?;
            transport.emit(RECOVERY_BOOT_EVENT, payload)
        })
    }

    fn release_replays_with(
        &self,
        tell: impl FnOnce(serde_json::Value) -> Result<(), String>,
    ) -> bool {
        let Some(startup) = &self.startup else {
            return false;
        };
        let status = startup.status(None, &LaunchOverrides::default());
        if status.decision.replays_held {
            return false;
        }
        let mut decision = self.decision.lock();
        let Some(running) = decision.as_mut().filter(|decision| decision.replays_held) else {
            return false;
        };
        let payload =
            serde_json::json!({ "replaysHeld": false, "revision": status.decision.revision });
        match tell(payload) {
            Ok(()) => {
                running.replays_held = false;
                drop(decision);
                startup.notify_changed();
                log::info!(
                    "brain supervisor: interrupted work released; told the brain to resume it"
                );
                true
            }
            Err(error) => {
                log::info!("brain supervisor: interrupted work released; the brain is told at its hello ({error})");
                false
            }
        }
    }

    /// Kill the running brain (or wake a parked supervisor) and wait for the
    /// next one to spawn. The kill is an admin's, so it spends no budget.
    /// Answers the new brain's generation.
    pub async fn restart_now(&self) -> Result<u64, String> {
        if self.is_stopping() {
            return Err("the server is shutting down".into());
        }
        let before = self.restart_count.load(Ordering::SeqCst);
        self.restart_requested.store(true, Ordering::SeqCst);
        self.restart_signal.notify_one();
        let deadline = Instant::now() + RESTART_SPAWN_TIMEOUT;
        while Instant::now() < deadline {
            let now = self.restart_count.load(Ordering::SeqCst);
            if now > before {
                return Ok(now);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Err(format!(
            "no brain spawned within {} s; check the server log",
            RESTART_SPAWN_TIMEOUT.as_secs()
        ))
    }

    /// Signal the supervision loop to kill the child and stop respawning.
    pub fn shutdown(&self) {
        if let Some(authority) = &self.person_authority { authority.stop(); }
        let _ = self.shutdown_tx.send(true);
    }

    pub(crate) fn person_authority(&self) -> Option<Arc<cognia_companion::person_partition::PersonBrainAuthority>> {
        self.person_authority.clone()
    }

    async fn child_env(&self, token: &str) -> Vec<(String, String)> {
        let mut env = build_brain_env(&self.config, token);
        if self.person {
            env.push(("COGNIA_BRAIN_PROFILE".into(), "person".into()));
            env.push(("COGNIA_PERSON_CHAT".into(), "tool-less".into())); // P6c A-D Host contract.
            // ADR-0253 §7: a turn this partition's brain left in flight before
            // this instant was interrupted by the Host restarting.
            env.push(("COGNIA_HOST_BOOTED_AT".into(), cognia_companion::person_partition::host_booted_at_ms().to_string()));
            // Host capability advertisement: the person brain installs its
            // agent runtime only when this Host can sandbox it
            // (`lib/headless/runtimes/person-agent.ts`).
            if cognia_companion::host_surface_gate::person_execution_available().await {
                env.push(("COGNIA_PERSON_EXECUTION".into(), "sandboxed".into()));
            }
        }
        env
    }

    fn mint_token(&self) -> Result<String, String> {
        let secret = self.state.secret.read().clone();
        let issued = if self.person {
            let generation = self.person_authority.as_ref().and_then(|authority| authority.current())
                .ok_or_else(|| "person child is not active".to_string())?;
            cognia_companion::jwt::issue_person_brain_jwt(&secret, &self.config.local_account_id, &generation)
        } else { issue_service_jwt(&secret, &self.config.local_account_id) };
        issued
            .map(|(token, _exp)| token)
            .map_err(|e| format!("failed to mint brain service token: {e}"))
    }

    pub fn is_stopping(&self) -> bool { *self.shutdown_rx.borrow() }

    fn runtime_health(&self) -> Option<ws_bridge::BrainRuntimeHealth> {
        if self.person {
            ws_bridge::connected_person_runtime_health(&self.config.local_account_id)
        } else {
            ws_bridge::connected_brain_runtime_health()
        }
    }

    fn ready(&self) -> bool {
        self.runtime_health().is_some_and(|health| health.required_ready())
    }

    fn connected(&self) -> bool {
        if self.person { ws_bridge::account_connected(&self.config.local_account_id) } else { ws_bridge::bridge_connected() }
    }

    /// Start the supervision loop. Runs until [`BrainSupervisor::shutdown`].
    pub fn start(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let this = Arc::clone(self);
        tokio::spawn(async move { this.run().await })
    }

    async fn run(&self) {
        let mut shutdown = self.shutdown_rx.clone();
        // A new server process: the previous process's marks are not this
        // one's to blame (the service manager restarted the server itself).
        if let Some(startup) = &self.startup {
            if let Err(error) = startup.begin_process(false, now_ms()) {
                log::warn!("brain supervisor: starting the activation log over failed: {error}");
            }
        }
        loop {
            if *shutdown.borrow() {
                break;
            }

            // Crash backoff (interruptible by shutdown and an admin's restart).
            let remaining = self.backoff.lock().await.remaining(Instant::now());
            if let Some(rem) = remaining {
                log::info!(
                    "brain supervisor: crash backoff, respawning in {} ms",
                    rem.as_millis()
                );
                tokio::select! {
                    _ = tokio::time::sleep(rem) => {}
                    _ = self.restart_signal.notified() => {}
                    _ = shutdown.changed() => continue,
                }
            }

            // This spawn satisfies any restart an admin asked for.
            self.restart_requested.store(false, Ordering::SeqCst);
            match self.spawn_once().await {
                Ok((child, generation, startup, isolation)) => {
                    let outcome = self.supervise_child(child, generation, &mut shutdown, startup).await;
                    drop(isolation);
                    match outcome {
                        ChildOutcome::Refused => {
                            self.park(BrainParkReason::Refused, &mut shutdown).await
                        }
                        ChildOutcome::Unhealthy => {
                            if self.note_unhealthy_start(now_ms()) {
                                self.park(BrainParkReason::SafeBootFailed, &mut shutdown)
                                    .await;
                            }
                        }
                        ChildOutcome::Restarted => self.backoff.lock().await.reset(),
                        ChildOutcome::RuntimeFallback | ChildOutcome::Shutdown => {}
                    }
                }
                Err(e) => {
                    log::error!("brain supervisor: spawn failed: {e}");
                    self.backoff.lock().await.note_failure(Instant::now());
                    tokio::select! {
                        _ = tokio::time::sleep(SPAWN_ERROR_PAUSE) => {}
                        _ = shutdown.changed() => {}
                    }
                }
            }
        }
        log::info!("brain supervisor: stopped");
    }

    /// Stop respawning a brain the server refused, and wait for a different
    /// build: the brain entry is replaced (an update swapped it), or the
    /// process restarts. Respawning the same build would be refused for the
    /// same reason every time, so the supervisor reports the state instead
    /// of looping (ADR-0224).
    async fn park(&self, reason: BrainParkReason, shutdown: &mut watch::Receiver<bool>) {
        let installed = entry_identity(&self.config.entry);
        *self.park_reason.lock() = Some(reason);
        self.parked.store(true, Ordering::SeqCst);
        self.startup_changed();
        match (reason, ws_bridge::brain_refusal()) {
            (BrainParkReason::SafeBootFailed, _) => log::error!(
                "brain supervisor: the brain failed in safe boot too, with every user plugin \
                 skipped; not respawning. Read the brain log above, then run \
                 `cognia-server recovery restart-brain` (or replace the brain) to try again"
            ),
            (BrainParkReason::Refused, Some(refusal)) => log::error!(
                "brain supervisor: the server refused the brain ({}): brain {} contract {}, \
                 server {} contract {}. Not respawning until the brain is replaced; update \
                 the host so its server and brain come from the same build",
                refusal.reason,
                refusal.brain.version,
                refusal.brain.contract_version,
                refusal.server.version,
                refusal.server.contract_version,
            ),
            (BrainParkReason::Refused, None) => log::error!(
                "brain supervisor: the brain exited because it does not match this server; \
                 not respawning until it is replaced"
            ),
        }
        loop {
            tokio::select! {
                _ = tokio::time::sleep(self.config.parked_entry_poll) => {
                    if entry_identity(&self.config.entry) != installed {
                        log::info!("brain supervisor: the brain entry changed; respawning");
                        break;
                    }
                }
                _ = self.restart_signal.notified() => {
                    // A stale wake-up from a restart already satisfied is not one.
                    if self.restart_requested.load(Ordering::SeqCst) {
                        log::info!("brain supervisor: an admin restarted the brain; respawning");
                        break;
                    }
                }
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
            }
        }
        self.parked.store(false, Ordering::SeqCst);
        *self.park_reason.lock() = None;
        self.startup_changed();
        self.backoff.lock().await.reset();
    }

    /// Claim the startup decision for the next operator start (ADR-0260 §4.2):
    /// what it skips, with its one-shots claimed for this boot id.
    fn claim_startup_decision(&self) -> Option<StartupDecision> {
        let startup = self.startup.as_ref()?;
        let boot_id = format!("brain-{}", uuid::Uuid::new_v4());
        let decision = startup.begin_boot(&boot_id, &LaunchOverrides::default(), now_ms());
        if decision.skip_user_plugins || !decision.plugins.is_empty() || decision.replays_held {
            log::warn!(
                "brain supervisor: this start holds {} ({}): user plugins {}, {} plugin(s) held by name, interrupted work {}",
                decision.mode.as_str(),
                decision.reason_class().as_str(),
                if decision.skip_user_plugins { "skipped" } else { "admitted" },
                decision.plugins.len(),
                if decision.replays_held { "held" } else { "resumed" },
            );
        }
        *self.decision.lock() = Some(decision.clone());
        // Kept before telling anyone, so a reader the change wakes finds it.
        startup.notify_changed();
        Some(decision)
    }

    /// One unhealthy operator start (ADR-0260 §5): blame what it was
    /// activating, count it, and spend the budget. Answers whether to park.
    fn note_unhealthy_start(&self, now: i64) -> bool {
        let Some(startup) = &self.startup else {
            return false;
        };
        let decision = self.decision.lock().clone();
        let held = match decision.as_ref() {
            Some(decision) => startup
                .attribute_failed_boot(Some(&decision.boot_id), now)
                .unwrap_or_else(|error| {
                    log::warn!("brain supervisor: blaming the failed start failed: {error}");
                    Vec::new()
                }),
            None => Vec::new(),
        };
        for (plugin, state) in &held {
            log::warn!(
                "brain supervisor: plugin {plugin} was activating when the brain failed; the next start holds it ({state:?})"
            );
        }
        let in_window = {
            let mut starts = self.unhealthy_starts.lock();
            starts.retain(|at| *at <= now && now - at <= HEALTH_WINDOW_MS);
            starts.push(now);
            starts.len()
        };
        if in_window < UNHEALTHY_STARTS_BUDGET {
            return false;
        }
        // The start already skipped every user plugin: respawning it again
        // would fail the same way.
        if decision
            .as_ref()
            .is_some_and(|decision| decision.mode != StartupMode::Normal)
        {
            return true;
        }
        if held.is_empty() {
            match startup.enter_budget_safe_boot(now) {
                Ok(true) => log::error!(
                    "brain supervisor: {in_window} unhealthy starts in ten minutes and no plugin to blame; \
                     the next start is safe boot (user plugins and interrupted work held). \
                     `cognia-server recovery safe-boot off` leaves it"
                ),
                Ok(false) => {}
                Err(error) => {
                    log::error!("brain supervisor: entering safe boot failed: {error}")
                }
            }
        }
        false
    }

    /// The operator brain's runtimes are up: its plugin boot reached its ready
    /// point, so spend the one-shots it claimed. A plugin runtime that failed
    /// to start did not activate its plugins, so nothing is spent.
    fn finish_startup_boot(&self, health: &ws_bridge::BrainRuntimeHealth) {
        let Some(startup) = &self.startup else {
            return;
        };
        if health
            .failed
            .iter()
            .any(|runtime| runtime == "plugin-runtime")
        {
            return;
        }
        let Some(boot_id) = self
            .decision
            .lock()
            .as_ref()
            .map(|decision| decision.boot_id.clone())
        else {
            return;
        };
        if let Err(error) = startup.reached_ready(&boot_id, now_ms()) {
            log::warn!("brain supervisor: spending the start's one-shots failed: {error}");
        }
    }

    async fn spawn_once(
        &self,
    ) -> Result<
        (
            tokio::process::Child,
            Option<cognia_companion::person_partition::PersonChildGeneration>,
            StartupEvidence,
            Option<person_isolation::Isolation>,
        ),
        String,
    > {
        if self.is_stopping() {
            return Err("brain startup cancelled by shutdown".into());
        }
        if !self.config.entry.exists() {
            return Err(format!(
                "brain entry not found at {} (check {BRAIN_ENTRY_ENV})",
                self.config.entry.display()
            ));
        }
        let config = self
            .runtime_config
            .get_or_init(|| RuntimeConfig::from_env(RuntimeRole::Brain))
            .clone()
            .map_err(|error| error.to_string())?;
        // One decision per spawn: a Bun spawn that falls back to Node below is
        // still the same start.
        let decision = self
            .claim_startup_decision()
            .and_then(|decision| serde_json::to_string(&decision).ok());
        // An isolated worker uses the immutable Node executable in its
        // mount namespace. Never probe or launch an alternate host runtime.
        let isolate = self.person && cognia_core::deployment::deployment_mode()
            == cognia_core::deployment::DeploymentMode::MultiTenant;
        let mut bun = if isolate || self.bun_disabled.load(Ordering::SeqCst) {
            None
        } else {
            match tokio::task::spawn_blocking(move || config.preferred_bun())
                .await
                .map_err(|error| error.to_string())?
            {
                Ok(runtime) => runtime,
                Err(error) => {
                    log::warn!("brain: {error}; falling back to Node");
                    self.bun_disabled.store(true, Ordering::SeqCst);
                    None
                }
            }
        };
        loop {
            if self.is_stopping() {
                return Err("brain startup cancelled by shutdown".into());
            }
            let executable = if let Some(runtime) = &bun {
                log::info!("brain: starting Bun {}", runtime.version);
                runtime.executable.clone()
            } else {
                cognia_core::node_runtime::node_executable().map_err(|error| error.to_string())?
            };
            let generation = self
                .person_authority
                .as_ref()
                .and_then(|authority| authority.begin_child());
            if isolate {
                verify_person_data_disk(&self.config.data_dir)?;
            }
            let startup = StartupEvidence::capture();
            let token = self.mint_token()?;
            let (mut cmd, isolation) = if isolate {
                let (cmd, guard) = person_isolation::Isolation::prepare(
                    &self.config.data_dir,
                    &self.config.local_account_id,
                    &self.config.entry,
                    self.config.node_extra_ca_certs.as_deref(),
                    &self.config.server_url,
                )?;
                (cmd, Some(guard))
            } else {
                (Command::new(&executable), None)
            };
            if let Some(runtime) = &bun {
                cmd.args(runtime.kind.launch_args());
            }
            cognia_exec_sandbox::proc_group::apply_process_group(&mut cmd);
            if self.person_authority.is_some() && !isolate {
                // ADR-0272 F05: person brains never inherit the parent Host environment
                // (COGNIA_MASTER_KEY, collab service credentials, Docker/SSH/cloud secrets)
                // or any open parent file descriptors >= 3.
                cmd.env_clear();
                for (k, v) in minimal_person_brain_env(
                    &self.config.data_dir,
                    |key| std::env::var(key).ok(),
                ) {
                    cmd.env(k, v);
                }
                cognia_exec_sandbox::proc_group::apply_close_inherited_fds(&mut cmd);
            }
            cmd.arg(&self.config.entry)
                .arg("serve")
                .stdin(Stdio::piped())
                .env("COGNIA_BRAIN_PARENT_PIPE", "1")
                .env(
                    STOP_GRACE_ENV,
                    self.config.stop_grace.as_millis().to_string(),
                )
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            cmd.env_remove("COGNIA_BRAIN_PROFILE");
            cmd.env_remove("COGNIA_PERSON_EXECUTION"); // P6d never inherit the operator environment.
            cmd.env_remove("COGNIA_PERSON_CHAT"); // P6c is advertised only by this supervisor.
            cmd.env_remove("COGNIA_HOST_BOOTED_AT"); // ADR-0253 §7: only this supervisor says when the Host started.
                                                     // ADR-0260: only this supervisor hands a start its decision.
            cmd.env_remove(STARTUP_DECISION_ENV);
            cmd.env_remove(RECOVERY_DIR_ENV);
            if let (Some(decision), Some(dir)) = (&decision, &self.config.recovery_dir) {
                cmd.env(STARTUP_DECISION_ENV, decision);
                cmd.env(RECOVERY_DIR_ENV, dir);
            }
            if withhold_unpaired_collab_url(
                std::env::var("COGNIA_COLLAB_URL").ok().as_deref(),
                std::env::var("COGNIA_COLLAB_ORG_ID").ok().as_deref(),
            ) {
                cmd.env_remove("COGNIA_COLLAB_URL");
            }
            for (k, v) in self.child_env(&token).await {
                cmd.env(k, v);
            }
            if isolate {
                // Paths on the Host are unreachable inside the new mount
                // namespace. Do not mirror member output to operator logs.
                cmd.env("PATH", "/usr/local/bin")
                    .env("NODE_ENV", "production")
                    .env("LANG", "C.UTF-8")
                    .env("HOME", "/member")
                    .env("TMPDIR", "/tmp")
                    .env("COGNIA_DATA_DIR", "/member")
                    .env("NODE_EXTRA_CA_CERTS", "/run/cognia/tls.pem")
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
            }
            if self.is_stopping() {
                return Err("brain startup cancelled by shutdown".into());
            }
            #[cfg(target_os = "windows")]
            {
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }

            match cmd.spawn() {
                Ok(child) => {
                    self.bun_active.store(bun.is_some(), Ordering::SeqCst);
                    return Ok((child, generation, startup, isolation));
                }
                Err(error) if bun.is_some() => {
                    log::warn!("brain: Bun spawn failed: {error}; falling back to Node");
                    self.bun_disabled.store(true, Ordering::SeqCst);
                    bun = None;
                }
                Err(error) => {
                    return Err(format!(
                        "failed to spawn brain with Node.js at {}: {error}",
                        executable.display()
                    ))
                }
            }
        }
    }
    async fn supervise_child(
        &self,
        mut child: tokio::process::Child,
        // Owned by this future: exit and cancellation invalidate authority
        // before run() can park, back off or start a successor.
        mut generation: Option<cognia_companion::person_partition::PersonChildGeneration>,
        shutdown: &mut watch::Receiver<bool>,
        startup: StartupEvidence,
    ) -> ChildOutcome {
        self.running.store(true, Ordering::SeqCst);
        let child_pid = child.id();
        // Child::wait closes its stdin before polling. Retain the pipe here
        // so only the supervisor's shutdown (or Host exit) sends EOF.
        let shutdown_pipe = child.stdin.take();
        let mut refusals = ws_bridge::subscribe_refusals();
        refusals.mark_unchanged();
        let mut refused = false;
        let mut outcome = ChildOutcome::Unhealthy;
        let mut unresponsive = ws_bridge::watch_unresponsive(&self.config.local_account_id);
        // ADR-0260 §5: the required runtimes' deadline runs from the hello.
        let mut hello_at: Option<Instant> = None;
        let mut runtimes_ready = false;
        let mut runtime_tick = tokio::time::interval(RUNTIME_READY_POLL);
        self.restart_count.fetch_add(1, Ordering::SeqCst);

        // Pipe child output to the server log, keeping the level the child
        // claimed instead of flattening every line to INFO.
        if let Some(stdout) = child.stdout.take() {
            tokio::spawn(relay_brain_output(
                stdout,
                log::Level::Info,
                |level, message| log::log!(level, "[brain] {message}"),
            ));
        }
        if let Some(stderr) = child.stderr.take() {
            // Anything on stderr is a warning at minimum even when the child
            // left it untagged; a tagged ERROR still lands as one.
            tokio::spawn(relay_brain_output(
                stderr,
                log::Level::Warn,
                |level, message| {
                    log::log!(level.min(log::Level::Warn), "[brain.stderr] {message}")
                },
            ));
        }

        let mut ready_rx = ws_bridge::subscribe_bridge_ready();
        let mut was_ready = self.connected();
        let mut person_ready_tick = tokio::time::interval(Duration::from_millis(50));
        let ready_deadline = tokio::time::sleep(self.config.ready_timeout);
        tokio::pin!(ready_deadline);
        let mut ready_watchdog = ReadyWatchdog::default();
        let mut refresh_ticker = tokio::time::interval(TOKEN_REFRESH_INTERVAL);
        refresh_ticker.tick().await; // consume the immediate tick

        loop {
            tokio::select! {
                status = child.wait() => {
                    // Revoke as soon as exit is observed, before any await
                    // while updating backoff or preparing the successor.
                    was_ready |= generation.take().is_some_and(|generation| generation.revoke());
                    was_ready |= !self.person && startup.was_accepted();
                    match &status {
                        Ok(s) => log::warn!("brain exited: {s}"),
                        Err(e) => log::error!("brain wait error: {e}"),
                    }
                    if refused || (!self.person && startup.was_refused())
                        || status
                            .as_ref()
                            .is_ok_and(|s| s.code() == Some(BRAIN_REFUSED_EXIT_CODE))
                    {
                        outcome = ChildOutcome::Refused;
                        break;
                    }
                    if self.restart_requested.load(Ordering::SeqCst) {
                        outcome = ChildOutcome::Restarted;
                        break;
                    }
                    // Any exit is a failure for backoff purposes; a healthy
                    // run reset the counter at hello time, so a single crash
                    // after a long healthy run respawns immediately.
                    if !was_ready && self.bun_active.load(Ordering::SeqCst) {
                        // The failed child has been reaped and its authority revoked.
                        // Never replay a running brain on a different runtime.
                        cognia_exec_sandbox::proc_group::kill_process_group(child_pid);
                        self.bun_disabled.store(true, Ordering::SeqCst);
                        self.backoff.lock().await.reset();
                        log::warn!("brain: Bun exited before ready; falling back to Node");
                        outcome = ChildOutcome::RuntimeFallback;
                    } else {
                        self.backoff.lock().await.note_failure(Instant::now());
                    }
                    break;
                }

                // The server refused this child. One built before it could
                // read `hello_refused` keeps reconnecting into the same
                // refusal, so stop it here instead of waiting out the
                // watchdog.
                changed = refusals.changed(), if !self.person && !refused && !was_ready => {
                    if changed.is_err() || ws_bridge::brain_refusal().is_none() {
                        continue;
                    }
                    refused = true;
                    cognia_exec_sandbox::proc_group::kill_process_group(child_pid);
                    let _ = child.start_kill();
                    // Loop continues; child.wait() observes the kill.
                }

                changed = ready_rx.changed(), if !self.person && !was_ready => {
                    if changed.is_err() {
                        continue;
                    }
                    if *ready_rx.borrow() {
                        was_ready = true;
                        self.backoff.lock().await.reset();
                        log::info!("brain supervisor: bridge hello received — brain ready");
                        // Work released before this hello reaches the brain now.
                        self.release_replays();
                    }
                }

                _ = person_ready_tick.tick(), if self.person && !was_ready => {
                    if self.connected() { was_ready = true; self.backoff.lock().await.reset(); }
                }

                _ = &mut ready_deadline, if ready_watchdog.is_armed(was_ready) => {
                    was_ready |= generation.as_ref().is_some_and(|generation| generation.was_admitted());
                    was_ready |= !self.person && startup.was_accepted();
                    if was_ready { continue; }
                    was_ready |= generation.take().is_some_and(|generation| generation.revoke());
                    ready_watchdog.mark_fired();
                    log::error!(
                        "brain did not complete the bridge hello within {}s; killing",
                        self.config.ready_timeout.as_secs()
                    );
                    cognia_exec_sandbox::proc_group::kill_process_group(child_pid);
                    let _ = child.start_kill();
                    // Loop continues; child.wait() observes the kill.
                }

                // ADR-0260 §5: three heartbeats in a row unanswered. The
                // bridge closed the socket; a blocked brain never comes back.
                () = unresponsive.reported(), if was_ready => {
                    log::error!("brain supervisor: the brain stopped answering heartbeats; killing it");
                    cognia_exec_sandbox::proc_group::kill_process_group(child_pid);
                    let _ = child.start_kill();
                }

                // ADR-0260 §5: required runtimes must start within the
                // deadline after the hello.
                _ = runtime_tick.tick(), if was_ready && !runtimes_ready => {
                    let health = self.runtime_health();
                    if let Some(report) = health.as_ref().filter(|report| report.required_ready()) {
                        runtimes_ready = true;
                        self.finish_startup_boot(report);
                        continue;
                    }
                    let since = *hello_at.get_or_insert_with(Instant::now);
                    if since.elapsed() >= self.config.runtime_ready_timeout {
                        runtimes_ready = true; // fire once; the kill ends this child
                        log::error!(
                            "brain supervisor: required runtimes were not running {} s after the hello (failed: {:?}, restarting: {:?}); killing the brain",
                            self.config.runtime_ready_timeout.as_secs(),
                            health.as_ref().map(|report| &report.failed_required),
                            health.as_ref().map(|report| &report.restarting_required),
                        );
                        cognia_exec_sandbox::proc_group::kill_process_group(child_pid);
                        let _ = child.start_kill();
                    }
                }

                // An admin asked for a fresh brain.
                _ = self.restart_signal.notified() => {
                    if !self.restart_requested.load(Ordering::SeqCst) { continue; }
                    log::info!("brain supervisor: an admin restarted the brain; killing it");
                    cognia_exec_sandbox::proc_group::kill_process_group(child_pid);
                    let _ = child.start_kill();
                }

                _ = refresh_ticker.tick() => {
                    match self.mint_token() {
                        Ok(token) => {
                            let refreshed = if self.person { ws_bridge::send_account_token_refresh(&self.config.local_account_id, token) }
                                else { ws_bridge::send_token_refresh(token) };
                            if let Err(e) = refreshed {
                                log::warn!("brain supervisor: token refresh not delivered: {e}");
                            }
                        }
                        Err(e) => log::error!("brain supervisor: token re-mint failed: {e}"),
                    }
                }

                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        drop(generation.take());
                        let managed = shutdown_pipe.is_some();
                        drop(shutdown_pipe);
                        let grace = if was_ready { self.config.stop_grace } else { UNREADY_STOP_GRACE };
                        if !managed || !matches!(
                            tokio::time::timeout(grace, child.wait()).await,
                            Ok(Ok(_))
                        ) {
                            log::warn!("brain supervisor: shutdown deadline reached, killing child");
                            cognia_exec_sandbox::proc_group::kill_process_group(child_pid);
                            let _ = child.start_kill();
                            let _ = child.wait().await;
                        }
                        outcome = ChildOutcome::Shutdown;
                        break;
                    }
                }
            }
        }

        self.running.store(false, Ordering::SeqCst);
        outcome
    }

}

/// The worker's data disk and the agent's project volume are separate.
pub(crate) fn verify_person_data_disk(root: &std::path::Path) -> Result<(), &'static str> {
    use cognia_external_agent::person_workspace::*;
    let bytes = person_workspace_max_bytes().map_err(|_| "person_workspace_unavailable")?;
    verify_storage_limit(root, bytes, PERSON_WORKSPACE_ENTRY_LIMIT as u64)
        .map_err(|_| "person_data_disk_unverified")
}

/// Minimal allowlisted environment for a multi-tenant person brain (ADR-0272 F05).
/// Explicitly strips `COGNIA_MASTER_KEY`, collab/cloud/Docker/SSH secrets, and
/// binds `HOME` + `TMPDIR` to the member's own partition directory.
pub(crate) fn minimal_person_brain_env(
    partition_data_dir: &std::path::Path,
    parent_lookup: impl Fn(&str) -> Option<String>,
) -> Vec<(String, String)> {
    const SAFE_PASSTHROUGH: [&str; 5] = ["PATH", "LANG", "LC_ALL", "TZ", "NODE_ENV"];
    let mut out = Vec::new();
    for key in SAFE_PASSTHROUGH {
        if let Some(val) = parent_lookup(key) {
            if !val.is_empty() {
                out.push((key.to_string(), val));
            }
        }
    }
    let home_dir = partition_data_dir.join("home");
    let tmp_dir = partition_data_dir.join("tmp");
    let _ = std::fs::create_dir_all(&home_dir);
    let _ = std::fs::create_dir_all(&tmp_dir);
    out.push(("HOME".into(), home_dir.to_string_lossy().into_owned()));
    out.push(("TMPDIR".into(), tmp_dir.to_string_lossy().into_owned()));
    out
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use cognia_companion::{
        deny_list::DenyList, desktop_messages_bridge::DesktopMessagesBridge,
        desktop_writes_bridge::DesktopWritesBridge, event_bus::EventBus,
        idempotency::IdempotencyCache, push::PushTokenRegistry, rate_limit::RateLimiter,
        sync_bridge::SyncBridge, sync_registry::SyncTableRegistry, CompanionState,
    };
    use parking_lot::RwLock;

    #[cfg(unix)]
    #[tokio::test]
    async fn bun_startup_failure_and_watchdog_fall_back_to_node() {
        use std::os::unix::fs::PermissionsExt;
        let _guard = cognia_companion::ws_bridge::test_support::lock_slot().await;
        cognia_companion::ws_bridge::test_support::clear_socket_for_testing();
        for body in ["exit 9", "exec sleep 30"] {
            let dir = tempfile::tempdir().unwrap();
            let bun = dir.path().join("bun");
            std::fs::write(&bun, format!("#!/bin/sh\nif [ \"$1\" = --eval ]; then printf cognia-bun:1.4.0; exit; fi\n{body}\n")).unwrap();
            std::fs::set_permissions(&bun, std::fs::Permissions::from_mode(0o700)).unwrap();
            let marker = dir.path().join("node-started");
            let entry = dir.path().join("brain.mjs");
            std::fs::write(&entry, format!("import fs from 'node:fs'; fs.writeFileSync({},process.versions.bun?'bun':'node');setInterval(()=>{{}},1000);", serde_json::to_string(&marker).unwrap())).unwrap();
            let supervisor =
                BrainSupervisor::new(test_config(entry, Duration::from_millis(150)), test_state());
            supervisor
                .runtime_config
                .set(RuntimeConfig::parse(Some("bun"), Some(bun)))
                .unwrap();
            let task = supervisor.start();
            let started = tokio::time::timeout(Duration::from_secs(5), async {
                while !marker.exists() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await;
            supervisor.shutdown();
            tokio::time::timeout(Duration::from_secs(3), task)
                .await
                .unwrap()
                .unwrap();
            started.expect("Node fallback did not start");
            assert_eq!(std::fs::read_to_string(marker).unwrap(), "node");
            assert!(supervisor.bun_disabled.load(Ordering::SeqCst));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_during_bun_probe_does_not_launch_a_brain() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bun = dir.path().join("bun");
        let probing = dir.path().join("probing");
        let launched = dir.path().join("launched");
        std::fs::write(&bun, format!("#!/bin/sh\nif [ \"$1\" = --eval ]; then touch '{}'; sleep 0.15; printf cognia-bun:1.4.0; exit; fi\ntouch '{}'\n", probing.display(), launched.display())).unwrap();
        std::fs::set_permissions(&bun, std::fs::Permissions::from_mode(0o700)).unwrap();
        let entry = dir.path().join("brain.mjs");
        std::fs::write(&entry, "unused").unwrap();
        let supervisor =
            BrainSupervisor::new(test_config(entry, Duration::from_secs(1)), test_state());
        supervisor
            .runtime_config
            .set(RuntimeConfig::parse(Some("bun"), Some(bun)))
            .unwrap();
        let owner = supervisor.clone();
        let task = tokio::spawn(async move { owner.spawn_once().await });
        tokio::time::timeout(Duration::from_secs(3), async {
            while !probing.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        supervisor.shutdown();
        assert!(matches!(task.await.unwrap(), Err(error) if error.contains("cancelled")));
        assert!(!launched.exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bun_contract_refusal_still_parks_instead_of_falling_back() {
        use std::os::unix::fs::PermissionsExt;
        let _guard = cognia_companion::ws_bridge::test_support::lock_slot().await;
        cognia_companion::ws_bridge::test_support::clear_socket_for_testing();
        let dir = tempfile::tempdir().unwrap();
        let bun = dir.path().join("bun");
        std::fs::write(
            &bun,
            "#!/bin/sh\nif [ \"$1\" = --eval ]; then printf cognia-bun:1.4.0; exit; fi\nexit 78\n",
        )
        .unwrap();
        std::fs::set_permissions(&bun, std::fs::Permissions::from_mode(0o700)).unwrap();
        let entry = dir.path().join("brain.mjs");
        std::fs::write(&entry, "throw new Error('Node fallback must not run')").unwrap();
        let supervisor =
            BrainSupervisor::new(test_config(entry, Duration::from_secs(1)), test_state());
        supervisor
            .runtime_config
            .set(RuntimeConfig::parse(Some("bun"), Some(bun)))
            .unwrap();
        let task = supervisor.start();
        let parked = tokio::time::timeout(Duration::from_secs(5), async {
            while !supervisor.parked.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        supervisor.shutdown();
        tokio::time::timeout(Duration::from_secs(3), task)
            .await
            .unwrap()
            .unwrap();
        parked.expect("refusal must park the supervisor");
        assert!(!supervisor.bun_disabled.load(Ordering::SeqCst));
        assert_eq!(supervisor.status().restart_count, 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn admission_and_refusal_survive_exit_before_the_watch_branch_is_polled() {
        let _guard = cognia_companion::ws_bridge::test_support::lock_slot().await;
        for refused in [false, true] {
            cognia_companion::ws_bridge::test_support::clear_socket_for_testing();
            cognia_companion::ws_bridge::test_support::clear_refusal_for_testing();
            let supervisor = BrainSupervisor::new(
                test_config(PathBuf::new(), Duration::from_secs(1)),
                test_state(),
            );
            supervisor.bun_active.store(true, Ordering::SeqCst);
            let evidence = StartupEvidence::capture();
            if refused {
                cognia_companion::ws_bridge::test_support::refuse_for_testing("contract_mismatch");
            } else {
                let _socket = cognia_companion::ws_bridge::test_support::install_socket_for_testing(
                    &supervisor.state,
                );
                cognia_companion::ws_bridge::test_support::clear_socket_for_testing();
            }
            // Both readiness transitions already happened before select! polls.
            let child = Command::new("/bin/sh")
                .args(["-c", "exit 1"])
                .spawn()
                .unwrap();
            let (_tx, mut shutdown) = watch::channel(false);
            let outcome = supervisor
                .supervise_child(child, None, &mut shutdown, evidence)
                .await;
            assert_eq!(
                outcome,
                if refused {
                    ChildOutcome::Refused
                } else {
                    ChildOutcome::Unhealthy
                }
            );
            assert!(!supervisor.bun_disabled.load(Ordering::SeqCst));
        }
        cognia_companion::ws_bridge::test_support::clear_refusal_for_testing();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn person_admission_is_fenced_and_retained_after_disconnect() {
        let _guard = cognia_companion::ws_bridge::test_support::lock_slot().await;
        let supervisor = BrainSupervisor::new_person(
            test_config(PathBuf::new(), Duration::from_secs(1)),
            test_state(),
        );
        let authority = supervisor.person_authority.as_ref().unwrap();
        let generation = authority.begin_child().unwrap();
        let id = authority.current().unwrap();
        assert!(authority.admit(&id, || {}));
        assert!(generation.was_admitted());
        supervisor.bun_active.store(true, Ordering::SeqCst);
        let child = Command::new("/bin/sh")
            .args(["-c", "exit 1"])
            .spawn()
            .unwrap();
        let (_tx, mut shutdown) = watch::channel(false);
        assert_eq!(
            supervisor
                .supervise_child(
                    child,
                    Some(generation),
                    &mut shutdown,
                    StartupEvidence::capture()
                )
                .await,
            ChildOutcome::Unhealthy
        );
        assert!(!supervisor.bun_disabled.load(Ordering::SeqCst));
        assert!(!authority.accepts(&id));
        assert!(!authority.begin_child().unwrap().was_admitted());
    }
    pub(crate) fn test_state() -> SharedState {
        Arc::new(CompanionState {
            secret: RwLock::new(b"test-secret-32-bytes-exactly____".to_vec()),
            deny_list: Arc::new(DenyList::new()),
            renderer: None,
            runtime: cognia_companion::runtime::unwired(),
            idempotency: Arc::new(IdempotencyCache::new()),
            event_bus: EventBus::new(),
            sync_bridge: SyncBridge::new(),
            desktop_messages_bridge: DesktopMessagesBridge::new(),
            desktop_writes_bridge: DesktopWritesBridge::new(),
            sync_registry: SyncTableRegistry::with_defaults(),
            rate_limiter: RateLimiter::with_defaults(),
            push_tokens: PushTokenRegistry::new(),
        })
    }

    pub(crate) fn test_config(entry: PathBuf, ready_timeout: Duration) -> BrainConfig {
        BrainConfig {
            entry,
            server_url: "https://127.0.0.1:7890".into(),
            bridge_url: "wss://127.0.0.1:7890/internal/bridge".into(),
            data_dir: PathBuf::from("/data"),
            local_account_id: "local_acct_a".into(),
            account_content_key: "11".repeat(32),
            host_id: "host-test".into(),
            tls_fingerprint: "ff00".into(),
            node_extra_ca_certs: Some(PathBuf::from("/data/cognia/companion/tls.pem")),
            ready_timeout,
            runtime_ready_timeout: RUNTIME_READY_TIMEOUT,
            stop_grace: Duration::from_secs(4),
            parked_entry_poll: Duration::from_millis(50),
            recovery_dir: None,
        }
    }

    #[test]
    fn a_collab_url_reaches_the_brain_only_with_its_org_id() {
        assert!(withhold_unpaired_collab_url(Some("http://collab:8080"), None));
        assert!(withhold_unpaired_collab_url(Some("http://collab:8080"), Some("  ")));
        assert!(!withhold_unpaired_collab_url(Some("http://collab:8080"), Some("org_acme")));
        assert!(!withhold_unpaired_collab_url(None, None));
        assert!(!withhold_unpaired_collab_url(Some(""), None));
        // An org id alone stays: `cognia serve` names that misconfiguration.
        assert!(!withhold_unpaired_collab_url(None, Some("org_acme")));
    }

    #[tokio::test]
    async fn p6d_execution_advertisement_requires_conforming_pool_and_is_person_only() {
        use cognia_companion::{environment_pool, host_surface_gate};
        let _slot = ws_bridge::test_support::lock_slot().await;
        struct Restore(Option<environment_pool::PoolServices>, Option<std::ffi::OsString>, Option<std::ffi::OsString>);
        impl Drop for Restore { fn drop(&mut self) {
            environment_pool::uninstall(); if let Some(pool) = self.0.take() { environment_pool::install(pool); }
            for (key, value) in [("COGNIA_EXECUTION",self.1.take()),("COGNIA_PERSON_EXECUTION",self.2.take())] {
                match value { Some(value) => unsafe { std::env::set_var(key,value) }, None => unsafe { std::env::remove_var(key) } }
            }
        } }
        let _restore = Restore(environment_pool::installed(),std::env::var_os("COGNIA_EXECUTION"),std::env::var_os("COGNIA_PERSON_EXECUTION"));
        unsafe { std::env::set_var("COGNIA_EXECUTION","enabled"); std::env::set_var("COGNIA_PERSON_EXECUTION","forged-parent"); }
        let config = test_config(PathBuf::from("brain.mjs"), Duration::from_secs(1));
        let operator = BrainSupervisor::new(config.clone(),test_state());
        let person = BrainSupervisor::new_person(config,test_state());
        let advertised = |env: Vec<(String,String)>| env.into_iter().find(|(key,_)| key == "COGNIA_PERSON_EXECUTION").map(|(_,value)| value);
        environment_pool::uninstall();
        assert_eq!(advertised(person.child_env("token").await),None);
        environment_pool::install(environment_pool::person_pool_test_support(vec![serde_json::from_value(serde_json::json!("container")).unwrap()]));
        assert!(!host_surface_gate::person_execution_available().await);
        assert_eq!(advertised(person.child_env("token").await),None);
        // The tier helper pins VM/container as insufficient for this local path.
        environment_pool::install(environment_pool::person_pool_test_support(vec![
            serde_json::from_value(serde_json::json!("gvisor")).unwrap()]));
        assert_eq!(advertised(person.child_env("token").await),Some("sandboxed".into()));
        assert_eq!(advertised(operator.child_env("token").await),None);
        environment_pool::install(environment_pool::person_remote_pool_test_support(vec![
            serde_json::from_value(serde_json::json!("gvisor")).unwrap()]));
        assert!(!host_surface_gate::person_execution_available().await);
        assert_eq!(advertised(person.child_env("token").await),None);
        environment_pool::install(environment_pool::person_pool_test_support(vec![
            serde_json::from_value(serde_json::json!("gvisor")).unwrap()]));
        unsafe { std::env::set_var("COGNIA_EXECUTION","disabled"); }
        assert_eq!(advertised(person.child_env("token").await),None);
        assert!(include_str!("brain.rs").contains("cmd.env_remove(\"COGNIA_PERSON_EXECUTION\")"));
    }

    #[tokio::test]
    async fn p6c_person_supervisor_advertises_tool_less_chat_with_distinct_scope_and_profile() {
        let _slot = ws_bridge::test_support::lock_slot().await;
        let config = test_config(PathBuf::from("brain.mjs"), Duration::from_secs(1));
        let state = test_state();
        let operator = BrainSupervisor::new(config.clone(), state.clone());
        assert_eq!(operator.child_env("token").await, build_brain_env(&config, "token"));
        let person = BrainSupervisor::new_person(config.clone(), state);
        let _generation = person.person_authority().unwrap().begin_child().unwrap();
        let mut expected = build_brain_env(&config, "token");
        expected.push(("COGNIA_BRAIN_PROFILE".into(), "person".into()));
        expected.push(("COGNIA_PERSON_CHAT".into(), "tool-less".into()));
        expected.push(("COGNIA_HOST_BOOTED_AT".into(), cognia_companion::person_partition::host_booted_at_ms().to_string()));
        assert_eq!(person.child_env("token").await, expected);
        let token = person.mint_token().unwrap();
        assert!(cognia_companion::jwt::verify(&person.state.secret.read(), &token, "service").is_err());
        assert_eq!(cognia_companion::jwt::verify(&person.state.secret.read(), &token, "person-brain").unwrap().account_id, Some(config.local_account_id));
    }

    #[tokio::test]
    async fn p5_child_tokens_and_refresh_are_fenced_per_start_and_crash_respawn() {
        let _slot = ws_bridge::test_support::lock_slot().await;
        let config = test_config(PathBuf::from("missing-brain.mjs"), Duration::from_secs(1));
        let supervisor = BrainSupervisor::new_person(config.clone(), test_state());
        let authority = supervisor.person_authority().unwrap();
        let first_child = authority.begin_child().unwrap();
        let decode = |token: &str| cognia_companion::jwt::verify_person_brain(&supervisor.state.secret.read(), token).unwrap();
        let first = decode(&supervisor.mint_token().unwrap());
        let refresh = decode(&supervisor.mint_token().unwrap());
        assert_eq!(first.generation, refresh.generation);
        assert!(authority.accepts(&first.generation));
        // This guard is also dropped by run() on crash, watchdog kill and
        // cancelled supervision, before the backoff/respawn path.
        drop(first_child);
        assert!(!authority.accepts(&first.generation));
        assert!(supervisor.mint_token().is_err());
        let _second_child = authority.begin_child().unwrap();
        let second = decode(&supervisor.mint_token().unwrap());
        assert_ne!(second.generation, first.generation);
        assert!(!authority.accepts(&first.generation));
        assert_eq!(second.generation, decode(&supervisor.mint_token().unwrap()).generation);
        supervisor.shutdown();
        assert!(!authority.accepts(&second.generation));
        assert!(authority.begin_child().is_none(), "shutdown cannot race a new spawn into authority");
        let restarted = BrainSupervisor::new_person(config, test_state());
        let _new_child = restarted.person_authority().unwrap().begin_child().unwrap();
        let token = cognia_companion::jwt::verify_person_brain(&restarted.state.secret.read(), &restarted.mint_token().unwrap()).unwrap();
        assert_ne!(token.generation, second.generation, "persisted content key cannot revive a token on server restart");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn p5_exited_child_invalidates_auth_before_crash_respawn() {
        let _slot = ws_bridge::test_support::lock_slot().await;
        let supervisor = BrainSupervisor::new_person(test_config(PathBuf::from("unused"), Duration::from_secs(1)), test_state());
        let authority = supervisor.person_authority().unwrap();
        let child_generation = authority.begin_child().unwrap();
        let token = cognia_companion::jwt::verify_person_brain(&supervisor.state.secret.read(), &supervisor.mint_token().unwrap()).unwrap();
        let child = Command::new("/bin/sh").arg("-c").arg("exit 7").kill_on_drop(true).spawn().unwrap();
        let mut shutdown = supervisor.shutdown_rx.clone();
        assert_eq!(
            supervisor
                .supervise_child(
                    child,
                    Some(child_generation),
                    &mut shutdown,
                    StartupEvidence::capture()
                )
                .await,
            ChildOutcome::Unhealthy
        );
        assert!(!authority.accepts(&token.generation));
        let _respawn = authority.begin_child().unwrap();
        assert!(!authority.accepts(&token.generation));
        let refresh = cognia_companion::jwt::verify_person_brain(&supervisor.state.secret.read(), &supervisor.mint_token().unwrap()).unwrap();
        assert_ne!(refresh.generation, token.generation);
    }

    #[test]
    fn ready_watchdog_disarms_after_its_first_timeout() {
        let mut watchdog = ReadyWatchdog::default();

        assert!(watchdog.is_armed(false));
        watchdog.mark_fired();
        assert!(!watchdog.is_armed(false));
        assert!(!watchdog.is_armed(true));
    }

    #[test]
    fn build_brain_env_matches_the_canonical_contract() {
        let config = test_config(PathBuf::from("brain.mjs"), Duration::from_secs(90));
        let env = build_brain_env(&config, "tok-123");
        let expected_content_key = "11".repeat(32);
        let get = |k: &str| {
            env.iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("COGNIA_SERVER_URL"), Some("https://127.0.0.1:7890"));
        assert_eq!(get("COGNIA_SERVICE_TOKEN"), Some("tok-123"));
        assert_eq!(
            get("COGNIA_BRIDGE_URL"),
            Some("wss://127.0.0.1:7890/internal/bridge")
        );
        assert_eq!(get("COGNIA_TLS_FINGERPRINT"), Some("ff00"));
        assert_eq!(get("COGNIA_LOCAL_ACCOUNT_ID"), Some("local_acct_a"));
        assert_eq!(
            get("COGNIA_ACCOUNT_CONTENT_KEY"),
            Some(expected_content_key.as_str())
        );
        assert_eq!(get("COGNIA_HOST_ID"), Some("host-test"));
        assert!(get("COGNIA_DATA_DIR").is_some());
        assert!(get("NODE_EXTRA_CA_CERTS").unwrap().ends_with("tls.pem"));
    }

    #[test]
    fn for_port_derives_loopback_urls() {
        let c = BrainConfig::for_port(
            PathBuf::from("x.mjs"),
            7777,
            PathBuf::from("/d"),
            "a".into(),
            "22".repeat(32),
            "host-a".into(),
            "fp".into(),
            None,
        );
        assert_eq!(c.server_url, "https://127.0.0.1:7777");
        assert_eq!(c.bridge_url, "wss://127.0.0.1:7777/internal/bridge");
        // No CA path → no NODE_EXTRA_CA_CERTS entry.
        assert!(!build_brain_env(&c, "t")
            .iter()
            .any(|(k, _)| k == "NODE_EXTRA_CA_CERTS"));
    }

    /// A missing entry script fails spawn, advances backoff, and the loop
    /// stops promptly on shutdown — no panic, no hot loop.
    #[tokio::test]
    async fn missing_entry_fails_spawn_and_stops_on_shutdown() {
        let config = test_config(
            PathBuf::from("Z:/definitely/not/here/brain.mjs"),
            Duration::from_millis(200),
        );
        let sup = BrainSupervisor::new(config, test_state());
        let handle = sup.start();

        tokio::time::sleep(Duration::from_millis(300)).await;
        let status = sup.status();
        assert!(!status.running);
        assert_eq!(status.restart_count, 0, "spawn never succeeded");

        sup.shutdown();
        tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("loop must stop on shutdown")
            .expect("join");
    }

    /// A child that exits immediately is respawned with escalating backoff;
    /// the restart counter climbs. Requires node; skips gracefully without.
    #[tokio::test]
    async fn exiting_child_is_respawned_with_backoff() {
        if !cognia_external_agent::command_resolver::check_command_exists("node") {
            eprintln!("skip: node not on PATH");
            return;
        }
        // Readiness rides the process-global ws_bridge watch — hold the slot
        // lock so concurrent ws_bridge tests can't flip it mid-test.
        let _guard = cognia_companion::ws_bridge::test_support::lock_slot().await;
        cognia_companion::ws_bridge::test_support::clear_socket_for_testing();
        let tmp = tempfile::tempdir().expect("tempdir");
        let entry = tmp.path().join("exit-now.mjs");
        std::fs::write(&entry, "process.exit(3);\n").expect("write");

        let config = test_config(entry, Duration::from_secs(5));
        let sup = BrainSupervisor::new(config, test_state());
        let handle = sup.start();

        // First failure has zero backoff, second waits 250ms — within ~3s we
        // must observe at least 2 spawns.
        let mut spawns = 0;
        for _ in 0..60 {
            spawns = sup.status().restart_count;
            if spawns >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(spawns >= 2, "child must be respawned (saw {spawns})");

        sup.shutdown();
        tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("loop must stop on shutdown")
            .expect("join");
    }

    /// A child that never hellos is killed at the ready deadline and the
    /// supervisor moves on (restart counter climbs past it). Requires node.
    #[tokio::test]
    async fn never_ready_child_is_killed_by_the_watchdog() {
        if !cognia_external_agent::command_resolver::check_command_exists("node") {
            eprintln!("skip: node not on PATH");
            return;
        }
        // A concurrent ws_bridge test flipping READY would disarm the
        // watchdog under test — hold the slot lock for the duration.
        let _guard = cognia_companion::ws_bridge::test_support::lock_slot().await;
        cognia_companion::ws_bridge::test_support::clear_socket_for_testing();
        let tmp = tempfile::tempdir().expect("tempdir");
        let entry = tmp.path().join("sleep-forever.mjs");
        std::fs::write(&entry, "setInterval(() => {}, 60_000);\n").expect("write");

        let config = test_config(entry, Duration::from_millis(300));
        let sup = BrainSupervisor::new(config, test_state());
        let handle = sup.start();

        let mut spawns = 0;
        for _ in 0..100 {
            spawns = sup.status().restart_count;
            if spawns >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            spawns >= 2,
            "watchdog must kill the never-ready child so it respawns (saw {spawns})"
        );

        sup.shutdown();
        tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("loop must stop on shutdown")
            .expect("join");
    }

    /// Wait until `done(status)` holds, or fail after ~5 s.
    async fn wait_for(sup: &BrainSupervisor, what: &str, done: impl Fn(&BrainStatus) -> bool) {
        for _ in 0..100 {
            if done(&sup.status()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("timed out waiting for: {what} (status {:?})", sup.status());
    }

    /// A brain that exits with the refusal code is not respawned into the
    /// same refusal: the supervisor parks, and a replaced entry wakes it.
    /// Requires node.
    #[tokio::test]
    async fn a_refused_brain_parks_the_supervisor_until_the_brain_is_replaced() {
        if !cognia_external_agent::command_resolver::check_command_exists("node") {
            eprintln!("skip: node not on PATH");
            return;
        }
        let _guard = cognia_companion::ws_bridge::test_support::lock_slot().await;
        cognia_companion::ws_bridge::test_support::clear_socket_for_testing();
        cognia_companion::ws_bridge::test_support::clear_refusal_for_testing();
        let tmp = tempfile::tempdir().expect("tempdir");
        let entry = tmp.path().join("refused.mjs");
        std::fs::write(
            &entry,
            format!("process.exit({BRAIN_REFUSED_EXIT_CODE});\n"),
        )
        .expect("write");

        let sup = BrainSupervisor::new(
            test_config(entry.clone(), Duration::from_secs(5)),
            test_state(),
        );
        let handle = sup.start();
        wait_for(&sup, "parked after the refusal", |s| s.parked).await;
        // Well past the zero-backoff respawn: still one spawn.
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(
            sup.status().restart_count,
            1,
            "a refused build is not respawned"
        );
        assert!(!sup.status().running);

        // An update replaces the brain: the supervisor tries the new build.
        std::fs::write(&entry, "setInterval(() => {}, 60_000); // a newer build\n")
            .expect("rewrite");
        wait_for(&sup, "respawned after the entry changed", |s| {
            s.restart_count >= 2 && !s.parked
        })
        .await;

        sup.shutdown();
        tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("loop must stop on shutdown")
            .expect("join");
    }

    /// A brain from before `hello_refused` keeps reconnecting after the
    /// server refuses it; the supervisor stops it at the refusal instead of
    /// waiting out the ready watchdog, and parks. Requires node.
    #[tokio::test]
    async fn a_refusal_stops_a_brain_that_would_keep_reconnecting() {
        if !cognia_external_agent::command_resolver::check_command_exists("node") {
            eprintln!("skip: node not on PATH");
            return;
        }
        let _guard = cognia_companion::ws_bridge::test_support::lock_slot().await;
        cognia_companion::ws_bridge::test_support::clear_socket_for_testing();
        cognia_companion::ws_bridge::test_support::clear_refusal_for_testing();
        let tmp = tempfile::tempdir().expect("tempdir");
        let entry = tmp.path().join("reconnects-forever.mjs");
        std::fs::write(&entry, "setInterval(() => {}, 60_000);\n").expect("write");

        // A watchdog far longer than the test: only the refusal can stop it.
        let sup = BrainSupervisor::new(test_config(entry, Duration::from_secs(60)), test_state());
        let handle = sup.start();
        wait_for(&sup, "child running", |s| s.running).await;

        cognia_companion::ws_bridge::test_support::refuse_for_testing("contract_mismatch");
        wait_for(&sup, "parked after the refusal", |s| s.parked && !s.running).await;
        let status = sup.status();
        assert_eq!(status.restart_count, 1);
        assert_eq!(
            status.refusal.expect("refusal reported").reason,
            "contract_mismatch"
        );

        sup.shutdown();
        tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("loop must stop on shutdown")
            .expect("join");
        cognia_companion::ws_bridge::test_support::clear_refusal_for_testing();
    }

    #[test]
    fn a_bare_level_tag_sets_the_level_and_is_stripped() {
        let (level, message) =
            classify_brain_line("[WARN] [scheduler] queue is backed up", log::Level::Info);
        assert_eq!(level, log::Level::Warn);
        assert_eq!(message, "[scheduler] queue is backed up");
    }

    #[test]
    fn a_clock_and_icon_in_front_of_the_tag_are_stripped_too() {
        // What `packages/logging` prints when it thinks it owns a terminal.
        let (level, message) = classify_brain_line(
            "[3:34:42 PM] \u{2139}\u{fe0f} [INFO] [scheduler] Registered executor for task type: chat",
            log::Level::Warn,
        );
        assert_eq!(level, log::Level::Info);
        assert_eq!(
            message,
            "[scheduler] Registered executor for task type: chat"
        );
    }

    #[test]
    fn fatal_collapses_to_error() {
        let (level, message) = classify_brain_line("[FATAL] vault unreachable", log::Level::Info);
        assert_eq!(level, log::Level::Error);
        assert_eq!(message, "vault unreachable");
    }

    #[test]
    fn an_untagged_line_keeps_its_text_and_the_default_level() {
        // The CLI's own `serve:` writes carry no tag and must survive whole.
        let (level, message) = classify_brain_line(
            "serve: headless runtime started: a2ui-dispatch",
            log::Level::Info,
        );
        assert_eq!(level, log::Level::Info);
        assert_eq!(message, "serve: headless runtime started: a2ui-dispatch");

        let (level, message) = classify_brain_line("node:internal/errors stack", log::Level::Warn);
        assert_eq!(level, log::Level::Warn);
        assert_eq!(message, "node:internal/errors stack");
    }

    #[test]
    fn a_level_word_deep_in_the_message_is_not_a_tag() {
        let line =
            "serve: retry budget exhausted while draining the outbound queue, [INFO] follows";
        let (level, message) = classify_brain_line(line, log::Level::Info);
        assert_eq!(level, log::Level::Info);
        assert_eq!(message, line, "the message must not be truncated");
    }

    #[test]
    fn colour_does_not_hide_the_level_tag() {
        // `FORCE_COLOR` (the documented way to keep colour in `docker logs`)
        // makes the child paint its own tag. The CSI introducer is a `[`, so
        // an unstripped scan pairs it with the tag's `]` and walks past it.
        let (level, message) = classify_brain_line(
            "\x1b[31m[ERROR]\x1b[0m [gateway] upstream refused",
            log::Level::Info,
        );
        assert_eq!(level, log::Level::Error);
        assert_eq!(message, "[gateway] upstream refused");
    }

    #[test]
    fn stderr_lines_never_drop_below_warn() {
        // The supervisor floors stderr at WARN; an INFO tag must not demote it,
        // and an ERROR tag must still come through as an error.
        let (info, _) = classify_brain_line("[INFO] noise on stderr", log::Level::Warn);
        assert_eq!(info.min(log::Level::Warn), log::Level::Warn);
        let (error, _) = classify_brain_line("[ERROR] spawn failed", log::Level::Warn);
        assert_eq!(error.min(log::Level::Warn), log::Level::Error);
    }

    #[tokio::test]
    async fn output_is_relayed_in_pieces_that_keep_the_level_and_survives_bad_bytes() {
        let mut output = b"[ERROR] ".to_vec();
        output.extend(std::iter::repeat_n(b'x', 2 * MAX_LOG_LINE_BYTES));
        output.extend(b"\n\xff[WARN] odd bytes\nplain\n");
        let relayed = std::sync::Mutex::new(Vec::new());
        relay_brain_output(output.as_slice(), log::Level::Info, |level, message| {
            relayed.lock().unwrap().push((level, message.to_owned()));
        })
        .await;
        let relayed = relayed.into_inner().unwrap();
        let long: Vec<_> = relayed.iter().take(3).collect();
        assert!(long.iter().all(|(level, message)| {
            *level == log::Level::Error && message.len() <= MAX_LOG_LINE_BYTES
        }));
        let length: usize = long.iter().map(|(_, message)| message.len()).sum();
        assert_eq!(length, 2 * MAX_LOG_LINE_BYTES);
        assert_eq!(relayed[3..], [
            (log::Level::Warn, "odd bytes".to_owned()),
            (log::Level::Info, "plain".to_owned()),
        ]);
    }

    // ── ADR-0260 §5: the restart budget, with real child processes ──────

    fn node_available() -> bool {
        let found = cognia_external_agent::command_resolver::check_command_exists("node");
        if !found {
            eprintln!("skip: node not on PATH");
        }
        found
    }

    /// A supervisor that follows a startup policy in `dir`.
    fn budgeted(entry: PathBuf, dir: &std::path::Path) -> Arc<BrainSupervisor> {
        let mut config = test_config(entry, Duration::from_secs(5));
        config.recovery_dir = Some(dir.to_path_buf());
        BrainSupervisor::new(config, test_state())
    }

    fn decisions(log: &std::path::Path) -> Vec<StartupDecision> {
        std::fs::read_to_string(log)
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str(line).expect("a decision per start"))
            .collect()
    }

    async fn wait_parked(sup: &BrainSupervisor, reason: BrainParkReason) {
        for _ in 0..300 {
            if *sup.park_reason.lock() == Some(reason) && sup.status().parked {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("never parked for {reason:?} (status {:?})", sup.status());
    }

    /// The brain keeps exiting with nothing to blame: the second unhealthy
    /// start turns safe boot on, and a safe start that fails too parks.
    #[tokio::test]
    async fn an_exiting_brain_spends_the_budget_then_safe_boot_then_parks() {
        if !node_available() {
            return;
        }
        let _guard = ws_bridge::test_support::lock_slot().await;
        ws_bridge::test_support::clear_socket_for_testing();
        let tmp = tempfile::tempdir().unwrap();
        let log = tmp.path().join("decisions.ndjson");
        let entry = tmp.path().join("exits.mjs");
        std::fs::write(
            &entry,
            format!(
                "import fs from 'node:fs'\nfs.appendFileSync({log:?}, process.env.{STARTUP_DECISION_ENV} + '\\n')\nprocess.exit(3)\n"
            ),
        )
        .unwrap();
        let recovery = tmp.path().join("recovery");
        let sup = budgeted(entry, &recovery);
        let handle = sup.start();
        wait_parked(&sup, BrainParkReason::SafeBootFailed).await;

        let seen = decisions(&log);
        assert_eq!(seen.first().unwrap().mode, StartupMode::Normal);
        let last = seen.last().unwrap();
        assert_eq!(
            last.mode,
            StartupMode::Safe,
            "the budget turned safe boot on"
        );
        assert!(last.skip_user_plugins && last.replays_held);
        let status = StartupPolicyRuntime::new(&recovery).status(None, &LaunchOverrides::default());
        let safe_boot = status.policy.unwrap().safe_boot.expect("persists");
        assert_eq!(
            safe_boot.reason,
            cognia_observability::startup_policy::SafeBootReason::RestartBudget
        );
        let parked = sup.recovery_status();
        assert_eq!(parked.parked, Some(BrainParkReason::SafeBootFailed));
        assert!(parked.unhealthy_starts >= 3);
        let healthz = sup.status();
        assert_eq!(healthz.startup.unwrap().mode, StartupMode::Safe);

        // Parked means parked: no further spawn.
        let spawned = sup.status().restart_count;
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(sup.status().restart_count, spawned);

        sup.shutdown();
        tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .unwrap()
            .unwrap();
    }

    /// A brain that dies while a plugin is activating names it: the next start
    /// skips that plugin once instead of entering safe boot.
    #[tokio::test]
    async fn the_plugin_a_brain_was_activating_when_it_died_is_skipped_next_start() {
        if !node_available() {
            return;
        }
        let _guard = ws_bridge::test_support::lock_slot().await;
        ws_bridge::test_support::clear_socket_for_testing();
        let tmp = tempfile::tempdir().unwrap();
        let log = tmp.path().join("decisions.ndjson");
        let entry = tmp.path().join("dies-in-fault.mjs");
        std::fs::write(
            &entry,
            format!(
                "import fs from 'node:fs'\nimport path from 'node:path'\n\
                 const raw = process.env.{STARTUP_DECISION_ENV}\n\
                 fs.appendFileSync({log:?}, raw + '\\n')\n\
                 const decision = JSON.parse(raw)\n\
                 if (!decision.skipUserPlugins && !decision.plugins.some((p) => p.pluginId === 'fault')) {{\n\
                   const mark = {{ bootId: decision.bootId, pluginId: 'fault', phase: 'started', at: Date.now() }}\n\
                   fs.appendFileSync(path.join(process.env.{RECOVERY_DIR_ENV}, 'plugin-activations.ndjson'), JSON.stringify(mark) + '\\n')\n\
                 }}\n\
                 process.exit(3)\n"
            ),
        )
        .unwrap();
        let recovery = tmp.path().join("recovery");
        std::fs::create_dir_all(&recovery).unwrap();
        let sup = budgeted(entry, &recovery);
        let handle = sup.start();
        wait_parked(&sup, BrainParkReason::SafeBootFailed).await;

        let seen = decisions(&log);
        let skipped = seen
            .iter()
            .position(|decision| {
                decision
                    .plugins
                    .iter()
                    .any(|plugin| plugin.plugin_id == "fault")
            })
            .expect("a later start skips the plugin it died in");
        assert_eq!(
            seen[skipped].mode,
            StartupMode::Normal,
            "a suspect is skipped, not safe boot"
        );
        assert!(!seen[skipped].skip_user_plugins);
        // Only after a failure with nothing to blame does safe boot follow.
        assert_eq!(seen.last().unwrap().mode, StartupMode::Safe);
        assert!(seen.len() > skipped + 1);

        sup.shutdown();
        tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .unwrap()
            .unwrap();
    }

    fn sleeper() -> tokio::process::Child {
        Command::new("/bin/sh")
            .args(["-c", "sleep 30"])
            .kill_on_drop(true)
            .spawn()
            .unwrap()
    }

    /// A connected brain that stops answering heartbeats is killed.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_brain_that_stops_answering_heartbeats_is_killed() {
        let _guard = ws_bridge::test_support::lock_slot().await;
        let sup = BrainSupervisor::new(
            test_config(PathBuf::from("x.mjs"), Duration::from_secs(30)),
            test_state(),
        );
        let _socket = ws_bridge::test_support::install_socket_for_testing(&sup.state);
        let (_tx, mut shutdown) = watch::channel(false);
        let started = Instant::now();
        let (outcome, ()) = tokio::join!(
            sup.supervise_child(sleeper(), None, &mut shutdown, StartupEvidence::capture()),
            async {
                tokio::time::sleep(Duration::from_millis(200)).await;
                ws_bridge::test_support::report_unresponsive_for_testing(
                    &sup.config.local_account_id,
                );
            }
        );
        assert_eq!(outcome, ChildOutcome::Unhealthy);
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "killed, not waited out"
        );
        ws_bridge::test_support::clear_socket_for_testing();
    }

    /// H14: a member's frozen brain is killed by its own supervisor, which
    /// then starts another; one member's report touches nobody else's brain.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_person_brain_that_stops_answering_is_killed_alone() {
        let _guard = ws_bridge::test_support::lock_slot().await;
        ws_bridge::test_support::clear_socket_for_testing();
        let person = |account: &str| {
            let mut config = test_config(PathBuf::from("x.mjs"), Duration::from_secs(30));
            config.local_account_id = account.into();
            BrainSupervisor::new_person(config, test_state())
        };
        let (frozen, healthy) = (person("pb_frozen"), person("pb_healthy"));
        let connect = ws_bridge::test_support::install_person_socket_for_testing;
        let _frozen_socket = connect(&frozen.state, "pb_frozen");
        let _healthy_socket = connect(&healthy.state, "pb_healthy");
        let (_tx, mut shutdown) = watch::channel(false);
        let mut healthy_shutdown = shutdown.clone();
        let evidence = StartupEvidence::capture();
        let healthy_run = healthy.supervise_child(sleeper(), None, &mut healthy_shutdown, evidence);
        tokio::pin!(healthy_run);
        let frozen_run = tokio::time::timeout(
            Duration::from_secs(10),
            frozen.supervise_child(sleeper(), None, &mut shutdown, evidence),
        );
        let (outcome, ()) = tokio::join!(
            async {
                tokio::select! {
                    outcome = frozen_run => outcome.expect("the frozen brain was never killed"),
                    _ = &mut healthy_run => panic!("the healthy brain ended"),
                }
            },
            async {
                tokio::time::sleep(Duration::from_millis(200)).await;
                ws_bridge::test_support::report_unresponsive_for_testing("pb_frozen");
            }
        );
        assert_eq!(outcome, ChildOutcome::Unhealthy);
        let still_running = tokio::time::timeout(Duration::from_millis(300), &mut healthy_run);
        assert!(still_running.await.is_err());
        ws_bridge::test_support::clear_socket_for_testing();
    }

    /// A brain whose required runtimes never start after its hello is killed
    /// at the deadline.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_brain_whose_runtimes_never_start_is_killed_at_the_deadline() {
        let _guard = ws_bridge::test_support::lock_slot().await;
        let mut config = test_config(PathBuf::from("x.mjs"), Duration::from_secs(30));
        config.runtime_ready_timeout = Duration::from_millis(300);
        let sup = BrainSupervisor::new(config, test_state());
        let _socket = ws_bridge::test_support::install_socket_with_capabilities_for_testing(
            &sup.state,
            &["runtime-health"],
        );
        assert!(!ws_bridge::brain_runtime_health().required_ready());
        let (_tx, mut shutdown) = watch::channel(false);
        let started = Instant::now();
        let outcome = sup
            .supervise_child(sleeper(), None, &mut shutdown, StartupEvidence::capture())
            .await;
        assert_eq!(outcome, ChildOutcome::Unhealthy);
        assert!(started.elapsed() < Duration::from_secs(10));
        ws_bridge::test_support::clear_socket_for_testing();
    }

    /// Runtimes that come up mark the plugin boot ready, which spends the
    /// one-shot skips its decision claimed.
    #[cfg(unix)]
    #[tokio::test]
    async fn runtimes_that_come_up_spend_the_starts_one_shots() {
        let _guard = ws_bridge::test_support::lock_slot().await;
        let tmp = tempfile::tempdir().unwrap();
        let runtime = StartupPolicyRuntime::new(tmp.path());
        runtime
            .apply(
                &cognia_observability::startup_policy::PolicyActor::automatic(1),
                cognia_observability::startup_policy::StartupPolicyRequest::SkipPluginOnce {
                    plugin_id: "fault".into(),
                    version: None,
                    package_digest: None,
                },
                None,
            )
            .unwrap();
        let sup = budgeted(PathBuf::from("x.mjs"), tmp.path());
        let claimed = sup.claim_startup_decision().unwrap();
        assert_eq!(claimed.plugins[0].plugin_id, "fault");
        let _socket = ws_bridge::test_support::install_socket_with_capabilities_for_testing(
            &sup.state,
            &["runtime-health"],
        );
        let (tx, mut shutdown) = watch::channel(false);
        let (outcome, ()) = tokio::join!(
            sup.supervise_child(sleeper(), None, &mut shutdown, StartupEvidence::capture()),
            async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                ws_bridge::test_support::clear_socket_for_testing();
                tokio::time::sleep(RUNTIME_READY_POLL * 2).await;
                let next = runtime.status(None, &LaunchOverrides::default()).decision;
                assert_eq!(next.plugins.len(), 1, "disconnect spent the one-shot");
                let _replacement = ws_bridge::test_support::install_socket_with_capabilities_for_testing(
                    &sup.state,
                    &["runtime-health"],
                );
                ws_bridge::test_support::report_runtime_health_for_testing(
                    ws_bridge::BrainRuntimeHealth {
                        bootstrapped: Some(true),
                        ..Default::default()
                    },
                );
                tokio::time::sleep(Duration::from_millis(1_200)).await;
                let _ = tx.send(true);
            }
        );
        assert_eq!(outcome, ChildOutcome::Shutdown);
        let next = runtime.status(None, &LaunchOverrides::default()).decision;
        assert!(next.plugins.is_empty(), "skip once is spent: {next:?}");
        ws_bridge::test_support::clear_socket_for_testing();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_signals_eof_and_waits_for_disposal() {
        let _slot = ws_bridge::test_support::lock_slot().await;
        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("disposed");
        let child = Command::new("/bin/sh")
            .args(["-c", r#"read line || echo disposed > "$1""#, "brain"])
            .arg(&marker).stdin(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
        let sup = BrainSupervisor::new(test_config(PathBuf::from("unused"), Duration::from_secs(5)), test_state());
        let mut shutdown = sup.shutdown_rx.clone();
        let (outcome, ()) = tokio::join!(
            sup.supervise_child(child, None, &mut shutdown, StartupEvidence::capture()),
            async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                assert!(!marker.exists(), "early EOF");
                sup.shutdown();
            }
        );
        assert_eq!(outcome, ChildOutcome::Shutdown);
        assert_eq!(std::fs::read_to_string(marker).unwrap().trim(), "disposed");
    }

    /// H15: a ready brain keeps its whole grace to write what stopping its
    /// runtimes ended with; one that never became ready has nothing to write.
    #[cfg(unix)]
    #[tokio::test]
    async fn only_a_ready_brain_gets_the_whole_grace_to_stop() {
        let _slot = ws_bridge::test_support::lock_slot().await;
        for ready in [true, false] {
            ws_bridge::test_support::clear_socket_for_testing();
            let tmp = tempfile::tempdir().unwrap();
            let marker = tmp.path().join("persisted");
            let child = Command::new("/bin/sh")
                .args([
                    "-c",
                    r#"read line; sleep 3; echo persisted > "$1""#,
                    "brain",
                ])
                .arg(&marker)
                .stdin(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            let sup = BrainSupervisor::new(
                test_config(PathBuf::from("unused"), Duration::from_secs(30)),
                test_state(),
            );
            let _socket =
                ready.then(|| ws_bridge::test_support::install_socket_for_testing(&sup.state));
            let mut shutdown = sup.shutdown_rx.clone();
            let (outcome, ()) = tokio::join!(
                sup.supervise_child(child, None, &mut shutdown, StartupEvidence::capture()),
                async {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    sup.shutdown();
                }
            );
            assert_eq!(outcome, ChildOutcome::Shutdown);
            assert_eq!(marker.exists(), ready);
        }
        ws_bridge::test_support::clear_socket_for_testing();
    }

    /// An admin's restart respawns the brain at once and spends no budget.
    #[tokio::test]
    async fn an_admin_restart_respawns_without_spending_the_budget() {
        if !node_available() {
            return;
        }
        let _guard = ws_bridge::test_support::lock_slot().await;
        ws_bridge::test_support::clear_socket_for_testing();
        let tmp = tempfile::tempdir().unwrap();
        let entry = tmp.path().join("sleeps.mjs");
        std::fs::write(&entry, "setInterval(() => {}, 60_000)\n").unwrap();
        let sup = budgeted(entry, &tmp.path().join("recovery"));
        let handle = sup.start();
        wait_for(&sup, "child running", |s| s.running).await;
        let _bridge = ws_bridge::test_support::install_socket_for_testing(&sup.state);
        // Settle past the first runtime health tick. No watchdog or other
        // branch should have to wake the supervisor for the restart to land.
        tokio::time::sleep(RUNTIME_READY_POLL * 2).await;
        let restart = tokio::time::timeout(Duration::from_secs(2), sup.restart_now()).await;
        ws_bridge::test_support::clear_socket_for_testing();
        if restart.is_err() {
            sup.shutdown();
            handle.await.unwrap();
            panic!("a steady-state restart did not wake the supervisor");
        }
        assert_eq!(restart.unwrap().unwrap(), 2);
        wait_for(&sup, "second child running", |s| {
            s.running && s.restart_count == 2
        })
        .await;
        assert_eq!(sup.recovery_status().unhealthy_starts, 0);
        let status = StartupPolicyRuntime::new(tmp.path().join("recovery"))
            .status(None, &LaunchOverrides::default());
        assert!(status
            .policy
            .is_none_or(|policy| policy.safe_boot.is_none()));
        sup.shutdown();
        tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .unwrap()
            .unwrap();
    }

    /// Resuming interrupted work reaches the running brain only once the
    /// policy no longer holds it, and only once.
    #[tokio::test]
    async fn released_replays_reach_the_running_brain_once() {
        let tmp = tempfile::tempdir().unwrap();
        let runtime = StartupPolicyRuntime::new(tmp.path());
        let actor = cognia_observability::startup_policy::PolicyActor::automatic(1);
        runtime
            .apply(
                &actor,
                cognia_observability::startup_policy::StartupPolicyRequest::EnterSafeBoot,
                None,
            )
            .unwrap();
        let sup = budgeted(PathBuf::from("x.mjs"), tmp.path());
        assert!(sup.claim_startup_decision().unwrap().replays_held);
        let told = parking_lot::Mutex::new(Vec::new());
        let tell = |payload: serde_json::Value| {
            told.lock().push(payload);
            Ok(())
        };
        assert!(
            !sup.release_replays_with(tell),
            "the policy still holds them"
        );
        runtime
            .apply(
                &actor,
                cognia_observability::startup_policy::StartupPolicyRequest::ResumeReplays,
                None,
            )
            .unwrap();
        // No brain connected yet: the running start still reads as held, so
        // the hello tells it.
        assert!(!sup.release_replays_with(|_| Err("no brain is connected".into())));
        assert!(sup.recovery_status().replays_held);
        assert!(sup.release_replays_with(tell));
        assert!(!sup.recovery_status().replays_held);
        assert!(!sup.release_replays_with(tell), "told once");
        let told = told.into_inner();
        assert_eq!(told.len(), 1);
        assert_eq!(told[0]["replaysHeld"], false);
        assert_eq!(told[0]["revision"], 2);
    }

    #[test]
    fn a_person_brain_follows_no_startup_policy() {
        let tmp = tempfile::tempdir().unwrap();
        let mut config = test_config(PathBuf::from("x.mjs"), Duration::from_secs(1));
        config.recovery_dir = Some(tmp.path().to_path_buf());
        let person = BrainSupervisor::new_person(config, test_state());
        assert!(person.claim_startup_decision().is_none());
        assert!(!person.note_unhealthy_start(1));
        assert!(person.status().startup.is_none());
    }

    #[test]
    fn install_brain_round_trip() {
        // Only this test touches the global slot.
        assert!(brain_status().is_none());
        let sup = BrainSupervisor::new(
            test_config(PathBuf::from("x.mjs"), Duration::from_secs(1)),
            test_state(),
        );
        install_brain(Some(Arc::clone(&sup)));
        let status = brain_status().expect("installed");
        assert!(!status.running);
        install_brain(None);
        assert!(brain_status().is_none());
    }

    #[test]
    fn f05_person_brain_minimal_env_excludes_all_host_and_cloud_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let parent: std::collections::HashMap<&str, &str> = [
            ("PATH", "/usr/local/bin:/usr/bin"),
            ("LANG", "C.UTF-8"),
            ("COGNIA_MASTER_KEY", "secret-master-key"),
            ("COGNIA_COLLAB_SERVICE_CREDENTIAL", "secret-collab"),
            ("DOCKER_HOST", "unix:///var/run/docker.sock"),
            ("SSH_AUTH_SOCK", "/tmp/ssh-agent.sock"),
            ("ANTHROPIC_API_KEY", "sk-ant-host-secret"),
            ("AWS_SECRET_ACCESS_KEY", "aws-secret"),
        ]
        .into_iter()
        .collect();
        let env = minimal_person_brain_env(dir.path(), |k| parent.get(k).map(|v| (*v).to_string()));
        let keys: std::collections::BTreeSet<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert!(keys.contains("PATH"));
        assert!(keys.contains("HOME"));
        assert!(keys.contains("TMPDIR"));
        for forbidden in [
            "COGNIA_MASTER_KEY",
            "COGNIA_COLLAB_SERVICE_CREDENTIAL",
            "DOCKER_HOST",
            "SSH_AUTH_SOCK",
            "ANTHROPIC_API_KEY",
            "AWS_SECRET_ACCESS_KEY",
        ] {
            assert!(!keys.contains(forbidden), "leaked secret env {forbidden}");
        }
        let home = env.iter().find(|(k, _)| k == "HOME").unwrap().1.as_str();
        assert!(home.starts_with(dir.path().to_str().unwrap()));
    }
}
