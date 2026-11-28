//! Durable OpenCode control-command outbox.
//!
//! Delivery is at-least-once with a stable identity (ADR-0040, 2026-11-24
//! amendment, F31, D17). Every prompt carries an OpenCode message id minted
//! when it is queued, and OpenCode 2 admits a repeated id in the same session
//! once: `session.prompt` with an id it already holds returns that message
//! instead of adding a second one. Each lease has a generation; a NACK from an
//! older lease is ignored, while an ACK from any lease is evidence of delivery
//! and settles the command. A lease that ends without a settlement leaves the
//! outcome unknown, so the next delivery is marked `verifyFirst`: the plugin
//! sends under the same id, which either reconciles with the message OpenCode
//! already holds or delivers it now. When that attempt cannot tell either, or
//! the id collides with another record, the prompt becomes `Unconfirmed` and
//! is never redelivered on its own: Settings → Fleet offers resend or discard.
//! Interrupts stay plainly at-least-once.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use cognia_core::fs_atomic::{atomic_write_with_mtime_check, AtomicWritePlan};

pub const COMMAND_TTL_MS: u64 = 24 * 60 * 60 * 1_000;
pub const COMMAND_LEASE_MS: u64 = 30_000;
const COMPLETED_RETENTION_MS: u64 = 30 * 24 * 60 * 60 * 1_000;
/// Characters of a prompt the unconfirmed list shows.
const EXCERPT_CHARS: usize = 80;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommandState {
    Queued,
    Leased,
    Acked,
    Failed,
    /// Delivery could not be confirmed either way; waits for a person.
    Unconfirmed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommandKind {
    Prompt,
    Interrupt,
}

/// Why a prompt waits for a person instead of being delivered again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum UnconfirmedReason {
    /// The reconciling delivery failed without saying whether OpenCode holds
    /// the message.
    Unknown,
    /// OpenCode refused the message id: another record (in another session,
    /// or a compaction) already uses it.
    Conflict,
}

/// What a NACK says about the attempt it settles.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NackKind {
    /// The plugin could not run the command yet (no OpenCode API to call it
    /// with); deliver it again.
    Retry,
    /// OpenCode answered and refused the command (an unknown session, input it
    /// does not accept): it was not delivered, and delivering it again would
    /// be refused the same way.
    Rejected,
    /// The call failed after it may have reached OpenCode.
    Unknown,
    /// OpenCode refused the message id as already used by another record.
    Conflict,
}

/// How a settlement landed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Settlement {
    Applied,
    /// A NACK from a lease that is no longer current; nothing changed.
    Stale,
    NotFound,
}

/// What a person decided about an unconfirmed prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ResolveAction {
    Resend,
    Discard,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OutboxHealth {
    Healthy,
    Corrupt,
    Unavailable,
}

