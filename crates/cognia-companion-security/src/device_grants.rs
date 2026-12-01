//! The elevated-grant vocabulary.
//!
//! [`GrantKind`] is the shared vocabulary for the four elevated grants a
//! paired device can hold, and [`GrantKind::capabilities`] is the **single**
//! mapping from a grant to the canonical SecurityStore capabilities that the
//! request-path gates actually check. Every writer of a grant goes through it —
//! the desktop toggles (`companion_api::commands::companion_set_remote_terminal`
//! and its siblings) and the `cognia-server devices grant/revoke` CLI — and
//! the workspace access check reads the control grant's set from it, so a
//! capability added to a grant lands on every host type at once.
//!
//! Authorization itself is the SecurityStore's `capability_grants` table,
//! checked on the request path by
//! `companion_api::remote_execution::authorize_capability` and by the two direct
//! `has_capability` gates in `companion_api::rpc` and `companion_api::ws_terminal`.

/// Which elevated capability a grant refers to.
///
/// Deliberately three kinds rather than one flag with sub-bits. Remote control
/// means steering work this host already decided to run; agent control means
/// launching a new process; terminal means an interactive shell. Granting
/// someone the ability to write files must not silently also grant process
/// execution, and a single switch labelled "remote control" would do exactly
/// that.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantKind {
    /// Steer sessions, write files, push commits.
    Control,
    /// Start and drive external agents.
    AgentControl,
    /// Create, attach to, and control interactive terminal sessions.
    Terminal,
    /// Browse and transfer files over an SSH profile the desktop synchronized
    /// (ADR-0162).
    ///
    /// Separate from [`GrantKind::Terminal`] because it is a strictly smaller
    /// thing to grant. A device with a shell on that machine can already `cat`
    /// and `>` every file on it, so `ssh.files` adds nothing to a device that
    /// holds `terminal.open`. The reverse is the case worth having: files
    /// without a shell is read and write without code execution, and folding
    /// the two switches together would make that combination unexpressible.
    SshFiles,
}

impl GrantKind {
    pub fn as_str(self) -> &'static str {
        match self {
            GrantKind::Control => "control",
            GrantKind::AgentControl => "agent-control",
            GrantKind::Terminal => "terminal",
            GrantKind::SshFiles => "ssh-files",
        }
    }

    /// The canonical SecurityStore capabilities this grant maps onto.
    ///
    /// This is the only place the mapping exists. The desktop toggles and the
    /// `cognia-server devices` CLI both route through it, so neither can drift
    /// into granting a capability the other does not — which is how a toggle
    /// ends up writing something no gate reads.
    pub fn capabilities(self) -> &'static [&'static str] {
        match self {
            GrantKind::Control => &[
                "agent.run",
                "workspace.read",
                "workspace.write",
                "git.write",
                "workflow.run",
            ],
            GrantKind::AgentControl => &["process.spawn"],
            GrantKind::Terminal => &["terminal.open"],
            GrantKind::SshFiles => &["ssh.files"],
        }
    }

    /// Every kind, so callers can project a whole capability snapshot without
    /// restating the list (and silently forgetting one when a kind is added).
    pub fn all() -> [GrantKind; 4] {
        [
            GrantKind::Control,
            GrantKind::AgentControl,
            GrantKind::Terminal,
            GrantKind::SshFiles,
        ]
    }
}

/// Kind of pairing invitation issued by a Host (ADR-0245 §1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InvitationKind {
    /// Full owner invitation for a person's own devices (existing defaults).
    Owner,
    /// Zero-grant restricted invitation: starts with no workspace grants and no
    /// Host management capabilities until explicitly granted per workspace.
    Restricted,
}

impl InvitationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Restricted => "restricted",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "owner" => Some(Self::Owner),
            "restricted" => Some(Self::Restricted),
            _ => None,
        }
    }
}

/// Per-workspace capability grantable to a restricted paired device (ADR-0245 §2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub enum WorkspaceCapability {
    #[serde(rename = "files.read")]
    FilesRead,
    #[serde(rename = "files.write")]
    FilesWrite,
    /// Dormant: stored and listed, but no command honours it until a session
    /// read names a workspace the Host can check (see
    /// [`WorkspaceCapability::for_command`]).
    #[serde(rename = "sessions.read")]
    SessionsRead,
}

