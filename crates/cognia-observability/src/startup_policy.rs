//! The native startup policy — ADR-0260.
//!
//! One policy per installation says what the next boot must hold back before
//! any user code runs: user plugins in bulk (safe boot, a one-shot skip, a
//! launch argument), single plugins (skip once, pending quarantine,
//! quarantine), and boot replays of interrupted work.
//!
//! This module holds the shape and the pure transitions. Every transition takes
//! the time and the acting entry explicitly, so the rules are testable without
//! a clock or a disk. [`crate::startup_policy_store`] owns the file.
//!
//! Three rules shape the transitions:
//!
//! - **The policy never edits a person's own intent.** It is an overlay; the
//!   enable intent in Dexie or `plugin-state.json` is left alone, and releasing
//!   a plugin here lets that intent apply again.
//! - **Automatic decisions are one boot deep.** The system may skip a suspect
//!   once, or hold it pending a person's decision; only a person quarantines.
//! - **One-shots are claimed by a boot and consumed at its ready point.** A boot
//!   that crashes before it is ready leaves the one-shot in place, so the next
//!   boot still applies it.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Seven days, in milliseconds. A plugin judged a suspect twice inside this
/// window is held pending an admin's decision.
pub const SUSPECT_WINDOW_MS: i64 = 7 * 24 * 60 * 60_000;
/// Suspect times kept per plugin. Only the window matters; the cap bounds the
/// file when a plugin keeps failing while quarantined.
pub const MAX_SUSPECT_HISTORY: usize = 16;
/// Bounded audit history; the oldest entries roll off.
pub const MAX_POLICY_AUDIT_ENTRIES: usize = 200;

/// Where a change came from. Recorded in the audit so a person can tell an
/// automatic hold from one they (or a script) asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PolicyEntry {
    /// The desktop diagnostics shell or the safe-boot banner.
    Shell,
    /// The desktop tray's "Restart in safe mode".
    Tray,
    /// `--disable-plugins` / `--disable-plugin <id>` on the desktop.
    LaunchArg,
    /// `cognia recovery` or `cognia-server recovery` writing the file.
    Cli,
    /// `cognia-server recovery` through the running server's socket.
    Socket,
    /// The plugin manager's boot reaching its ready point.
    Boot,
    /// The recovery runtime itself (suspect attribution, the restart budget).
    Automatic,
}

/// Who acted and when. `actor` is the local account name when one is known.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyActor {
    pub entry: PolicyEntry,
    pub actor: Option<String>,
    pub at: i64,
}

impl PolicyActor {
    pub fn new(entry: PolicyEntry, actor: Option<String>, at: i64) -> Self {
        Self { entry, actor, at }
    }