/// One prompt waiting for a person, as Settings → Fleet lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnconfirmedCommand {
    pub id: String,
    pub session_id: String,
    pub created_at: u64,
    pub excerpt: String,
    pub reason: UnconfirmedReason,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxStatus {
    pub health: OutboxHealth,
    pub path: Option<String>,
    pub error: Option<String>,
    pub unconfirmed: Vec<UnconfirmedCommand>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpencodeCommand {
    pub id: String,
    pub kind: CommandKind,
    pub session_id: String,
    pub text: Option<String>,
    /// The OpenCode message id a prompt is delivered under, the same on every
    /// attempt. `None` for interrupts.
    #[serde(default)]
    pub message_id: Option<String>,
    pub created_at: u64,
    pub expires_at: u64,
    pub attempts: u32,
    /// Bumped by every lease; a settlement names the lease it ends.
    #[serde(default)]
    pub lease_generation: u64,
    /// An earlier lease ended unsettled, so OpenCode may already hold this
    /// prompt. The plugin still sends it under the same id; a failure it
    /// cannot classify then makes the prompt `Unconfirmed`.
    #[serde(default)]
    pub verify_first: bool,
    pub lease_until: Option<u64>,
    pub last_error: Option<String>,
    pub state: CommandState,
    pub completed_at: Option<u64>,
    pub result: Option<serde_json::Value>,
    #[serde(default)]
    pub unconfirmed_reason: Option<UnconfirmedReason>,
}

/// A fresh OpenCode message id in OpenCode's own ascending format
/// (`packages/schema/src/identifier.ts`): `msg_`, twelve hex digits of the low
/// 48 bits of `ms * 0x1000 + counter`, and fourteen base62 characters.
/// OpenCode orders a session by sequence, not by id, so an id minted when the
/// prompt was queued stays valid however late it is delivered.
pub fn opencode_message_id(now_ms: u64) -> String {
    use std::sync::Mutex;
    static LAST: Mutex<(u64, u64)> = Mutex::new((0, 0));
    const BASE62: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    let counter = {
        let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if last.0 != now_ms {
            *last = (now_ms, 0);
        }
        last.1 += 1;
        last.1
    };
    let value = (u128::from(now_ms) * 0x1000 + u128::from(counter)) as u64 & 0xffff_ffff_ffff;
    let mut random = [0u8; 14];
    rand::fill(&mut random);
    let suffix: String = random
        .iter()
        .map(|byte| BASE62[usize::from(byte % 62)] as char)
        .collect();
    format!("msg_{value:012x}{suffix}")
}

fn excerpt(text: Option<&str>) -> String {
    let text = text.unwrap_or_default().trim();
    let mut out: String = text.chars().take(EXCERPT_CHARS).collect();
    if text.chars().count() > EXCERPT_CHARS {
        out.push('…');
    }
    out
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboxFile {
    version: u32,
    commands: Vec<OpencodeCommand>,
}

#[derive(Debug)]
pub struct DurableCommandOutbox {
    path: Option<PathBuf>,
    commands: Vec<OpencodeCommand>,
    load_error: Option<String>,
    health: OutboxHealth,
}

impl DurableCommandOutbox {
    pub fn open(path: PathBuf) -> Result<Self, String> {
        let commands = match std::fs::read(&path) {
            Ok(bytes) => {
                let file: OutboxFile = serde_json::from_slice(&bytes).map_err(|e| {
                    format!("invalid OpenCode command outbox {}: {e}", path.display())
                })?;
                if file.version != 1 {
                    return Err(format!(
                        "invalid OpenCode command outbox {}: unsupported version {}",
                        path.display(),
                        file.version
                    ));
                }
                file.commands
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(format!("read OpenCode command outbox: {e}")),
        };
        Ok(Self {
            path: Some(path),
            commands,
            load_error: None,
            health: OutboxHealth::Healthy,
        })
    }

    pub fn unavailable(path: Option<PathBuf>, error: String) -> Self {
        let health = if error.starts_with("invalid OpenCode command outbox") {
            OutboxHealth::Corrupt
        } else {
            OutboxHealth::Unavailable
        };
        Self {
            path,
            commands: Vec::new(),
            load_error: Some(error),
            health,
        }
    }

    pub fn status(&self) -> OutboxStatus {
        OutboxStatus {
            health: self.health,
            path: self
                .path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            error: self.load_error.clone(),
            unconfirmed: self
                .commands
                .iter()
                .filter(|command| command.state == CommandState::Unconfirmed)
                .map(|command| UnconfirmedCommand {
                    id: command.id.clone(),
                    session_id: command.session_id.clone(),
                    created_at: command.created_at,
                    excerpt: excerpt(command.text.as_deref()),
                    reason: command
                        .unconfirmed_reason
                        .unwrap_or(UnconfirmedReason::Unknown),
                    last_error: command.last_error.clone(),
                })
                .collect(),
        }
    }

    /// Explicit recovery for a failed durable store. Existing bytes are never
    /// discarded silently: a present file is quarantined beside the outbox,
    /// then a fresh empty store is created. The caller must opt in through the
    /// repair command; normal enqueue/poll operations remain fail-closed.
    pub fn repair(&mut self, now: u64) -> Result<Option<PathBuf>, String> {
        let path = self
            .path
            .clone()
            .ok_or_else(|| "OpenCode command outbox path is unavailable".to_string())?;
        let quarantine = if path.exists() {
            let file_name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("fleet-opencode-outbox.json");
            let quarantine = path.with_file_name(format!("{file_name}.corrupt-{now}"));
            std::fs::rename(&path, &quarantine)
                .map_err(|error| format!("quarantine OpenCode command outbox: {error}"))?;
            Some(quarantine)
        } else {
            None
        };

        self.commands.clear();
        self.load_error = None;
        self.health = OutboxHealth::Healthy;
        if let Err(error) = self.persist() {
            self.load_error = Some(error.clone());
            self.health = OutboxHealth::Unavailable;
            return Err(error);
        }
        Ok(quarantine)
    }

    fn ensure_available(&self) -> Result<(), String> {
        if let Some(error) = &self.load_error {
            return Err(error.clone());
        }
        if self.path.is_none() {
            return Err("OpenCode command outbox path is unavailable".to_string());
        }
        Ok(())
    }

    fn persist(&mut self) -> Result<(), String> {
        let result = (|| {
            self.ensure_available()?;
            let path = self.path.as_ref().expect("checked above");
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let bytes = serde_json::to_vec_pretty(&OutboxFile {
                version: 1,
                commands: self.commands.clone(),
            })
            .map_err(|e| e.to_string())?;
            atomic_write_with_mtime_check(
                &AtomicWritePlan {
                    path: path.clone(),
                    expected_mtime: None,
                    tmp_suffix: "tmp".into(),
                    backup_suffix: "bak".into(),
                },
                &bytes,
            )
            .map_err(|e| e.to_string())?;
            restrict_permissions(path)
        })();
        if let Err(error) = &result {
            self.load_error = Some(error.clone());
            self.health = OutboxHealth::Unavailable;
        }
        result
    }

    pub fn enqueue(
        &mut self,
        id: String,
        kind: CommandKind,
        session_id: String,
        text: Option<String>,
        now: u64,
    ) -> Result<String, String> {
        self.ensure_available()?;
        self.prune(now);
        let message_id = (kind == CommandKind::Prompt).then(|| opencode_message_id(now));
        self.commands.push(OpencodeCommand {
            id: id.clone(),
            kind,
            session_id,
            text,
            message_id,
            created_at: now,
            expires_at: now.saturating_add(COMMAND_TTL_MS),
            attempts: 0,
            lease_generation: 0,
            verify_first: false,
            lease_until: None,
            last_error: None,
            state: CommandState::Queued,
            completed_at: None,
            result: None,
            unconfirmed_reason: None,
        });
        self.persist()?;
        Ok(id)
    }

    pub fn lease(
        &mut self,
        session_ids: &[String],
        now: u64,
    ) -> Result<Vec<OpencodeCommand>, String> {
        self.ensure_available()?;
        let pruned = self.prune(now);
        let mut leased = Vec::new();
        for command in &mut self.commands {
            let lease_expired = command.lease_until.is_some_and(|until| until <= now);
            if command.state == CommandState::Leased && lease_expired {
                command.state = CommandState::Queued;
                command.lease_until = None;
                // The plugin took the prompt and never said what happened, so
                // OpenCode may hold it already.
                if command.kind == CommandKind::Prompt {
                    command.verify_first = true;
                }
            }
            if command.state == CommandState::Queued
                && session_ids.iter().any(|id| id == &command.session_id)
            {
                command.state = CommandState::Leased;
                command.attempts = command.attempts.saturating_add(1);
                command.lease_generation = command.lease_generation.saturating_add(1);
                command.lease_until = Some(now.saturating_add(COMMAND_LEASE_MS));
                if command.kind == CommandKind::Prompt && command.message_id.is_none() {
                    command.message_id = Some(opencode_message_id(now));
                }
                leased.push(command.clone());
            }
        }
        if pruned || !leased.is_empty() {
            self.persist()?;
        }
        Ok(leased)
    }

    /// Settle a command as delivered. An ACK from any lease counts: it is
    /// evidence OpenCode holds the prompt, so it also settles a command that
    /// was since re-leased, marked unconfirmed or expired.
    pub fn ack(
        &mut self,
        id: &str,
        result: Option<serde_json::Value>,
        now: u64,
    ) -> Result<Settlement, String> {
        self.ensure_available()?;
        let Some(command) = self.commands.iter_mut().find(|command| command.id == id) else {
            return Ok(Settlement::NotFound);
        };
        if command.state == CommandState::Acked {
            return Ok(Settlement::Applied);
        }
        command.state = CommandState::Acked;
        command.lease_until = None;
        command.verify_first = false;
        command.unconfirmed_reason = None;
        command.completed_at = Some(now);
        command.result = result;
        self.persist()?;
        Ok(Settlement::Applied)
    }

    /// Settle the current lease as not delivered. A NACK from an older lease,
    /// or for a command no longer leased, is stale and changes nothing.
    pub fn nack(
        &mut self,
        id: &str,
        generation: u64,
        kind: NackKind,
        error: String,
        now: u64,
    ) -> Result<Settlement, String> {
        self.ensure_available()?;
        let Some(command) = self.commands.iter_mut().find(|command| command.id == id) else {
            return Ok(Settlement::NotFound);
        };
        if command.state == CommandState::Acked {
            return Ok(Settlement::Applied);
        }
        if command.state != CommandState::Leased || command.lease_generation != generation {
            return Ok(Settlement::Stale);
        }
        command.lease_until = None;
        command.last_error = Some(error);
        let prompt = command.kind == CommandKind::Prompt;
        command.state = match kind {
            NackKind::Conflict if prompt => {
                command.unconfirmed_reason = Some(UnconfirmedReason::Conflict);
                CommandState::Unconfirmed
            }
            NackKind::Unknown if prompt && command.verify_first => {
                command.unconfirmed_reason = Some(UnconfirmedReason::Unknown);
                CommandState::Unconfirmed
            }
            NackKind::Unknown if prompt => {
                command.verify_first = true;
                CommandState::Queued
            }
            NackKind::Rejected => CommandState::Failed,
            _ if now >= command.expires_at => CommandState::Failed,
            _ => CommandState::Queued,
        };
        if command.state == CommandState::Failed {
            command.completed_at = Some(now);
        }
        self.persist()?;
        Ok(Settlement::Applied)
    }

    /// Resend or discard a prompt waiting for a person. Resending a prompt
    /// whose outcome was unknown keeps its message id, so OpenCode still
    /// admits it once; one whose id collided gets a fresh id. Either way it
    /// gets a fresh time-to-live, since a person asked for it again.
    pub fn resolve(
        &mut self,
        id: &str,
        action: ResolveAction,
        now: u64,
    ) -> Result<Settlement, String> {
        self.ensure_available()?;
        let Some(command) = self.commands.iter_mut().find(|command| command.id == id) else {
            return Ok(Settlement::NotFound);
        };
        if command.state != CommandState::Unconfirmed {
            return Err(format!("command {id} is not awaiting confirmation"));
        }
        match action {
            ResolveAction::Resend => {
                let conflict = command.unconfirmed_reason == Some(UnconfirmedReason::Conflict);
                if conflict {
                    command.message_id = Some(opencode_message_id(now));
                }
                command.verify_first = !conflict;
                command.state = CommandState::Queued;
                command.expires_at = now.saturating_add(COMMAND_TTL_MS);
            }
            ResolveAction::Discard => {
                command.state = CommandState::Failed;
                command.completed_at = Some(now);
                command.last_error = Some("discarded without confirming delivery".to_string());
            }
        }
        command.unconfirmed_reason = None;
        self.persist()?;
        Ok(Settlement::Applied)
    }

    fn prune(&mut self, now: u64) -> bool {
        let mut changed = false;
        for command in &mut self.commands {
            if !matches!(command.state, CommandState::Acked | CommandState::Failed)
                && now >= command.expires_at
            {
                if command.state == CommandState::Unconfirmed {
                    command.last_error =
                        Some("delivery was never confirmed before the command expired".to_string());
                } else {
                    command.last_error.get_or_insert_with(|| {
                        "command expired before acknowledgement".to_string()
                    });
                }
                command.state = CommandState::Failed;
                command.lease_until = None;
                command.completed_at = Some(now);
                command.unconfirmed_reason = None;
                changed = true;
            }
        }
        let before = self.commands.len();
        self.commands.retain(|command| {
            if matches!(command.state, CommandState::Acked | CommandState::Failed) {
                return command
                    .completed_at
                    .is_none_or(|at| now.saturating_sub(at) < COMPLETED_RETENTION_MS);
            }
            now < command.expires_at
        });
        changed || self.commands.len() != before
    }
}

fn restrict_permissions(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lease_is_at_least_once_until_ack_and_survives_reopen() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("outbox.json");
        let mut outbox = DurableCommandOutbox::open(path.clone()).unwrap();
        outbox
            .enqueue(
                "c1".into(),
                CommandKind::Prompt,
                "s1".into(),
                Some("hello".into()),
                100,
            )
            .unwrap();

        let first = outbox.lease(&["s1".into()], 200).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].attempts, 1);
        assert!(outbox.lease(&["s1".into()], 201).unwrap().is_empty());

        let mut reopened = DurableCommandOutbox::open(path).unwrap();
        let redelivered = reopened
            .lease(&["s1".into()], 200 + COMMAND_LEASE_MS)
            .unwrap();
        assert_eq!(redelivered[0].id, "c1");
        assert_eq!(redelivered[0].attempts, 2);
        assert_eq!(
            reopened
                .ack("c1", Some(serde_json::json!({"ok": true})), 500)
                .unwrap(),
            Settlement::Applied
        );
        assert_eq!(reopened.ack("c1", None, 501).unwrap(), Settlement::Applied);
        assert!(reopened
            .lease(&["s1".into()], 500 + COMMAND_LEASE_MS)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn nack_requeues_and_expired_commands_are_not_delivered() {
        let tmp = tempfile::tempdir().unwrap();
        let mut outbox = DurableCommandOutbox::open(tmp.path().join("outbox.json")).unwrap();
        outbox
            .enqueue(
                "retry".into(),
                CommandKind::Prompt,
                "s1".into(),
                Some("hello".into()),
                0,
            )
            .unwrap();
        let leased = outbox.lease(&["s1".into()], 1).unwrap();
        assert_eq!(
            outbox
                .nack(
                    "retry",
                    leased[0].lease_generation,
                    NackKind::Retry,
                    "offline".into(),
                    2
                )
                .unwrap(),
            Settlement::Applied
        );
        let retried = outbox.lease(&["s1".into()], 3).unwrap();
        assert_eq!(retried[0].last_error.as_deref(), Some("offline"));

        outbox
            .enqueue(
                "expired".into(),
                CommandKind::Prompt,
                "s2".into(),
                Some("old".into()),
                0,
            )
            .unwrap();
        assert!(outbox
            .lease(&["s2".into()], COMMAND_TTL_MS)
            .unwrap()
            .is_empty());
        let expired = outbox
            .commands
            .iter()
            .find(|command| command.id == "expired")
            .expect("expired command retained for audit");
        assert_eq!(expired.state, CommandState::Failed);
        assert_eq!(expired.completed_at, Some(COMMAND_TTL_MS));
    }

    #[test]
    fn corrupt_store_fails_closed_until_explicit_repair_quarantines_it() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("outbox.json");
        std::fs::write(&path, b"not-json").unwrap();

        let error = DurableCommandOutbox::open(path.clone()).unwrap_err();
        let mut outbox = DurableCommandOutbox::unavailable(Some(path.clone()), error);
        assert_eq!(outbox.status().health, OutboxHealth::Corrupt);
        assert!(outbox
            .enqueue(
                "blocked".into(),
                CommandKind::Prompt,
                "s1".into(),
                Some("hello".into()),
                1,
            )
            .is_err());

        let quarantine = outbox.repair(42).unwrap().expect("corrupt file moved");
        assert!(quarantine.ends_with("outbox.json.corrupt-42"));
        assert_eq!(std::fs::read_to_string(quarantine).unwrap(), "not-json");
        assert_eq!(outbox.status().health, OutboxHealth::Healthy);
        outbox
            .enqueue(
                "accepted".into(),
                CommandKind::Interrupt,
                "s1".into(),
                None,
                2,
            )
            .unwrap();
        assert!(path.is_file());
    }

    #[test]
    fn unsupported_version_is_corrupt_and_persist_failure_marks_unavailable() {
        let tmp = tempfile::tempdir().unwrap();
        let versioned = tmp.path().join("versioned.json");
        std::fs::write(&versioned, br#"{"version":2,"commands":[]}"#).unwrap();
        let error = DurableCommandOutbox::open(versioned.clone()).unwrap_err();
        assert_eq!(
            DurableCommandOutbox::unavailable(Some(versioned), error)
                .status()
                .health,
            OutboxHealth::Corrupt
        );

        let parent_file = tmp.path().join("not-a-directory");
        std::fs::create_dir(&parent_file).unwrap();
        let mut outbox = DurableCommandOutbox::open(parent_file.join("outbox.json")).unwrap();
        std::fs::remove_dir(&parent_file).unwrap();
        std::fs::write(&parent_file, b"file").unwrap();
        assert!(outbox
            .enqueue(
                "blocked".into(),
                CommandKind::Interrupt,
                "s1".into(),
                None,
                1,
            )
            .is_err());
        assert_eq!(outbox.status().health, OutboxHealth::Unavailable);
        assert!(outbox.lease(&["s1".into()], 2).is_err());
    }

    fn prompt(outbox: &mut DurableCommandOutbox, id: &str, session: &str, text: &str, now: u64) {
        outbox
            .enqueue(
                id.into(),
                CommandKind::Prompt,
                session.into(),
                Some(text.into()),
                now,
            )
            .unwrap();
    }

    #[test]
    fn message_ids_follow_opencodes_ascending_format() {
        let a = opencode_message_id(1_795_664_527_377);
        let b = opencode_message_id(1_795_664_527_377);
        for id in [&a, &b] {
            let body = id.strip_prefix("msg_").expect("msg_ prefix");
            assert_eq!(body.len(), 26, "{id}");
            assert!(body[..12]
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
            assert!(body[12..].bytes().all(|c| c.is_ascii_alphanumeric()));
        }
        // The time part is the low 48 bits of `ms * 0x1000 + counter`; the
        // counter is at least 1. (Its exact value depends on other threads
        // minting ids, so only its range is pinned.)
        let time = |id: &str| u64::from_str_radix(&id[4..16], 16).unwrap();
        for id in [&a, &b] {
            assert_eq!(
                time(id) & !0xfff,
                (1_795_664_527_377u64 * 0x1000) & 0xffff_ffff_f000
            );
            assert!(time(id) & 0xfff >= 1);
        }
        assert_ne!(a, b);
    }

    /// F31: a lease that ends without a settlement redelivers the prompt
    /// under the same message id, marked so the plugin knows OpenCode may
    /// already hold it, and the stale lease's NACK changes nothing.
    #[test]
    fn redelivery_keeps_the_message_id_and_ignores_a_stale_nack() {
        let tmp = tempfile::tempdir().unwrap();
        let mut outbox = DurableCommandOutbox::open(tmp.path().join("o.json")).unwrap();
        prompt(&mut outbox, "p", "s1", "hello", 0);
        let first = outbox.lease(&["s1".into()], 1).unwrap().remove(0);
        let id = first.message_id.clone().expect("prompt has a message id");
        assert!(!first.verify_first);
        assert_eq!(first.lease_generation, 1);

        // The ACK was lost: the lease lapses and the prompt comes back.
        let second = outbox
            .lease(&["s1".into()], 1 + COMMAND_LEASE_MS)
            .unwrap()
            .remove(0);
        assert_eq!(second.message_id.as_deref(), Some(id.as_str()));
        assert!(second.verify_first);
        assert_eq!(second.lease_generation, 2);

        // The first lease's NACK arrives late: stale, the current lease stands.
        assert_eq!(
            outbox
                .nack("p", 1, NackKind::Retry, "late".into(), 2 + COMMAND_LEASE_MS)
                .unwrap(),
            Settlement::Stale
        );
        let current = outbox.commands.iter().find(|c| c.id == "p").unwrap();
        assert_eq!(current.state, CommandState::Leased);
        assert_eq!(current.last_error, None);
    }

    #[test]
    fn an_ack_from_any_lease_settles_the_prompt() {
        let tmp = tempfile::tempdir().unwrap();
        let mut outbox = DurableCommandOutbox::open(tmp.path().join("o.json")).unwrap();
        prompt(&mut outbox, "p", "s1", "hello", 0);
        outbox.lease(&["s1".into()], 1).unwrap();
        outbox.lease(&["s1".into()], 1 + COMMAND_LEASE_MS).unwrap();
        // The first lease's ACK finally lands: OpenCode holds the prompt.
        assert_eq!(
            outbox.ack("p", None, 2 + COMMAND_LEASE_MS).unwrap(),
            Settlement::Applied
        );
        assert!(outbox
            .lease(&["s1".into()], 3 * COMMAND_LEASE_MS)
            .unwrap()
            .is_empty());
        assert_eq!(
            outbox.ack("missing", None, 1).unwrap(),
            Settlement::NotFound
        );
    }

    /// An unknown outcome is retried once under the same id; when that
    /// reconciling attempt cannot tell either, the prompt waits for a person
    /// and is never redelivered on its own.
    #[test]
    fn an_unknown_outcome_twice_waits_for_a_person() {
        let tmp = tempfile::tempdir().unwrap();
        let mut outbox = DurableCommandOutbox::open(tmp.path().join("o.json")).unwrap();
        prompt(&mut outbox, "p", "s1", &"long text ".repeat(20), 0);
        let first = outbox.lease(&["s1".into()], 1).unwrap().remove(0);
        outbox
            .nack(
                "p",
                first.lease_generation,
                NackKind::Unknown,
                "timeout".into(),
                2,
            )
            .unwrap();
        let second = outbox.lease(&["s1".into()], 3).unwrap().remove(0);
        assert!(second.verify_first);
        assert_eq!(second.message_id, first.message_id);
        outbox
            .nack(
                "p",
                second.lease_generation,
                NackKind::Unknown,
                "timeout".into(),
                4,
            )
            .unwrap();
        assert!(outbox.lease(&["s1".into()], 5).unwrap().is_empty());
        assert!(outbox
            .lease(&["s1".into()], 5 + COMMAND_LEASE_MS)
            .unwrap()
            .is_empty());

        let status = outbox.status();
        assert_eq!(status.unconfirmed.len(), 1);
        let waiting = &status.unconfirmed[0];
        assert_eq!(waiting.id, "p");
        assert_eq!(waiting.session_id, "s1");
        assert_eq!(waiting.reason, UnconfirmedReason::Unknown);
        assert_eq!(waiting.last_error.as_deref(), Some("timeout"));
        assert_eq!(waiting.excerpt.chars().count(), EXCERPT_CHARS + 1);
        assert!(waiting.excerpt.ends_with('…'));
    }

    #[test]
    fn resending_an_unknown_prompt_keeps_its_id_and_a_conflict_gets_a_new_one() {
        let tmp = tempfile::tempdir().unwrap();
        let mut outbox = DurableCommandOutbox::open(tmp.path().join("o.json")).unwrap();
        prompt(&mut outbox, "unknown", "s1", "a", 0);
        prompt(&mut outbox, "conflict", "s2", "b", 0);
        let leased = outbox.lease(&["s1".into(), "s2".into()], 1).unwrap();
        let id_of = |name: &str| {
            leased
                .iter()
                .find(|c| c.id == name)
                .and_then(|c| c.message_id.clone())
                .unwrap()
        };
        let (unknown_id, conflict_id) = (id_of("unknown"), id_of("conflict"));
        outbox
            .nack("unknown", 1, NackKind::Unknown, "reset".into(), 2)
            .unwrap();
        outbox.lease(&["s1".into()], 3).unwrap();
        outbox
            .nack("unknown", 2, NackKind::Unknown, "reset".into(), 4)
            .unwrap();
        outbox
            .nack("conflict", 1, NackKind::Conflict, "id in use".into(), 2)
            .unwrap();
        let reasons: Vec<_> = outbox
            .status()
            .unconfirmed
            .into_iter()
            .map(|c| (c.id, c.reason))
            .collect();
        assert!(reasons.contains(&("unknown".to_string(), UnconfirmedReason::Unknown)));
        assert!(reasons.contains(&("conflict".to_string(), UnconfirmedReason::Conflict)));

        let later = 10 * COMMAND_LEASE_MS;
        assert_eq!(
            outbox
                .resolve("unknown", ResolveAction::Resend, later)
                .unwrap(),
            Settlement::Applied
        );
        assert_eq!(
            outbox
                .resolve("conflict", ResolveAction::Resend, later)
                .unwrap(),
            Settlement::Applied
        );
        let resent = outbox
            .lease(&["s1".into(), "s2".into()], later + 1)
            .unwrap();
        let unknown = resent.iter().find(|c| c.id == "unknown").unwrap();
        assert_eq!(unknown.message_id.as_deref(), Some(unknown_id.as_str()));
        assert!(unknown.verify_first);
        assert_eq!(unknown.expires_at, later + COMMAND_TTL_MS);
        let conflict = resent.iter().find(|c| c.id == "conflict").unwrap();
        assert_ne!(conflict.message_id.as_deref(), Some(conflict_id.as_str()));
        assert!(!conflict.verify_first);
        assert!(outbox.status().unconfirmed.is_empty());
    }

    #[test]
    fn discarding_fails_the_prompt_and_only_unconfirmed_prompts_resolve() {
        let tmp = tempfile::tempdir().unwrap();
        let mut outbox = DurableCommandOutbox::open(tmp.path().join("o.json")).unwrap();
        prompt(&mut outbox, "p", "s1", "a", 0);
        assert!(outbox.resolve("p", ResolveAction::Discard, 1).is_err());
        assert_eq!(
            outbox
                .resolve("missing", ResolveAction::Discard, 1)
                .unwrap(),
            Settlement::NotFound
        );
        outbox.lease(&["s1".into()], 1).unwrap();
        outbox
            .nack("p", 1, NackKind::Conflict, "id in use".into(), 2)
            .unwrap();
        outbox.resolve("p", ResolveAction::Discard, 3).unwrap();
        let command = outbox.commands.iter().find(|c| c.id == "p").unwrap();
        assert_eq!(command.state, CommandState::Failed);
        assert_eq!(command.completed_at, Some(3));
        assert!(outbox.lease(&["s1".into()], 4).unwrap().is_empty());
    }

    #[test]
    fn a_refused_command_fails_instead_of_looping() {
        let tmp = tempfile::tempdir().unwrap();
        let mut outbox = DurableCommandOutbox::open(tmp.path().join("o.json")).unwrap();
        prompt(&mut outbox, "p", "gone", "a", 0);
        outbox.lease(&["gone".into()], 1).unwrap();
        outbox
            .nack(
                "p",
                1,
                NackKind::Rejected,
                "Session.NotFoundError".into(),
                2,
            )
            .unwrap();
        let command = outbox.commands.iter().find(|c| c.id == "p").unwrap();
        assert_eq!(command.state, CommandState::Failed);
        assert_eq!(command.completed_at, Some(2));
        assert!(outbox.lease(&["gone".into()], 3).unwrap().is_empty());
        assert!(outbox.status().unconfirmed.is_empty());
    }

    #[test]
    fn interrupts_stay_at_least_once_and_unconfirmed_prompts_expire() {
        let tmp = tempfile::tempdir().unwrap();
        let mut outbox = DurableCommandOutbox::open(tmp.path().join("o.json")).unwrap();
        outbox
            .enqueue("i".into(), CommandKind::Interrupt, "s1".into(), None, 0)
            .unwrap();
        let first = outbox.lease(&["s1".into()], 1).unwrap().remove(0);
        assert_eq!(first.message_id, None);
        outbox
            .nack("i", 1, NackKind::Unknown, "reset".into(), 2)
            .unwrap();
        outbox.lease(&["s1".into()], 3).unwrap();
        outbox
            .nack("i", 2, NackKind::Unknown, "reset".into(), 4)
            .unwrap();
        let again = outbox.lease(&["s1".into()], 5).unwrap();
        assert_eq!(again.len(), 1);
        assert!(!again[0].verify_first);

        prompt(&mut outbox, "p", "s2", "a", 0);
        outbox.lease(&["s2".into()], 1).unwrap();
        outbox
            .nack("p", 1, NackKind::Conflict, "id in use".into(), 2)
            .unwrap();
        outbox.lease(&["s2".into()], COMMAND_TTL_MS).unwrap();
        let expired = outbox.commands.iter().find(|c| c.id == "p").unwrap();
        assert_eq!(expired.state, CommandState::Failed);
        assert_eq!(
            expired.last_error.as_deref(),
            Some("delivery was never confirmed before the command expired")
        );
        assert!(outbox.status().unconfirmed.is_empty());
    }
}