/// Workspace file reads a `files.read` grant authorizes (see
/// [`WorkspaceCapability::for_command`]).
pub const WORKSPACE_READ_COMMANDS: &[&str] = &[
    "fs_list_workspace_dir",
    "fs_list_workspace_dir_page",
    "fs_read_workspace_file",
    "fs_read_workspace_file_base64",
    "fs_read_workspace_file_chunk",
    "fs_read_workspace_file_versioned",
    "fs_search_content_workspace",
    "fs_search_workspace",
    "fs_stat_workspace_file",
];

/// Workspace file writes a `files.write` grant authorizes (see
/// [`WorkspaceCapability::for_command`]).
pub const WORKSPACE_WRITE_COMMANDS: &[&str] = &[
    "fs_copy_workspace_entry",
    "fs_create_workspace_dir",
    "fs_delete_workspace_entry",
    "fs_rename_workspace_entry",
    "fs_restore_workspace_trash",
    "fs_trash_workspace_entry",
    "fs_write_workspace_file",
];

/// The commands a restricted device runs with no Host capability (ADR-0245):
/// what it needs to start and to find its workspaces, and nothing about the
/// Host it was not granted.
///
/// - `fs_workspace_roots` answers it with its own grants, each workspace named
///   by the id the Host resolves and never by path.
/// - `host_feature_manifest` is how any client learns what a Host offers and
///   what this device holds. The Host injects the caller's grants
///   (`callerDeviceGrants`), which for a restricted device is an empty list, so
///   its client degrades every surface it cannot use instead of waiting on a
///   manifest it was refused (ADR-0253 D05).
///
/// The event stream is not here: it carries the Host's session and state
/// events, and its socket ticket still requires `host.observe`.
pub const RESTRICTED_DEVICE_OPEN_COMMANDS: &[&str] =
    &["fs_workspace_roots", "host_feature_manifest"];