    pub fn automatic(at: i64) -> Self {
        Self::new(PolicyEntry::Automatic, None, at)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SafeBootReason {
    /// The restart budget ran out with no plugin to blame.
    RestartBudget,
    /// A person asked for it.
    Operator,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeBoot {
    pub reason: SafeBootReason,
    pub entered_at: i64,
    pub entry: PolicyEntry,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayHold {
    pub since: i64,
    pub entry: PolicyEntry,
}

/// "Skip every user plugin on the next boot", written by the tray restart or
/// the CLI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserPluginsSkip {
    pub set_at: i64,
    pub entry: PolicyEntry,
    /// The boot that applied it. Consumed when that boot reaches its ready
    /// point; a boot that crashes first leaves it for the next one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claimed_by: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginHoldState {
    /// Skipped on the next boot that reaches its ready point, then cleared.
    SkipOnce,
    /// Set by the system on a second suspect inside the window. Skipped on every
    /// boot until a person confirms or releases it.
    PendingQuarantine,
    /// Set only by a person. Skipped until a person releases it; a newer
    /// version does not release it.
    Quarantined,
}

impl PluginHoldState {
    /// Stronger holds are never weakened by an automatic decision.
    fn rank(self) -> u8 {
        match self {
            Self::SkipOnce => 0,
            Self::PendingQuarantine => 1,
            Self::Quarantined => 2,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHold {
    pub state: PluginHoldState,
    pub set_at: i64,
    pub entry: PolicyEntry,
    pub reason_code: String,
    /// Version and package digest seen when the hold was set, so the plugin
    /// page can say "a newer version is installed".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_digest: Option<String>,
    /// For `SkipOnce`: the boot that applied it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claimed_by: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold: Option<PluginHold>,
    /// Epoch milliseconds of each time the plugin was judged a suspect.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suspect_at: Vec<i64>,
}

impl PluginEntry {
    fn is_empty(&self) -> bool {
        self.hold.is_none() && self.suspect_at.is_empty()
    }
}

/// What one audit entry records.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum PolicyChange {
    SkipUserPluginsOnce,
    LaunchOverride {
        disable_all: bool,
        plugin_ids: Vec<String>,
    },
    SkipPluginOnce {
        plugin_id: String,
    },
    SuspectRecorded {
        plugin_id: String,
        state: PluginHoldState,
    },
    Quarantined {
        plugin_id: String,
    },
    Released {
        plugin_id: String,
    },
    SafeBootEntered {
        reason: SafeBootReason,
    },
    SafeBootLeft,
    ReplaysResumed,
    OneShotsConsumed {
        user_plugins: bool,
        plugin_ids: Vec<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyAuditEntry {
    pub at: i64,
    pub entry: PolicyEntry,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    pub change: PolicyChange,
    pub revision_after: u64,
}

/// The persisted policy. A missing file is a default policy: nothing held.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupPolicy {
    /// Bumped by every write. Writers that read a policy, asked a person and
    /// then write pass the revision they read; a mismatch is a conflict.
    #[serde(default)]
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safe_boot: Option<SafeBoot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replays_held: Option<ReplayHold>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_resumed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_user_plugins_once: Option<UserPluginsSkip>,
    #[serde(default)]
    pub plugins: BTreeMap<String, PluginEntry>,
    #[serde(default)]
    pub audit: Vec<PolicyAuditEntry>,
}

/// Facts about a plugin the caller knows when it sets a hold.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PluginFacts {
    pub version: Option<String>,
    pub package_digest: Option<String>,
}

/// Errors a person's request can meet. Automatic transitions do not fail.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PolicyRequestError {
    #[error("plugin id must not be empty")]
    EmptyPluginId,
    #[error("plugin {0} has no hold to release")]
    NothingToRelease(String),
}

impl StartupPolicy {
    fn record(&mut self, actor: &PolicyActor, change: PolicyChange) {
        self.revision += 1;
        self.audit.push(PolicyAuditEntry {
            at: actor.at,
            entry: actor.entry,
            actor: actor.actor.clone(),
            change,
            revision_after: self.revision,
        });
        if self.audit.len() > MAX_POLICY_AUDIT_ENTRIES {
            let excess = self.audit.len() - MAX_POLICY_AUDIT_ENTRIES;
            self.audit.drain(..excess);
        }
    }

    fn entry_mut(&mut self, plugin_id: &str) -> &mut PluginEntry {
        self.plugins.entry(plugin_id.to_string()).or_default()
    }

    fn drop_empty(&mut self, plugin_id: &str) {
        if self.plugins.get(plugin_id).is_some_and(PluginEntry::is_empty) {
            self.plugins.remove(plugin_id);
        }
    }

    pub fn hold(&self, plugin_id: &str) -> Option<&PluginHold> {
        self.plugins.get(plugin_id).and_then(|entry| entry.hold.as_ref())
    }

    /// The tray restart and `recovery skip --all`: skip every user plugin on
    /// the next boot. Repeating it while one is pending changes nothing.
    pub fn skip_user_plugins_once(&mut self, actor: &PolicyActor) -> bool {
        if self.skip_user_plugins_once.is_some() {
            return false;
        }
        self.skip_user_plugins_once = Some(UserPluginsSkip {
            set_at: actor.at,
            entry: actor.entry,
            claimed_by: None,
        });
        self.record(actor, PolicyChange::SkipUserPluginsOnce);
        true
    }

    /// A person skips one plugin on the next boot. A stronger hold stays.
    pub fn skip_plugin_once(
        &mut self,
        actor: &PolicyActor,
        plugin_id: &str,
        facts: PluginFacts,
        reason_code: &str,
    ) -> Result<bool, PolicyRequestError> {
        require_id(plugin_id)?;
        if self.hold(plugin_id).is_some() {
            return Ok(false);
        }
        self.entry_mut(plugin_id).hold = Some(new_hold(
            PluginHoldState::SkipOnce,
            actor,
            reason_code,
            facts,
        ));
        self.record(
            actor,
            PolicyChange::SkipPluginOnce {
                plugin_id: plugin_id.to_string(),
            },
        );
        Ok(true)
    }

    /// The recovery runtime judged `plugin_id` a suspect. The first time inside
    /// the window it is skipped once; the second time it is held pending a
    /// person's decision. A quarantine stays a quarantine. Returns the hold the
    /// plugin carries afterwards.
    pub fn record_suspect(
        &mut self,
        at: i64,
        plugin_id: &str,
        facts: PluginFacts,
        reason_code: &str,
    ) -> PluginHoldState {
        let actor = PolicyActor::automatic(at);
        let entry = self.entry_mut(plugin_id);
        entry.suspect_at.retain(|t| at - *t < SUSPECT_WINDOW_MS);
        entry.suspect_at.push(at);
        if entry.suspect_at.len() > MAX_SUSPECT_HISTORY {
            let excess = entry.suspect_at.len() - MAX_SUSPECT_HISTORY;
            entry.suspect_at.drain(..excess);
        }
        let wanted = if entry.suspect_at.len() >= 2 {
            PluginHoldState::PendingQuarantine
        } else {
            PluginHoldState::SkipOnce
        };
        let state = match &entry.hold {
            Some(existing) if existing.state.rank() >= wanted.rank() => existing.state,
            _ => {
                entry.hold = Some(new_hold(wanted, &actor, reason_code, facts));
                wanted
            }
        };
        self.record(
            &actor,
            PolicyChange::SuspectRecorded {
                plugin_id: plugin_id.to_string(),
                state,
            },
        );
        state
    }

    /// A person quarantines a plugin, or confirms a pending quarantine.
    pub fn quarantine(
        &mut self,
        actor: &PolicyActor,
        plugin_id: &str,
        facts: PluginFacts,
        reason_code: &str,
    ) -> Result<bool, PolicyRequestError> {
        require_id(plugin_id)?;
        let entry = self.entry_mut(plugin_id);
        if entry
            .hold
            .as_ref()
            .is_some_and(|hold| hold.state == PluginHoldState::Quarantined)
        {
            return Ok(false);
        }
        // Keep the facts the pending hold recorded when the caller has none.
        let facts = match &entry.hold {
            Some(previous) if facts == PluginFacts::default() => PluginFacts {
                version: previous.version.clone(),
                package_digest: previous.package_digest.clone(),
            },
            _ => facts,
        };
        entry.hold = Some(new_hold(
            PluginHoldState::Quarantined,
            actor,
            reason_code,
            facts,
        ));
        self.record(
            actor,
            PolicyChange::Quarantined {
                plugin_id: plugin_id.to_string(),
            },
        );
        Ok(true)
    }

    /// A person releases a plugin from any hold. The suspect history goes with
    /// it: a plugin that fails again after release starts over at "skip once".
    pub fn release(
        &mut self,
        actor: &PolicyActor,
        plugin_id: &str,
    ) -> Result<(), PolicyRequestError> {
        require_id(plugin_id)?;
        let had_hold = self
            .plugins
            .get(plugin_id)
            .is_some_and(|entry| entry.hold.is_some());
        if !had_hold {
            return Err(PolicyRequestError::NothingToRelease(plugin_id.to_string()));
        }
        self.plugins.remove(plugin_id);
        self.record(
            actor,
            PolicyChange::Released {
                plugin_id: plugin_id.to_string(),
            },
        );
        Ok(())
    }

    /// Enter safe boot: every user plugin is skipped and boot replays are held
    /// until a person leaves it. Persists across restarts on purpose.
    pub fn enter_safe_boot(&mut self, actor: &PolicyActor, reason: SafeBootReason) -> bool {
        if self.safe_boot.is_some() {
            return false;
        }
        self.safe_boot = Some(SafeBoot {
            reason,
            entered_at: actor.at,
            entry: actor.entry,
            actor: actor.actor.clone(),
        });
        if self.replays_held.is_none() {
            self.replays_held = Some(ReplayHold {
                since: actor.at,
                entry: actor.entry,
            });
        }
        self.record(actor, PolicyChange::SafeBootEntered { reason });
        true
    }

    /// Leave safe boot. Boot replays are released with it.
    pub fn leave_safe_boot(&mut self, actor: &PolicyActor) -> bool {
        if self.safe_boot.is_none() && self.replays_held.is_none() {
            return false;
        }
        self.safe_boot = None;
        if self.replays_held.take().is_some() {
            self.last_resumed_at = Some(actor.at);
        }
        self.record(actor, PolicyChange::SafeBootLeft);
        true
    }

    /// "Resume automatic tasks": release held boot replays now. Safe boot, if
    /// on, keeps skipping user plugins.
    pub fn resume_replays(&mut self, actor: &PolicyActor) -> bool {
        if self.replays_held.take().is_none() {
            return false;
        }
        self.last_resumed_at = Some(actor.at);
        self.record(actor, PolicyChange::ReplaysResumed);
        true
    }

    /// Work out what boot `boot_id` must hold back, and claim the one-shots it
    /// applies. Launch overrides apply to this boot only and are audited.
    pub fn claim_for_boot(
        &mut self,
        boot_id: &str,
        overrides: &LaunchOverrides,
        at: i64,
    ) -> StartupDecision {
        let mut claimed = false;
        if let Some(skip) = self.skip_user_plugins_once.as_mut() {
            if skip.claimed_by.as_deref() != Some(boot_id) {
                skip.claimed_by = Some(boot_id.to_string());
                claimed = true;
            }
        }
        for entry in self.plugins.values_mut() {
            if let Some(hold) = entry.hold.as_mut() {
                if hold.state == PluginHoldState::SkipOnce
                    && hold.claimed_by.as_deref() != Some(boot_id)
                {
                    hold.claimed_by = Some(boot_id.to_string());
                    claimed = true;
                }
            }
            // A suspicion outside the window no longer isolates the plugin.
            let before = entry.suspect_at.len();
            entry.suspect_at.retain(|t| at - *t < SUSPECT_WINDOW_MS);
            claimed |= entry.suspect_at.len() != before;
        }
        let before = self.plugins.len();
        self.plugins.retain(|_, entry| !entry.is_empty());
        claimed |= self.plugins.len() != before;
        if !overrides.is_empty() {
            self.record(
                &PolicyActor::new(PolicyEntry::LaunchArg, None, at),
                PolicyChange::LaunchOverride {
                    disable_all: overrides.disable_all,
                    plugin_ids: overrides.disable.clone(),
                },
            );
        } else if claimed {
            // A claim is a write; readers comparing revisions must see it.
            self.revision += 1;
        }
        self.decision(boot_id, overrides)
    }

    /// The decision for `boot_id` without claiming anything (status readers).
    pub fn decision(&self, boot_id: &str, overrides: &LaunchOverrides) -> StartupDecision {
        let skip_user_plugins_reason = if self.safe_boot.is_some() {
            Some(SkipReason::SafeBoot)
        } else if overrides.disable_all {
            Some(SkipReason::LaunchArg)
        } else if self.skip_user_plugins_once.is_some() {
            Some(SkipReason::OneShot)
        } else {
            None
        };
        let mut plugins: Vec<SkippedPlugin> = self
            .plugins
            .iter()
            .filter_map(|(id, entry)| {
                entry.hold.as_ref().map(|hold| SkippedPlugin {
                    plugin_id: id.clone(),
                    state: SkippedState::from(hold.state),
                    reason_code: hold.reason_code.clone(),
                    version: hold.version.clone(),
                    package_digest: hold.package_digest.clone(),
                })
            })
            .collect();
        for id in &overrides.disable {
            if !plugins.iter().any(|plugin| &plugin.plugin_id == id) {
                plugins.push(SkippedPlugin {
                    plugin_id: id.clone(),
                    state: SkippedState::LaunchArg,
                    reason_code: "recovery.launch_arg".into(),
                    version: None,
                    package_digest: None,
                });
            }
        }
        let isolate = self
            .plugins
            .iter()
            .filter(|(id, entry)| {
                entry.hold.is_none()
                    && !entry.suspect_at.is_empty()
                    && !overrides.disable.iter().any(|disabled| disabled == *id)
            })
            .map(|(id, _)| id.clone())
            .collect();
        StartupDecision {
            boot_id: boot_id.to_string(),
            revision: self.revision,
            isolate,
            mode: if self.safe_boot.is_some() {
                StartupMode::Safe
            } else {
                StartupMode::Normal
            },
            skip_user_plugins: skip_user_plugins_reason.is_some(),
            skip_user_plugins_reason,
            plugins,
            replays_held: self.replays_held.is_some(),
            safe_boot: self.safe_boot.clone(),
            unreadable: None,
        }
    }

    /// Boot `boot_id` reached its ready point: every admitted plugin finished
    /// activating. Consume the one-shots it claimed. Returns whether anything
    /// was consumed.
    pub fn consume_boot(&mut self, boot_id: &str, at: i64) -> bool {
        let user_plugins = self
            .skip_user_plugins_once
            .as_ref()
            .is_some_and(|skip| skip.claimed_by.as_deref() == Some(boot_id));
        if user_plugins {
            self.skip_user_plugins_once = None;
        }
        let mut plugin_ids = Vec::new();
        for (id, entry) in self.plugins.iter_mut() {
            let consumed = entry.hold.as_ref().is_some_and(|hold| {
                hold.state == PluginHoldState::SkipOnce
                    && hold.claimed_by.as_deref() == Some(boot_id)
            });
            if consumed {
                entry.hold = None;
                plugin_ids.push(id.clone());
            }
        }
        for id in &plugin_ids {
            self.drop_empty(id);
        }
        if !user_plugins && plugin_ids.is_empty() {
            return false;
        }
        self.record(
            &PolicyActor::new(PolicyEntry::Boot, None, at),
            PolicyChange::OneShotsConsumed {
                user_plugins,
                plugin_ids,
            },
        );
        true
    }
}

/// A person's change to the policy, as every entry sends it: the desktop
/// shell and tray over IPC, `cognia recovery` and `cognia-server recovery`
/// directly or over the server socket. One shape, one [`StartupPolicy::apply`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "action")]
pub enum StartupPolicyRequest {
    SkipUserPluginsOnce,
    #[serde(rename_all = "camelCase")]
    SkipPluginOnce {
        plugin_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        package_digest: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Quarantine {
        plugin_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        package_digest: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Release { plugin_id: String },
    EnterSafeBoot,
    LeaveSafeBoot,
    ResumeReplays,
}

impl StartupPolicy {
    /// Apply a person's request. Returns whether the policy changed; a request
    /// that is already satisfied changes nothing and is not an error, except a
    /// release of a plugin that holds nothing.
    pub fn apply(
        &mut self,
        actor: &PolicyActor,
        request: StartupPolicyRequest,
    ) -> Result<bool, PolicyRequestError> {
        match request {
            StartupPolicyRequest::SkipUserPluginsOnce => Ok(self.skip_user_plugins_once(actor)),
            StartupPolicyRequest::SkipPluginOnce {
                plugin_id,
                version,
                package_digest,
            } => self.skip_plugin_once(
                actor,
                &plugin_id,
                PluginFacts {
                    version,
                    package_digest,
                },
                "recovery.operator",
            ),
            StartupPolicyRequest::Quarantine {
                plugin_id,
                version,
                package_digest,
            } => self.quarantine(
                actor,
                &plugin_id,
                PluginFacts {
                    version,
                    package_digest,
                },
                "recovery.operator",
            ),
            StartupPolicyRequest::Release { plugin_id } => {
                self.release(actor, &plugin_id).map(|()| true)
            }
            StartupPolicyRequest::EnterSafeBoot => {
                Ok(self.enter_safe_boot(actor, SafeBootReason::Operator))
            }
            StartupPolicyRequest::LeaveSafeBoot => Ok(self.leave_safe_boot(actor)),
            StartupPolicyRequest::ResumeReplays => Ok(self.resume_replays(actor)),
        }
    }
}

fn require_id(plugin_id: &str) -> Result<(), PolicyRequestError> {
    if plugin_id.trim().is_empty() {
        Err(PolicyRequestError::EmptyPluginId)
    } else {
        Ok(())
    }
}

fn new_hold(
    state: PluginHoldState,
    actor: &PolicyActor,
    reason_code: &str,
    facts: PluginFacts,
) -> PluginHold {
    PluginHold {
        state,
        set_at: actor.at,
        entry: actor.entry,
        reason_code: reason_code.to_string(),
        version: facts.version,
        package_digest: facts.package_digest,
        claimed_by: None,
    }
}

/// Launch arguments for one boot. Never persisted as holds.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LaunchOverrides {
    pub disable_all: bool,
    pub disable: Vec<String>,
}

impl LaunchOverrides {
    pub fn is_empty(&self) -> bool {
        !self.disable_all && self.disable.is_empty()
    }

    /// Parse `--disable-plugins` and `--disable-plugin <id>` (or
    /// `--disable-plugin=<id>`) out of a process's arguments. Unknown arguments
    /// are left to their own parsers.
    pub fn from_args<I, S>(args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut overrides = Self::default();
        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            let arg = arg.as_ref();
            // Everything after `--` is positional (the workspace path), as
            // the desktop's argument parser reads it.
            if arg == "--" {
                break;
            }
            if arg == "--disable-plugins" {
                overrides.disable_all = true;
            } else if arg == "--disable-plugin" {
                if let Some(id) = args.next() {
                    overrides.push(id.as_ref());
                }
            } else if let Some(id) = arg.strip_prefix("--disable-plugin=") {
                overrides.push(id);
            }
        }
        overrides
    }

    fn push(&mut self, id: &str) {
        let id = id.trim();
        if !id.is_empty() && !id.starts_with("--") && !self.disable.iter().any(|known| known == id) {
            self.disable.push(id.to_string());
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StartupMode {
    Normal,
    /// Safe boot: user plugins skipped, boot replays held, until a person
    /// leaves it.
    Safe,
    /// The policy file could not be trusted. User plugins and boot replays are
    /// held, and diagnostics say why.
    Minimal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkipReason {
    SafeBoot,
    OneShot,
    LaunchArg,
    Minimal,
    /// A person kept the plugins subsystem off in the diagnostics shell. The
    /// recovery controller adds it from `recovery-state.json`; the policy file
    /// never produces it. Lasts until the plugins check is retried.
    KeptOff,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkippedState {
    SkipOnce,
    PendingQuarantine,
    Quarantined,
    LaunchArg,
}

impl From<PluginHoldState> for SkippedState {
    fn from(state: PluginHoldState) -> Self {
        match state {
            PluginHoldState::SkipOnce => Self::SkipOnce,
            PluginHoldState::PendingQuarantine => Self::PendingQuarantine,
            PluginHoldState::Quarantined => Self::Quarantined,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedPlugin {
    pub plugin_id: String,
    pub state: SkippedState,
    pub reason_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_digest: Option<String>,
}

/// Why the policy file could not be trusted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum UnreadableReason {
    Io { message: String },
    Parse { message: String },
    /// The file belongs to another account than the directory it sits in.
    WrongOwner { file_uid: u32, expected_uid: u32 },
    /// Group or others may write it.
    InsecurePermissions { mode: u32 },
}

/// What one boot must hold back. The plugin manager and every boot replay
/// read this before they run anything. "User plugins" means every plugin whose
/// source is not `builtin`; built-ins are only ever held one by one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupDecision {
    pub boot_id: String,
    pub revision: u64,
    pub mode: StartupMode,
    pub skip_user_plugins: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_user_plugins_reason: Option<SkipReason>,
    pub plugins: Vec<SkippedPlugin>,
    /// Admitted plugins with a suspicion inside the window: each activates
    /// alone, so a repeat failure names only it and never the plugins that
    /// happened to be activating beside it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub isolate: Vec<String>,
    pub replays_held: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safe_boot: Option<SafeBoot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unreadable: Option<UnreadableReason>,
}

/// Why a start holds what it holds, as one low-cardinality label for readiness
/// and alerting (ADR-0260 §6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HoldReasonClass {
    /// Nothing is held.
    None,
    /// The restart budget ran out with no plugin to blame.
    RestartBudget,
    /// A person turned safe boot on.
    Operator,
    /// The policy file cannot be trusted.
    UntrustedPolicy,
    /// A normal start that skips some plugins (a suspect, a one-shot, a launch
    /// argument, plugins kept off) or still holds interrupted work.
    Partial,
}

impl HoldReasonClass {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::RestartBudget => "restartBudget",
            Self::Operator => "operator",
            Self::UntrustedPolicy => "untrustedPolicy",
            Self::Partial => "partial",
        }
    }
}

impl StartupMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Safe => "safe",
            Self::Minimal => "minimal",
        }
    }
}

impl StartupDecision {
    /// Why this start holds what it holds.
    pub fn reason_class(&self) -> HoldReasonClass {
        match self.mode {
            StartupMode::Minimal => HoldReasonClass::UntrustedPolicy,
            StartupMode::Safe => match self.safe_boot.as_ref().map(|safe| safe.reason) {
                Some(SafeBootReason::RestartBudget) => HoldReasonClass::RestartBudget,
                _ => HoldReasonClass::Operator,
            },
            StartupMode::Normal
                if self.skip_user_plugins || !self.plugins.is_empty() || self.replays_held =>
            {
                HoldReasonClass::Partial
            }
            StartupMode::Normal => HoldReasonClass::None,
        }
    }

    /// The decision when the policy file cannot be trusted: hold every user
    /// plugin and every boot replay, and say why.
    pub fn minimal(boot_id: &str, reason: UnreadableReason, overrides: &LaunchOverrides) -> Self {
        Self {
            boot_id: boot_id.to_string(),
            revision: 0,
            mode: StartupMode::Minimal,
            skip_user_plugins: true,
            skip_user_plugins_reason: Some(SkipReason::Minimal),
            plugins: overrides
                .disable
                .iter()
                .map(|id| SkippedPlugin {
                    plugin_id: id.clone(),
                    state: SkippedState::LaunchArg,
                    reason_code: "recovery.launch_arg".into(),
                    version: None,
                    package_digest: None,
                })
                .collect(),
            isolate: Vec::new(),
            replays_held: true,
            safe_boot: None,
            unreadable: Some(reason),
        }
    }
}

/// One line of the activation log: a plugin started or finished activating in
/// boot `boot_id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivationMark {
    pub boot_id: String,
    pub plugin_id: String,
    pub phase: ActivationPhase,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_digest: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActivationPhase {
    Started,
    Finished,
}

/// A plugin that started activating in a boot that then failed, and never
/// finished.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Suspect {
    pub plugin_id: String,
    pub facts: PluginFacts,
}

/// The most recent boot in the log, by order of appearance.
pub fn latest_boot_id(marks: &[ActivationMark]) -> Option<&str> {
    marks.last().map(|mark| mark.boot_id.as_str())
}

/// Plugins of `boot_id` that started and did not finish. The plugin manager
/// activates one user plugin at a time, so a failed boot normally names one;
/// several are returned as they are and each is skipped once.
pub fn suspects_for_boot(marks: &[ActivationMark], boot_id: &str) -> Vec<Suspect> {
    let mut open: Vec<Suspect> = Vec::new();
    for mark in marks.iter().filter(|mark| mark.boot_id == boot_id) {
        match mark.phase {
            ActivationPhase::Started => {
                open.retain(|suspect| suspect.plugin_id != mark.plugin_id);
                open.push(Suspect {
                    plugin_id: mark.plugin_id.clone(),
                    facts: PluginFacts {
                        version: mark.version.clone(),
                        package_digest: mark.package_digest.clone(),
                    },
                });
            }
            ActivationPhase::Finished => {
                open.retain(|suspect| suspect.plugin_id != mark.plugin_id);
            }
        }
    }
    open
}

/// Record every suspect of a failed boot into the policy. Returns each
/// plugin's hold afterwards.
pub fn attribute_failed_boot(
    policy: &mut StartupPolicy,
    marks: &[ActivationMark],
    boot_id: &str,
    at: i64,
) -> Vec<(String, PluginHoldState)> {
    suspects_for_boot(marks, boot_id)
        .into_iter()
        .map(|suspect| {
            let state = policy.record_suspect(
                at,
                &suspect.plugin_id,
                suspect.facts,
                "recovery.activation_unfinished",
            );
            (suspect.plugin_id, state)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_790_000_000_000;
    const HOUR: i64 = 60 * 60_000;
    const DAY: i64 = 24 * HOUR;

    fn person(at: i64) -> PolicyActor {
        PolicyActor::new(PolicyEntry::Cli, Some("max".into()), at)
    }

    fn facts(version: &str) -> PluginFacts {
        PluginFacts {
            version: Some(version.into()),
            package_digest: Some(format!("sha256:{version}")),
        }
    }

    fn mark(boot: &str, plugin: &str, phase: ActivationPhase) -> ActivationMark {
        ActivationMark {
            boot_id: boot.into(),
            plugin_id: plugin.into(),
            phase,
            at: T0,
            version: Some("1.0.0".into()),
            package_digest: None,
        }
    }

    #[test]
    fn a_default_policy_holds_nothing() {
        let policy = StartupPolicy::default();
        let decision = policy.decision("boot-1", &LaunchOverrides::default());
        assert_eq!(decision.mode, StartupMode::Normal);
        assert!(!decision.skip_user_plugins);
        assert!(decision.plugins.is_empty());
        assert!(!decision.replays_held);
    }

    #[test]
    fn a_first_suspect_is_skipped_once_and_a_second_inside_the_window_is_held_pending() {
        let mut policy = StartupPolicy::default();
        assert_eq!(
            policy.record_suspect(T0, "fault", facts("1.0.0"), "r"),
            PluginHoldState::SkipOnce
        );
        let decision = policy.claim_for_boot("boot-2", &LaunchOverrides::default(), T0);
        assert!(policy.consume_boot("boot-2", T0 + 1));
        assert!(policy.hold("fault").is_none(), "skip once is consumed");
        assert_eq!(decision.plugins[0].state, SkippedState::SkipOnce);

        assert_eq!(
            policy.record_suspect(T0 + 6 * DAY, "fault", facts("1.0.0"), "r"),
            PluginHoldState::PendingQuarantine
        );
        policy.claim_for_boot("boot-3", &LaunchOverrides::default(), T0 + 6 * DAY);
        assert!(!policy.consume_boot("boot-3", T0 + 6 * DAY));
        assert_eq!(
            policy.hold("fault").map(|hold| hold.state),
            Some(PluginHoldState::PendingQuarantine),
            "a pending hold survives every boot"
        );
    }

    #[test]
    fn a_suspect_outside_the_window_starts_over() {
        let mut policy = StartupPolicy::default();
        policy.record_suspect(T0, "fault", facts("1.0.0"), "r");
        policy.claim_for_boot("b", &LaunchOverrides::default(), T0);
        policy.consume_boot("b", T0);
        assert_eq!(
            policy.record_suspect(T0 + 7 * DAY, "fault", facts("1.0.0"), "r"),
            PluginHoldState::SkipOnce
        );
    }

    #[test]
    fn an_automatic_suspect_never_weakens_a_quarantine() {
        let mut policy = StartupPolicy::default();
        policy
            .quarantine(&person(T0), "fault", facts("1.0.0"), "operator")
            .unwrap();
        assert_eq!(
            policy.record_suspect(T0 + 1, "fault", facts("2.0.0"), "r"),
            PluginHoldState::Quarantined
        );
        assert_eq!(
            policy.hold("fault").and_then(|hold| hold.version.clone()),
            Some("1.0.0".into())
        );
    }

    #[test]
    fn confirming_a_pending_quarantine_keeps_its_facts() {
        let mut policy = StartupPolicy::default();
        policy.record_suspect(T0, "fault", facts("1.0.0"), "r");
        policy.record_suspect(T0 + HOUR, "fault", facts("1.0.0"), "r");
        assert!(policy
            .quarantine(&person(T0 + 2 * HOUR), "fault", PluginFacts::default(), "confirmed")
            .unwrap());
        let hold = policy.hold("fault").unwrap();
        assert_eq!(hold.state, PluginHoldState::Quarantined);
        assert_eq!(hold.version.as_deref(), Some("1.0.0"));
        assert_eq!(hold.entry, PolicyEntry::Cli);
        // Quarantining again changes nothing and writes nothing.
        let revision = policy.revision;
        assert!(!policy
            .quarantine(&person(T0 + 3 * HOUR), "fault", PluginFacts::default(), "again")
            .unwrap());
        assert_eq!(policy.revision, revision);
    }

    #[test]
    fn release_clears_the_hold_and_the_suspect_history() {
        let mut policy = StartupPolicy::default();
        policy.record_suspect(T0, "fault", facts("1.0.0"), "r");
        policy.record_suspect(T0 + HOUR, "fault", facts("1.0.0"), "r");
        policy.release(&person(T0 + 2 * HOUR), "fault").unwrap();
        assert!(!policy.plugins.contains_key("fault"));
        assert_eq!(
            policy.record_suspect(T0 + 3 * HOUR, "fault", facts("1.0.0"), "r"),
            PluginHoldState::SkipOnce,
            "after a release the plugin starts over"
        );
        assert_eq!(
            policy.release(&person(T0), "other"),
            Err(PolicyRequestError::NothingToRelease("other".into()))
        );
        assert_eq!(
            policy.release(&person(T0), " "),
            Err(PolicyRequestError::EmptyPluginId)
        );
    }

    #[test]
    fn a_one_shot_survives_a_boot_that_crashed_before_its_ready_point() {
        let mut policy = StartupPolicy::default();
        assert!(policy.skip_user_plugins_once(&PolicyActor::new(PolicyEntry::Tray, None, T0)));
        assert!(!policy.skip_user_plugins_once(&PolicyActor::new(PolicyEntry::Tray, None, T0)));
        policy
            .skip_plugin_once(&person(T0), "fault", PluginFacts::default(), "operator")
            .unwrap();

        let first = policy.claim_for_boot("boot-a", &LaunchOverrides::default(), T0);
        assert!(first.skip_user_plugins);
        assert_eq!(first.skip_user_plugins_reason, Some(SkipReason::OneShot));
        // boot-a crashed: no consume. boot-b claims the same one-shots.
        let second = policy.claim_for_boot("boot-b", &LaunchOverrides::default(), T0 + 1);
        assert!(second.skip_user_plugins);
        assert!(!policy.consume_boot("boot-a", T0 + 2), "a stale boot consumes nothing");
        assert!(policy.consume_boot("boot-b", T0 + 3));
        assert!(policy.skip_user_plugins_once.is_none());
        assert!(policy.plugins.is_empty());
        assert_eq!(
            policy.audit.last().map(|entry| &entry.change),
            Some(&PolicyChange::OneShotsConsumed {
                user_plugins: true,
                plugin_ids: vec!["fault".into()],
            })
        );
    }

    #[test]
    fn a_one_shot_set_after_a_boot_started_waits_for_the_next_boot() {
        let mut policy = StartupPolicy::default();
        policy.claim_for_boot("boot-a", &LaunchOverrides::default(), T0);
        policy.skip_user_plugins_once(&person(T0 + 1));
        assert!(!policy.consume_boot("boot-a", T0 + 2));
        assert!(policy.skip_user_plugins_once.is_some());
    }

    #[test]
    fn a_person_skip_does_not_weaken_a_stronger_hold() {
        let mut policy = StartupPolicy::default();
        policy
            .quarantine(&person(T0), "fault", PluginFacts::default(), "operator")
            .unwrap();
        assert!(!policy
            .skip_plugin_once(&person(T0), "fault", PluginFacts::default(), "operator")
            .unwrap());
        assert_eq!(
            policy.hold("fault").map(|hold| hold.state),
            Some(PluginHoldState::Quarantined)
        );
    }

    #[test]
    fn safe_boot_holds_replays_and_persists_until_left() {
        let mut policy = StartupPolicy::default();
        let actor = PolicyActor::automatic(T0);
        assert!(policy.enter_safe_boot(&actor, SafeBootReason::RestartBudget));
        assert!(!policy.enter_safe_boot(&actor, SafeBootReason::Operator));
        for boot in ["b1", "b2", "b3"] {
            let decision = policy.claim_for_boot(boot, &LaunchOverrides::default(), T0);
            assert_eq!(decision.mode, StartupMode::Safe);
            assert_eq!(decision.skip_user_plugins_reason, Some(SkipReason::SafeBoot));
            assert!(decision.replays_held);
            policy.consume_boot(boot, T0);
        }
        assert!(policy.leave_safe_boot(&person(T0 + HOUR)));
        let decision = policy.decision("b4", &LaunchOverrides::default());
        assert_eq!(decision.mode, StartupMode::Normal);
        assert!(!decision.replays_held);
        assert_eq!(policy.last_resumed_at, Some(T0 + HOUR));
    }

    #[test]
    fn resuming_replays_keeps_safe_boot_skipping_user_plugins() {
        let mut policy = StartupPolicy::default();
        policy.enter_safe_boot(&PolicyActor::automatic(T0), SafeBootReason::RestartBudget);
        assert!(policy.resume_replays(&person(T0 + 1)));
        assert!(!policy.resume_replays(&person(T0 + 2)));
        let decision = policy.decision("b", &LaunchOverrides::default());
        assert_eq!(decision.mode, StartupMode::Safe);
        assert!(decision.skip_user_plugins);
        assert!(!decision.replays_held);
    }

    #[test]
    fn launch_overrides_apply_to_one_boot_and_are_audited() {
        let mut policy = StartupPolicy::default();
        let overrides = LaunchOverrides::from_args([
            "cognia",
            "--disable-plugin",
            "a",
            "--disable-plugin=b",
            "--disable-plugin=a",
            "--other",
        ]);
        assert_eq!(overrides.disable, vec!["a".to_string(), "b".to_string()]);
        assert!(!overrides.disable_all);
        let decision = policy.claim_for_boot("boot-1", &overrides, T0);
        assert_eq!(decision.plugins.len(), 2);
        assert!(decision
            .plugins
            .iter()
            .all(|plugin| plugin.state == SkippedState::LaunchArg));
        assert!(policy.plugins.is_empty(), "never persisted as holds");
        assert!(matches!(
            policy.audit.last().map(|entry| &entry.change),
            Some(PolicyChange::LaunchOverride { .. })
        ));
        assert!(!policy.decision("boot-2", &LaunchOverrides::default()).skip_user_plugins);

        let all = LaunchOverrides::from_args(["--disable-plugins"]);
        let decision = policy.claim_for_boot("boot-3", &all, T0);
        assert_eq!(decision.skip_user_plugins_reason, Some(SkipReason::LaunchArg));

        // After `--` every argument is positional, as the desktop parser reads it.
        let positional = LaunchOverrides::from_args(["cognia", "--", "--disable-plugins"]);
        assert!(positional.is_empty());
    }

    #[test]
    fn a_dangling_disable_plugin_flag_names_nothing() {
        let overrides = LaunchOverrides::from_args(["--disable-plugin", "--disable-plugins"]);
        assert!(overrides.disable.is_empty());
        assert!(!overrides.disable_all, "the next flag was consumed as the id slot");
        let overrides = LaunchOverrides::from_args(["--disable-plugin"]);
        assert!(overrides.is_empty());
    }

    #[test]
    fn each_start_names_why_it_holds_what_it_holds() {
        let none = LaunchOverrides::default();
        let mut policy = StartupPolicy::default();
        assert_eq!(
            policy.decision("b", &none).reason_class(),
            HoldReasonClass::None
        );

        policy
            .skip_plugin_once(&person(T0), "fault", PluginFacts::default(), "r")
            .unwrap();
        let partial = policy.decision("b", &none);
        assert_eq!(partial.mode, StartupMode::Normal);
        assert_eq!(partial.reason_class(), HoldReasonClass::Partial);

        policy.enter_safe_boot(&PolicyActor::automatic(T0), SafeBootReason::RestartBudget);
        assert_eq!(
            policy.decision("b", &none).reason_class(),
            HoldReasonClass::RestartBudget
        );
        policy.leave_safe_boot(&person(T0));
        policy.enter_safe_boot(&person(T0), SafeBootReason::Operator);
        assert_eq!(
            policy.decision("b", &none).reason_class(),
            HoldReasonClass::Operator
        );

        let minimal = StartupDecision::minimal(
            "b",
            UnreadableReason::Parse {
                message: "x".into(),
            },
            &none,
        );
        assert_eq!(minimal.reason_class(), HoldReasonClass::UntrustedPolicy);
        assert_eq!(minimal.reason_class().as_str(), "untrustedPolicy");
        assert_eq!(minimal.mode.as_str(), "minimal");
    }

    #[test]
    fn a_minimal_decision_holds_everything_and_says_why() {
        let decision = StartupDecision::minimal(
            "boot-1",
            UnreadableReason::Parse {
                message: "expected value".into(),
            },
            &LaunchOverrides::default(),
        );
        assert_eq!(decision.mode, StartupMode::Minimal);
        assert!(decision.skip_user_plugins);
        assert!(decision.replays_held);
        assert!(decision.unreadable.is_some());
    }

    #[test]
    fn every_write_bumps_the_revision_and_the_audit_is_bounded() {
        let mut policy = StartupPolicy::default();
        for i in 0..(MAX_POLICY_AUDIT_ENTRIES as i64 + 50) {
            let id = format!("p{i}");
            policy
                .skip_plugin_once(&person(T0 + i), &id, PluginFacts::default(), "r")
                .unwrap();
        }
        assert_eq!(policy.revision, MAX_POLICY_AUDIT_ENTRIES as u64 + 50);
        assert_eq!(policy.audit.len(), MAX_POLICY_AUDIT_ENTRIES);
        assert_eq!(
            policy.audit.last().map(|entry| entry.revision_after),
            Some(policy.revision)
        );
    }

    #[test]
    fn the_suspect_history_is_bounded() {
        let mut policy = StartupPolicy::default();
        policy
            .quarantine(&person(T0), "fault", PluginFacts::default(), "r")
            .unwrap();
        for i in 0..40 {
            policy.record_suspect(T0 + i, "fault", PluginFacts::default(), "r");
        }
        assert_eq!(policy.plugins["fault"].suspect_at.len(), MAX_SUSPECT_HISTORY);
    }

    #[test]
    fn the_suspect_is_the_plugin_that_started_and_did_not_finish() {
        let marks = vec![
            mark("boot-1", "a", ActivationPhase::Started),
            mark("boot-1", "a", ActivationPhase::Finished),
            mark("boot-1", "b", ActivationPhase::Started),
            mark("boot-0", "c", ActivationPhase::Started),
        ];
        let suspects = suspects_for_boot(&marks, "boot-1");
        assert_eq!(suspects.len(), 1);
        assert_eq!(suspects[0].plugin_id, "b");
        assert_eq!(suspects[0].facts.version.as_deref(), Some("1.0.0"));
        assert_eq!(latest_boot_id(&marks), Some("boot-0"));

        // A plugin that started again after finishing is open again.
        let marks = vec![
            mark("boot-2", "a", ActivationPhase::Started),
            mark("boot-2", "a", ActivationPhase::Finished),
            mark("boot-2", "a", ActivationPhase::Started),
        ];
        assert_eq!(suspects_for_boot(&marks, "boot-2").len(), 1);
    }

    #[test]
    fn attributing_a_failed_boot_records_each_suspect() {
        let mut policy = StartupPolicy::default();
        let marks = vec![mark("boot-1", "fault", ActivationPhase::Started)];
        let held = attribute_failed_boot(&mut policy, &marks, "boot-1", T0);
        assert_eq!(held, vec![("fault".to_string(), PluginHoldState::SkipOnce)]);
        assert_eq!(
            policy.hold("fault").and_then(|hold| hold.version.clone()),
            Some("1.0.0".into())
        );
        assert!(attribute_failed_boot(&mut policy, &marks, "boot-x", T0).is_empty());
    }

    #[test]
    fn the_policy_round_trips_with_camel_case_keys() {
        let mut policy = StartupPolicy::default();
        policy.enter_safe_boot(&PolicyActor::automatic(T0), SafeBootReason::RestartBudget);
        policy.record_suspect(T0, "fault", facts("1.0.0"), "r");
        let json = serde_json::to_string(&policy).unwrap();
        assert!(json.contains("\"safeBoot\""));
        assert!(json.contains("\"replaysHeld\""));
        assert!(json.contains("\"suspectAt\""));
        assert!(json.contains("\"state\":\"skipOnce\""));
        assert!(json.contains("\"kind\":\"suspectRecorded\""));
        assert!(!json.contains("version\":1"), "no schema version field");
        let back: StartupPolicy = serde_json::from_str(&json).unwrap();
        assert_eq!(back, policy);
        // An empty object is a default policy.
        assert_eq!(
            serde_json::from_str::<StartupPolicy>("{}").unwrap(),
            StartupPolicy::default()
        );
    }

    #[test]
    fn requests_arrive_in_one_wire_shape_and_apply_through_one_function() {
        let request: StartupPolicyRequest = serde_json::from_value(serde_json::json!({
            "action": "quarantine",
            "pluginId": "fault",
            "version": "1.0.0"
        }))
        .unwrap();
        let mut policy = StartupPolicy::default();
        assert!(policy.apply(&person(T0), request).unwrap());
        let hold = policy.hold("fault").unwrap();
        assert_eq!(hold.state, PluginHoldState::Quarantined);
        assert_eq!(hold.reason_code, "recovery.operator");

        for (wire, changed) in [
            (serde_json::json!({ "action": "skipUserPluginsOnce" }), true),
            (serde_json::json!({ "action": "enterSafeBoot" }), true),
            (serde_json::json!({ "action": "resumeReplays" }), true),
            (serde_json::json!({ "action": "resumeReplays" }), false),
            (serde_json::json!({ "action": "leaveSafeBoot" }), true),
            (serde_json::json!({ "action": "release", "pluginId": "fault" }), true),
        ] {
            let request: StartupPolicyRequest = serde_json::from_value(wire.clone()).unwrap();
            assert_eq!(policy.apply(&person(T0), request).unwrap(), changed, "{wire}");
        }
        assert!(policy
            .apply(
                &person(T0),
                StartupPolicyRequest::Release {
                    plugin_id: "fault".into()
                }
            )
            .is_err());
        assert!(serde_json::from_value::<StartupPolicyRequest>(
            serde_json::json!({ "action": "deleteEverything" })
        )
        .is_err());
    }

    #[test]
    fn the_decision_serializes_for_the_renderer() {
        let mut policy = StartupPolicy::default();
        policy.record_suspect(T0, "fault", facts("1.0.0"), "r");
        let decision = policy.claim_for_boot("boot-1", &LaunchOverrides::default(), T0);
        let json = serde_json::to_value(&decision).unwrap();
        assert_eq!(json["bootId"], "boot-1");
        assert_eq!(json["mode"], "normal");
        assert_eq!(json["skipUserPlugins"], false);
        assert_eq!(json["replaysHeld"], false);
        assert_eq!(json["plugins"][0]["pluginId"], "fault");
        assert_eq!(json["plugins"][0]["state"], "skipOnce");
        assert!(json.get("unreadable").is_none());
        assert!(json.get("isolate").is_none(), "a held plugin is skipped, not isolated");
    }

    #[test]
    fn a_suspected_plugin_activates_alone_until_its_suspicion_expires() {
        let mut policy = StartupPolicy::default();
        policy.record_suspect(T0, "fault", facts("1.0.0"), "r");
        let held = policy.claim_for_boot("boot-1", &LaunchOverrides::default(), T0);
        assert!(held.isolate.is_empty());
        assert!(policy.consume_boot("boot-1", T0 + 1));

        // Admitted again, but alone: a repeat failure names only it.
        let next = policy.claim_for_boot("boot-2", &LaunchOverrides::default(), T0 + 2);
        assert!(next.plugins.is_empty());
        assert_eq!(next.isolate, ["fault"]);
        assert_eq!(serde_json::to_value(&next).unwrap()["isolate"][0], "fault");

        // Held by a launch argument: skipped, so not isolated.
        let skipped =
            policy.decision("boot-3", &LaunchOverrides::from_args(["--disable-plugin", "fault"]));
        assert!(skipped.isolate.is_empty());

        // Outside the window the suspicion is gone and so is the entry.
        let later = policy.claim_for_boot("boot-4", &LaunchOverrides::default(), T0 + 8 * DAY);
        assert!(later.isolate.is_empty());
        assert!(!policy.plugins.contains_key("fault"));
    }

    #[test]
    fn tagged_variants_spell_their_fields_in_camel_case() {
        // `rename_all` on an enum renames variants only; the fields inside a
        // struct variant need `rename_all_fields`, or they reach the renderer
        // and the audit file in snake_case.
        let reason = serde_json::to_value(UnreadableReason::WrongOwner {
            file_uid: 0,
            expected_uid: 501,
        })
        .unwrap();
        assert_eq!(
            reason,
            serde_json::json!({ "kind": "wrongOwner", "fileUid": 0, "expectedUid": 501 })
        );
        let change = serde_json::to_value(PolicyChange::LaunchOverride {
            disable_all: true,
            plugin_ids: vec!["fault".into()],
        })
        .unwrap();
        assert_eq!(
            change,
            serde_json::json!({ "kind": "launchOverride", "disableAll": true, "pluginIds": ["fault"] })
        );
        let consumed = serde_json::to_value(PolicyChange::OneShotsConsumed {
            user_plugins: true,
            plugin_ids: vec![],
        })
        .unwrap();
        assert_eq!(consumed["userPlugins"], true);
    }
}