impl WorkspaceCapability {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::FilesRead => "files.read",
            Self::FilesWrite => "files.write",
            Self::SessionsRead => "sessions.read",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "files.read" => Some(Self::FilesRead),
            "files.write" => Some(Self::FilesWrite),
            "sessions.read" => Some(Self::SessionsRead),
            _ => None,
        }
    }

    /// Host-level equivalent checked for unrestricted Owner devices.
    pub fn host_equivalent(self) -> &'static str {
        match self {
            Self::FilesRead => "workspace.read",
            Self::FilesWrite => "workspace.write",
            Self::SessionsRead => "client.read",
        }
    }

    /// The workspace grant a restricted device needs to run `command`
    /// (ADR-0245 §2–§3), or `None` when no workspace grant can authorize it.
    ///
    /// Only the workspace file commands are listed, each because it resolves
    /// its root from the request's `workspaceId` on the Host. A Host
    /// capability is never mapped as a whole: `workspace.write` also guards
    /// agent runs, backups and the automation kill switch, and none of those
    /// is confined to a workspace. The chunked upload commands are left out:
    /// their handles are not bound to the device or workspace that opened
    /// them.
    ///
    /// `sessions.read` is grantable and stored, but no command honours it
    /// yet: a session read names no workspace the Host could check it
    /// against, so every session read from a restricted device is refused.
    pub fn for_command(command: &str) -> Option<Self> {
        if WORKSPACE_READ_COMMANDS.contains(&command) {
            Some(Self::FilesRead)
        } else if WORKSPACE_WRITE_COMMANDS.contains(&command) {
            Some(Self::FilesWrite)
        } else {
            None
        }
    }

    pub fn all() -> [Self; 3] {
        [Self::FilesRead, Self::FilesWrite, Self::SessionsRead]
    }

    /// Stored and listed but authorizing nothing: no command maps to it
    /// ([`WorkspaceCapability::for_command`]), so it is never reported as
    /// access a device holds.
    pub fn is_dormant(self) -> bool {
        matches!(self, Self::SessionsRead)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_grant_maps_onto_capabilities_the_request_path_actually_checks() {
        // Every capability a toggle can write must be one `has_capability` can
        // be asked for — i.e. one the SecurityStore will accept as an
        // assignable device capability. A typo here is exactly the failure
        // this module exists to prevent: a switch that writes a grant no gate
        // will ever match.
        for kind in GrantKind::all() {
            assert!(
                !kind.capabilities().is_empty(),
                "{} grants nothing",
                kind.as_str()
            );
            for capability in kind.capabilities() {
                assert!(
                    super::super::security_store::is_assignable_device_capability(capability),
                    "{capability} is not an assignable device capability"
                );
            }
        }
    }

    #[test]
    fn the_three_grants_do_not_overlap() {
        // Letting a device write files must not silently also let it start
        // processes or open a shell, so no capability may appear under two
        // kinds — revoking one grant would otherwise leave the other's
        // capability behind.
        // Derived from `all()` rather than listed, so a kind added without a
        // line here is still checked against every other one.
        for a in GrantKind::all() {
            for b in GrantKind::all() {
                if a == b {
                    continue;
                }
                for capability in a.capabilities() {
                    assert!(
                        !b.capabilities().contains(capability),
                        "{capability} is in both {} and {}",
                        a.as_str(),
                        b.as_str()
                    );
                }
            }
        }
    }

    #[test]
    fn terminal_access_is_exactly_the_capability_the_terminal_gates_read() {
        // `rpc::ensure_terminal_rpc_authorized` and `ws_terminal` both ask for
        // "terminal.open" and nothing else. If this drifts, the terminal
        // toggle stops controlling terminal access.
        assert_eq!(GrantKind::Terminal.capabilities(), &["terminal.open"]);
    }

    #[test]
    fn file_transfer_is_its_own_grant_and_a_shell_does_not_carry_it() {
        // ADR-0162. Granting Terminal must not also grant `ssh.files`: the
        // console renders two switches, and one that silently moved the other
        // would report a permission the owner did not give. The reverse is
        // equally deliberate, which is what makes "files without a shell" a
        // grant somebody can actually make.
        assert_eq!(GrantKind::SshFiles.capabilities(), &["ssh.files"]);
        assert!(!GrantKind::Terminal.capabilities().contains(&"ssh.files"));
        assert!(!GrantKind::SshFiles
            .capabilities()
            .contains(&"terminal.open"));
    }

    #[test]
    fn a_workspace_grant_authorizes_only_workspace_file_commands() {
        // ADR-0245 §2: a workspace grant used to stand in for whole Host
        // capabilities, so `files.write` on one workspace opened every
        // `workspace.write` command (agent runs, backup import, the
        // automation kill switch) to a request that named that workspace.
        assert_eq!(
            WorkspaceCapability::for_command("fs_read_workspace_file"),
            Some(WorkspaceCapability::FilesRead)
        );
        assert_eq!(
            WorkspaceCapability::for_command("fs_write_workspace_file"),
            Some(WorkspaceCapability::FilesWrite)
        );
        for command in [
            "best_of_n_start",
            "backup_import",
            "automation_kill_switch",
            "browser_get_page",
            "fs_workspace_roots",
            "fs_walk_workspace",
            "fs_workspace_file_upload_open",
            "fs_workspace_file_upload_write_chunk",
            "read_text_file",
            "write_text_file",
        ] {
            assert_eq!(WorkspaceCapability::for_command(command), None, "{command}");
        }
        for command in WORKSPACE_READ_COMMANDS {
            assert!(!WORKSPACE_WRITE_COMMANDS.contains(command), "{command}");
        }
    }

    #[test]
    fn only_sessions_read_is_dormant_and_the_open_commands_need_no_grant() {
        assert_eq!(
            WorkspaceCapability::all()
                .into_iter()
                .filter(|capability| capability.is_dormant())
                .collect::<Vec<_>>(),
            vec![WorkspaceCapability::SessionsRead]
        );
        for command in RESTRICTED_DEVICE_OPEN_COMMANDS {
            assert_eq!(WorkspaceCapability::for_command(command), None, "{command}");
        }
    }

    #[test]
    fn sessions_read_is_stored_but_authorizes_no_command_yet() {
        // Dormant by design until session reads name a workspace the Host can
        // check (ADR-0245 implementation status).
        assert_eq!(
            WorkspaceCapability::parse("sessions.read"),
            Some(WorkspaceCapability::SessionsRead)
        );
        for command in WORKSPACE_READ_COMMANDS
            .iter()
            .chain(WORKSPACE_WRITE_COMMANDS)
        {
            assert_ne!(
                WorkspaceCapability::for_command(command),
                Some(WorkspaceCapability::SessionsRead)
            );
        }
    }

    #[test]
    fn remote_control_can_steer_agent_owned_work_without_granting_process_spawn() {
        // Remote-control commands such as `browser_navigate` and
        // `claude_restore` are classified as `agent.run` in the shared command
        // manifest. The remote-control switch must therefore carry that
        // capability, while process creation remains exclusive to the
        // separately-labelled Agent Control grant.
        assert!(GrantKind::Control.capabilities().contains(&"agent.run"));
        assert!(!GrantKind::Control.capabilities().contains(&"process.spawn"));
        assert_eq!(GrantKind::AgentControl.capabilities(), &["process.spawn"]);
    }
}
