//! Team files (ADR-0262 §2–§3, plan S3): paths with immutable versions that a
//! workspace keeps on the collaboration server.
//!
//! # Paths and folders
//!
//! Only file paths are stored. A folder is the prefix of a live path, so there
//! are no empty folders, and moving a folder rewrites every path under it in
//! one transaction ([`crate::team_files_store::TeamFileStore::move_folder`]).
//!
//! A path is NFC, `/`-separated, with no empty, `.` or `..` segment, no
//! control character and no backslash (which Windows would read as a
//! separator), at most [`MAX_SEGMENT_BYTES`] per segment, [`MAX_PATH_BYTES`]
//! in all and [`MAX_DEPTH`] segments deep. Paths are unique without regard to
//! case, because Windows and macOS fold case: [`TeamPath::key`] is the
//! lowercase form two live entries may not share, and [`TeamPath::path`]
//! keeps the case the uploader gave. A new path under an existing folder
//! takes that folder's case, so a folder never shows two spellings.
//!
//! A file and a folder may not share a path either: `reports` cannot be a
//! file while `reports/q1.pdf` exists.
//!
//! # Versions, preconditions and conflicts
//!
//! Every write states what it was based on ([`Precondition`]): the version it
//! read, that the path must not exist yet, or `force`. Metadata writes (move,
//! trash) name the entry revision they read. A write whose base is stale is a
//! conflict carrying the current entry; nothing is merged or renamed
//! automatically. Restoring onto an occupied path is a conflict naming the
//! occupant; the caller may restore to another path.
//!
//! # Who may do what
//!
//! Viewers read; Members upload, move, trash and restore; Maintainers purge,
//! empty the trash and set quota and retention. An access token
//! ([`TeamFileToken`]) is a principal of its own, bounded by its scope and by
//! its issuer's current role, and never Manage.

use std::collections::{HashMap, HashSet};

use cognia_tenant_auth::{membership::EffectiveWorkspaceAccess, WorkspaceCapability};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use crate::paging;

/// The longest path, in UTF-8 bytes.
pub const MAX_PATH_BYTES: usize = 1024;
/// The longest segment, in UTF-8 bytes (what most file systems allow).
pub const MAX_SEGMENT_BYTES: usize = 255;
/// The most segments one path may have.
pub const MAX_DEPTH: usize = 32;
/// A trashed entry is purged this long after it was trashed (ADR-0262 §2).
pub const TRASH_RETENTION_MS: i64 = 30 * DAY_MS;
/// Versions kept per entry unless the workspace chose otherwise.
pub const DEFAULT_RETENTION_VERSIONS: i64 = 20;
pub const MAX_RETENTION_VERSIONS: i64 = 10_000;
pub const MAX_RETENTION_DAYS: i64 = 36_500;
/// Each workspace's quota unless a Maintainer set one (ADR-0262 §6).
pub const DEFAULT_QUOTA_BYTES: i64 = 50 * GIB;
/// The highest quota a Maintainer may set unless the deployment says otherwise.
pub const DEFAULT_MAX_QUOTA_BYTES: i64 = 1024 * GIB;
/// An access token lives this long unless its issuer asks for less.
pub const DEFAULT_TOKEN_TTL_MS: i64 = 90 * DAY_MS;
/// No access token lives longer than a year.
pub const MAX_TOKEN_TTL_MS: i64 = 365 * DAY_MS;
/// Nor shorter than an hour.
pub const MIN_TOKEN_TTL_MS: i64 = 60 * 60 * 1000;
/// A token's last use is written at most this often.
pub const TOKEN_TOUCH_INTERVAL_MS: i64 = 5 * 60 * 1000;
/// Every access token starts with this, so a bearer is told apart from a grant.
pub const TOKEN_PREFIX: &str = "cgtf_";
pub const MAX_TOKEN_NAME_CHARS: usize = 100;
pub const DEFAULT_LIST_LIMIT: usize = 200;
pub const MAX_LIST_LIMIT: usize = 1000;
/// The longest source id (Host, session, run) an upload may carry.
pub const MAX_SOURCE_ID_CHARS: usize = 200;
/// A pin lasts this long unless its maker asks for another lease. The Host
/// running the run renews it well before then (ADR-0262).
pub const DEFAULT_PIN_TTL_MS: i64 = DAY_MS;
/// No single lease is longer than a week; a longer run renews.
pub const MAX_PIN_TTL_MS: i64 = 7 * DAY_MS;
/// Nor shorter than a minute.
pub const MIN_PIN_TTL_MS: i64 = 60 * 1000;

pub const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const GIB: i64 = 1024 * 1024 * 1024;

// ── Paths ────────────────────────────────────────────────────────────────────

/// A validated path: what is shown, and what uniqueness is decided on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamPath {
    /// NFC, in the case the uploader gave (or its folders' existing case).
    pub path: String,
    /// The lowercase form of [`path`](Self::path).
    pub key: String,
}

impl TeamPath {
    pub fn depth(&self) -> usize {
        self.path.split('/').count()
    }

    /// The last segment.
    pub fn name(&self) -> &str {
        self.path.rsplit('/').next().unwrap_or(&self.path)
    }

    /// Keys of every folder above this path, outermost first.
    pub fn ancestor_keys(&self) -> Vec<String> {
        ancestor_keys(&self.key)
    }

    /// This path with its first `levels` segments spelled as in `existing`,
    /// a path that shares them case-insensitively.
    pub fn with_folder_case(&self, existing: &str, levels: usize) -> TeamPath {
        let mut segments: Vec<&str> = self.path.split('/').collect();
        let spelled: Vec<&str> = existing.split('/').collect();
        for (index, segment) in segments
            .iter_mut()
            .enumerate()
            .take(levels.min(spelled.len()))
        {
            *segment = spelled[index];
        }
        let path = segments.join("/");
        TeamPath {
            key: path_key(&path),
            path,
        }
    }

    /// `prefix`'s descendant `self` moved under `target`.
    pub fn rebased(&self, prefix: &TeamPath, target: &TeamPath) -> Result<TeamPath, PathError> {
        let rest = self
            .path
            .split('/')
            .skip(prefix.depth())
            .collect::<Vec<_>>()
            .join("/");
        normalize_path(&format!("{}/{rest}", target.path))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PathError {
    #[error("the path is empty")]
    Empty,
    #[error("the path has an empty segment")]
    EmptySegment,
    #[error("the path has a `.` or `..` segment")]
    DotSegment,
    #[error("the path has a control character")]
    ControlCharacter,
    #[error("the path has a backslash")]
    Backslash,
    #[error("a segment is longer than {MAX_SEGMENT_BYTES} bytes")]
    SegmentTooLong,
    #[error("the path is longer than {MAX_PATH_BYTES} bytes")]
    TooLong,
    #[error("the path is deeper than {MAX_DEPTH} segments")]
    TooDeep,
}

/// The lowercase form uniqueness is decided on.
pub fn path_key(path: &str) -> String {
    path.chars().flat_map(char::to_lowercase).collect()
}

/// Validate and normalize a file or folder path. Leading and trailing `/` are
/// dropped; anything else wrong is refused rather than repaired.
pub fn normalize_path(raw: &str) -> Result<TeamPath, PathError> {
    let path: String = raw.trim_matches('/').nfc().collect();
    if path.is_empty() {
        return Err(PathError::Empty);
    }
    if path.len() > MAX_PATH_BYTES {
        return Err(PathError::TooLong);
    }
    let mut depth = 0;
    for segment in path.split('/') {
        depth += 1;
        if segment.is_empty() {
            return Err(PathError::EmptySegment);
        }
        if segment == "." || segment == ".." {
            return Err(PathError::DotSegment);
        }
        if segment.len() > MAX_SEGMENT_BYTES {
            return Err(PathError::SegmentTooLong);
        }
        if segment.chars().any(char::is_control) {
            return Err(PathError::ControlCharacter);
        }
        if segment.contains('\\') {
            return Err(PathError::Backslash);
        }
    }
    if depth > MAX_DEPTH {
        return Err(PathError::TooDeep);
    }
    Ok(TeamPath {
        key: path_key(&path),
        path,
    })
}

/// A listing prefix: `None` for the root (empty, or only slashes).
pub fn normalize_prefix(raw: &str) -> Result<Option<TeamPath>, PathError> {
    if raw.trim_matches('/').is_empty() {
        return Ok(None);
    }
    normalize_path(raw).map(Some)
}

/// Keys of every folder above `key`, outermost first.
pub fn ancestor_keys(key: &str) -> Vec<String> {
    let segments: Vec<&str> = key.split('/').collect();
    (1..segments.len())
        .map(|depth| segments[..depth].join("/"))
        .collect()
}

/// Whether `key` lies strictly inside the folder `folder_key`.
pub fn is_inside(key: &str, folder_key: &str) -> bool {
    key.len() > folder_key.len() + 1
        && key.starts_with(folder_key)
        && key.as_bytes()[folder_key.len()] == b'/'
}

/// `prefix` escaped for a `LIKE` pattern (backslash is the escape; paths
/// never contain one).
pub fn like_prefix(folder_key: &str) -> String {
    let mut pattern = String::with_capacity(folder_key.len() + 2);
    for character in folder_key.chars() {
        if matches!(character, '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push_str("/%");
    pattern
}

// ── Records ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UploadMethod {
    Person,
    /// Uploaded by an agent tool (ADR-0262 §8); the *AI generated* view.
    Agent,
    /// Uploaded with an access token.
    Token,
}

impl UploadMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Person => "person",
            Self::Agent => "agent",
            Self::Token => "token",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "person" => Some(Self::Person),
            "agent" => Some(Self::Agent),
            "token" => Some(Self::Token),
            _ => None,
        }
    }
}

/// One immutable version of an entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileVersion {
    pub id: String,
    pub entry_id: String,
    /// The entry revision this version made; newer versions have higher ones.
    pub entry_revision: i64,
    #[serde(skip_serializing)]
    pub org_id: String,
    #[serde(skip_serializing)]
    pub workspace_id: String,
    #[serde(skip_serializing)]
    pub object_id: String,
    pub byte_length: i64,
    pub sha256: String,
    pub media_type: String,
    pub uploaded_by_user_id: Option<String>,
    pub upload_method: UploadMethod,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_host_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub promoted_from_version_id: Option<String>,
    pub created_at: i64,
}

/// One path and its current version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileEntry {
    pub id: String,
    #[serde(skip_serializing)]
    pub org_id: String,
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    pub path: String,
    #[serde(skip_serializing)]
    pub path_key: String,
    pub name: String,
    pub revision: i64,
    pub trashed_at: Option<i64>,
    pub trashed_by_user_id: Option<String>,
    pub created_by_user_id: Option<String>,
    pub updated_by_user_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub current_version: TeamFileVersion,
    /// What the caller may do with it, where the answer is for one caller.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<TeamFileAccessLevel>,
}

/// A persistent folder entity in a workspace (ADR-0262 §2 amendment, F09/F11b).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileFolder {
    pub id: String,
    #[serde(skip_serializing)]
    pub org_id: String,
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_folder_id: Option<String>,
    pub name: String,
    pub path: String,
    #[serde(skip_serializing)]
    pub path_key: String,
    pub revision: i64,
    pub restricted: bool,
    pub trashed_at: Option<i64>,
    pub trashed_by_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trash_batch_id: Option<String>,
    /// Deleted for good. The row is only kept for what was trashed before it
    /// and is still inside, and nobody is shown it.
    #[serde(skip_serializing)]
    pub purged_at: Option<i64>,
    pub created_by_user_id: Option<String>,
    pub updated_by_user_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    /// What the caller may do with it, where the answer is for one caller.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<TeamFileAccessLevel>,
}

impl TeamFileFolder {
    pub(crate) fn place(&self) -> TeamPath {
        TeamPath { path: self.path.clone(), key: self.path_key.clone() }
    }
}

/// A version and the holders keeping it from retention.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileVersionWithPins {
    #[serde(flatten)]
    pub version: TeamFileVersion,
    pub current: bool,
    pub pins: Vec<TeamFilePin>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PinHolderKind {
    /// A run that takes the version as an input (ADR-0262 §9).
    Run,
}

impl PinHolderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Run => "run",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "run" => Some(Self::Run),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFilePin {
    pub version_id: String,
    pub holder_kind: PinHolderKind,
    pub holder_id: String,
    pub created_by_user_id: Option<String>,
    pub created_at: i64,
    /// When the lease lapses unless renewed; the sweeper then removes the pin.
    pub expires_at: i64,
}

/// One line of a listing: a file, or a persistent folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TeamFileListItem {
    File(Box<TeamFileEntry>),
    #[serde(rename_all = "camelCase")]
    Folder {
        name: String,
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        parent_folder_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        revision: Option<i64>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        restricted: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        can_access: Option<bool>,
        /// What the caller may do in it; `can_access` is whether they may read.
        #[serde(skip_serializing_if = "Option::is_none")]
        access: Option<TeamFileAccessLevel>,
    },
}

impl TeamFileListItem {
    /// What a listing is ordered and paged by.
    pub fn sort_key(&self) -> String {
        match self {
            Self::File(entry) => entry.path_key.clone(),
            Self::Folder { path, .. } => path_key(path),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListCursor {
    /// Workspace change sequence when the listing started.
    pub snapshot_seq: i64,
    /// Lowercase normalized `path_key` of the last returned item on the previous page.
    pub key: String,
}

impl ListCursor {
    pub fn encode(&self) -> String {
        format!("v1:{}:{}", self.snapshot_seq, self.key)
    }

    pub fn parse(raw: &str) -> Result<Self, &'static str> {
        let rest = raw
            .strip_prefix("v1:")
            .ok_or("cursor must be a token returned by the server")?;
        let (seq_raw, key_raw) = rest
            .split_once(':')
            .ok_or("cursor must be a token returned by the server")?;
        let snapshot_seq: i64 = seq_raw
            .parse()
            .map_err(|_| "cursor sequence must be a non-negative integer")?;
        if snapshot_seq < 0 {
            return Err("cursor sequence must be a non-negative integer");
        }
        let normalized = normalize_path(key_raw).map_err(|_| "cursor key is invalid")?;
        if normalized.key != key_raw {
            return Err("cursor key must be normalized lowercase");
        }
        Ok(Self {
            snapshot_seq,
            key: normalized.key,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileListPage {
    pub items: Vec<TeamFileListItem>,
    /// Pass back as `cursor` for the next page; absent on the last.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    /// Workspace monotonic change sequence observed for this listing.
    pub snapshot_seq: i64,
    /// What this listing shows and to whom. Handed back as `since`, it asks
    /// whether either is another one by now.
    pub snapshot: String,
    /// Items at or before the previous cursor whose `change_seq > cursor.snapshot_seq`
    /// (e.g. files renamed or created earlier in sort order while paging, A14).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changed_before_cursor: Vec<TeamFileListItem>,
    /// True when `since` still names this snapshot and items were omitted.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unchanged: bool,
    /// What the caller may do in the listed place itself.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<TeamFileAccessLevel>,
    /// The live folder listed, as the caller sees it. Absent for the whole
    /// workspace, for a prefix that is no live folder, and on an `unchanged`
    /// page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<TeamFileFolder>,
}

/// ADR-0223's views inside the team-files location, decided on each entry's
/// current version.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TeamFileView {
    #[default]
    All,
    /// I uploaded it (myself or with my token), not an agent.
    Mine,
    /// Someone else uploaded it, not an agent (*Shared with me*).
    Others,
    /// An agent tool uploaded it (*AI generated*).
    Agent,
}

impl TeamFileView {
    pub fn matches(self, version: &TeamFileVersion, user_id: &str) -> bool {
        let agent = version.upload_method == UploadMethod::Agent;
        let mine = version.uploaded_by_user_id.as_deref() == Some(user_id);
        match self {
            Self::All => true,
            Self::Mine => mine && !agent,
            Self::Others => !mine && !agent,
            Self::Agent => agent,
        }
    }
}

/// What an upload or a promote is based on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Precondition {
    /// The path must not hold a live entry yet.
    MustNotExist,
    /// The live entry's current version must be this one.
    BaseVersion(String),
    /// Whatever is there, write over it (`--force`, *Save as new version*).
    Force,
}

impl Precondition {
    /// From the three request fields; exactly one must be given.
    pub fn from_fields(
        base_version_id: Option<String>,
        must_not_exist: bool,
        force: bool,
    ) -> Result<Self, String> {
        match (base_version_id, must_not_exist, force) {
            (Some(base), false, false) if !base.trim().is_empty() => Ok(Self::BaseVersion(base)),
            (None, true, false) => Ok(Self::MustNotExist),
            (None, false, true) => Ok(Self::Force),
            (None, false, false) => {
                Err("state the base: baseVersionId, mustNotExist or force".into())
            }
            _ => Err("give only one of baseVersionId, mustNotExist and force".into()),
        }
    }
}

/// Why a write conflicted, as the `reason` of a 409.
pub mod conflict {
    /// The entry's current version is not the base the write named.
    pub const VERSION_MISMATCH: &str = "version_mismatch";
    /// The entry's revision is not the one the write read.
    pub const REVISION_MISMATCH: &str = "revision_mismatch";
    /// `mustNotExist`, but the path holds a live entry.
    pub const EXISTS: &str = "exists";
    /// A base version was named, but the path holds no live entry.
    pub const MISSING: &str = "missing";
    /// The target path holds another live entry.
    pub const PATH_OCCUPIED: &str = "path_occupied";
    /// The target is a folder of live files, or lies under a live file.
    pub const FOLDER_CLASH: &str = "folder_clash";
    /// A folder cannot move into itself.
    pub const INTO_ITSELF: &str = "into_itself";
    /// A run input still names a version of it.
    pub const PINNED: &str = "pinned";
    /// The idempotency key already names a different upload.
    pub const UPLOAD_MISMATCH: &str = "upload_mismatch";
    /// Permanent delete targeted an entry that is live (not in the Trash, A04).
    pub const NOT_TRASHED: &str = "not_trashed";
    /// A folder operation's confirmation snapshot was overtaken by a new or modified file.
    pub const FOLDER_CHANGED: &str = "folder_changed";
    /// A token issuance idempotency key already minted a token.
    pub const TOKEN_ALREADY_ISSUED: &str = "token_already_issued";
    /// A pending access request for this resource by the caller already exists.
    pub const ACCESS_REQUEST_EXISTS: &str = "access_request_exists";
    /// Access was asked for something that is in the Trash or gone by now.
    pub const RESOURCE_UNAVAILABLE: &str = "resource_unavailable";
}

// ── Grants, Access Requests, Search & Shared-with-me ─────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TeamFileResourceKind {
    Folder,
    Entry,
}

impl TeamFileResourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Folder => "folder",
            Self::Entry => "entry",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "folder" => Some(Self::Folder),
            "entry" => Some(Self::Entry),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TeamFileGrantPermission {
    Read,
    Write,
}

impl TeamFileGrantPermission {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "read" => Some(Self::Read),
            "write" => Some(Self::Write),
            _ => None,
        }
    }
}

/// An explicit recipient grant on a single file or persistent folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileGrant {
    pub id: String,
    #[serde(skip_serializing)]
    pub org_id: String,
    pub workspace_id: String,
    pub resource_kind: TeamFileResourceKind,
    pub resource_id: String,
    pub grantee_user_id: String,
    pub permission: TeamFileGrantPermission,
    pub granted_by_user_id: Option<String>,
    pub granted_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_by_user_id: Option<String>,
}

impl TeamFileGrant {
    pub fn active_at(&self, now: i64) -> bool {
        self.revoked_at.is_none() && self.expires_at.map_or(true, |exp| exp > now)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccessRequestStatus {
    Pending,
    Approved,
    Denied,
    /// What was asked for was deleted for good before anybody decided.
    Closed,
}

impl AccessRequestStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Denied => "denied",
            Self::Closed => "closed",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(Self::Pending),
            "approved" => Some(Self::Approved),
            "denied" => Some(Self::Denied),
            "closed" => Some(Self::Closed),
            _ => None,
        }
    }
}

/// What the access a request was given is now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileRequestGrant {
    pub permission: TeamFileGrantPermission,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<i64>,
}

/// An organization member's request for access to a restricted folder or resource.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileAccessRequest {
    pub id: String,
    #[serde(skip_serializing)]
    pub org_id: String,
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_name: Option<String>,
    pub resource_kind: TeamFileResourceKind,
    pub resource_id: String,
    /// Absent once it is gone for good.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_path: Option<String>,
    /// It is in the Trash, so nobody can be let into it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub resource_trashed: bool,
    pub requester_user_id: String,
    pub requested_permission: TeamFileGrantPermission,
    pub reason: String,
    pub status: AccessRequestStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewed_by_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_note: Option<String>,
    /// What an approval gave, which may not be what was asked for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub granted_permission: Option<TeamFileGrantPermission>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub granted_expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<String>,
    /// The access itself as it is now: changed, ended or revoked since.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant: Option<TeamFileRequestGrant>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A cross-folder or cross-workspace search hit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileSearchHit {
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_name: Option<String>,
    pub kind: TeamFileResourceKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry: Option<Box<TeamFileEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<TeamFileFolder>,
    pub match_field: &'static str,
}

impl TeamFileSearchHit {
    fn place(&self) -> SearchCursor {
        let entry = self.entry.as_ref().map(|entry| &entry.path_key);
        let path_key = entry.or(self.folder.as_ref().map(|folder| &folder.path_key));
        SearchCursor {
            folder: self.kind == TeamFileResourceKind::Folder,
            workspace_id: self.workspace_id.clone(),
            path_key: path_key.cloned().unwrap_or_default(),
        }
    }
}

/// The last hit a search page shows: its place in the order of the fields
/// below. They are compared one by one, because an id or a path may hold any
/// character that would keep them apart in one text.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(into = "String")]
pub struct SearchCursor {
    /// Files come first.
    pub(crate) folder: bool,
    pub(crate) workspace_id: String,
    pub(crate) path_key: String,
}

impl From<SearchCursor> for String {
    fn from(cursor: SearchCursor) -> Self {
        paging::encode(&(cursor.folder, cursor.workspace_id, cursor.path_key))
    }
}

impl SearchCursor {
    /// The cursor `raw` is, if this server issued it.
    pub fn parse(raw: &str) -> Option<Self> {
        let (folder, workspace_id, path_key) = paging::decode(Some(raw)).ok()??;
        Some(Self { folder, workspace_id, path_key })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileSearchPage {
    pub items: Vec<TeamFileSearchHit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<SearchCursor>,
}

impl TeamFileSearchPage {
    /// The first `limit` of `hits` after the cursor, in its order.
    pub(crate) fn of(mut hits: Vec<TeamFileSearchHit>, after: Option<&SearchCursor>, limit: usize) -> Self {
        hits.retain(|hit| after.is_none_or(|after| hit.place() > *after));
        hits.sort_by_cached_key(TeamFileSearchHit::place);
        let more = hits.len() > limit;
        hits.truncate(limit);
        let next_cursor = if more { hits.last().map(TeamFileSearchHit::place) } else { None };
        Self { items: hits, next_cursor }
    }
}

/// One item in the grant-backed "Shared with me" inbox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileSharedItem {
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_name: Option<String>,
    pub grant: TeamFileGrant,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry: Option<Box<TeamFileEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<TeamFileFolder>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileSharedPage {
    pub items: Vec<TeamFileSharedItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Effective permission level resolved for one actor against one resource.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TeamFileAccessLevel {
    None,
    Read,
    Write,
    Manage,
}

impl TeamFileAccessLevel {
    pub fn can_read(self) -> bool {
        self >= Self::Read
    }

    pub fn can_write(self) -> bool {
        self >= Self::Write
    }

    pub fn can_manage(self) -> bool {
        self >= Self::Manage
    }
}

impl From<TeamFileGrantPermission> for TeamFileAccessLevel {
    fn from(permission: TeamFileGrantPermission) -> Self {
        match permission {
            TeamFileGrantPermission::Read => Self::Read,
            TeamFileGrantPermission::Write => Self::Write,
        }
    }
}

/// Caller identity & workspace standing used by [`resolve_effective_access`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamFileActorContext {
    pub user_id: String,
    pub workspace_capability: Option<WorkspaceCapability>,
    pub token_scope: Option<TokenScope>,
    pub now: i64,
}

/// An actor's level on a resource, what gives it, and the innermost restricted
/// folder the resource is in (or is).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAccess {
    pub level: TeamFileAccessLevel,
    pub restricted: Option<TeamFileFolder>,
    /// What the actor's place in the workspace gives by itself.
    pub workspace: TeamFileAccessLevel,
    /// The grants that reach the resource, strongest first and then nearest.
    pub grants: Vec<ReachingGrant>,
}

/// A grant that reaches a resource, and the folder it is on unless it is on
/// the entry itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReachingGrant {
    pub grant: TeamFileGrant,
    pub folder_path: Option<String>,
}

/// [`resolve_effective_access`], naming what it judged by.
pub fn resolve_access(
    actor: &TeamFileActorContext,
    folder_chain: &[&TeamFileFolder],
    entry_id: Option<&str>,
    grants: &[&TeamFileGrant],
) -> ResolvedAccess {
    let mut reaching: Vec<(Option<usize>, &TeamFileGrant)> =
        reaching_grants(actor, folder_chain, entry_id, grants).collect();
    // The entry itself is nearer than the folder it is in.
    reaching.sort_by_key(|(depth, grant)| std::cmp::Reverse((grant.permission, depth.unwrap_or(usize::MAX))));
    ResolvedAccess {
        level: resolve_effective_access(actor, folder_chain, entry_id, grants),
        restricted: folder_chain.iter().rev().find(|folder| folder.restricted).map(|folder| (*folder).clone()),
        workspace: workspace_level(actor, folder_chain),
        grants: reaching
            .into_iter()
            .map(|(depth, grant)| ReachingGrant {
                grant: grant.clone(),
                folder_path: depth.map(|depth| folder_chain[depth].path.clone()),
            })
            .collect(),
    }
}

/// What the actor's place in the workspace gives: nothing inside a restricted
/// folder, unless they manage the workspace.
fn workspace_level(actor: &TeamFileActorContext, folder_chain: &[&TeamFileFolder]) -> TeamFileAccessLevel {
    let level = match actor.workspace_capability {
        Some(WorkspaceCapability::Manage) => return TeamFileAccessLevel::Manage,
        Some(WorkspaceCapability::Write) => TeamFileAccessLevel::Write,
        Some(WorkspaceCapability::Read) => TeamFileAccessLevel::Read,
        None => TeamFileAccessLevel::None,
    };
    if folder_chain.iter().any(|folder| folder.restricted) {
        TeamFileAccessLevel::None
    } else {
        level
    }
}

/// The actor's current grants that reach the resource: those on the entry, and
/// those on a folder it is in, unless a restricted folder further in cuts them
/// off. Each with its folder's place in the chain, `None` for the entry.
fn reaching_grants<'a>(
    actor: &'a TeamFileActorContext,
    folder_chain: &'a [&'a TeamFileFolder],
    entry_id: Option<&'a str>,
    grants: &'a [&'a TeamFileGrant],
) -> impl Iterator<Item = (Option<usize>, &'a TeamFileGrant)> + 'a {
    let open_from = folder_chain.iter().rposition(|folder| folder.restricted).unwrap_or(0);
    grants
        .iter()
        .copied()
        .filter(|grant| grant.grantee_user_id == actor.user_id && grant.active_at(actor.now))
        .filter_map(move |grant| match grant.resource_kind {
            TeamFileResourceKind::Entry => {
                (entry_id == Some(grant.resource_id.as_str())).then_some((None, grant))
            }
            TeamFileResourceKind::Folder => folder_chain
                .iter()
                .skip(open_from)
                .position(|folder| folder.id == grant.resource_id)
                .map(|found| (Some(open_from + found), grant)),
        })
}

/// One person's grants by what each is on. Judging many resources then reads,
/// for each, the grants that can matter to it and not all of them.
pub(crate) struct GrantsByResource<'a>(HashMap<(&'a str, TeamFileResourceKind, &'a str), Vec<&'a TeamFileGrant>>);

impl<'a> GrantsByResource<'a> {
    pub(crate) fn new(grants: impl IntoIterator<Item = &'a TeamFileGrant>) -> Self {
        let mut by_resource: HashMap<_, Vec<_>> = HashMap::new();
        for grant in grants {
            let on = (grant.workspace_id.as_str(), grant.resource_kind, grant.resource_id.as_str());
            by_resource.entry(on).or_default().push(grant);
        }
        Self(by_resource)
    }

    /// The grants on the entry and on the folders of its chain.
    pub(crate) fn around(
        &self,
        workspace_id: &str,
        folder_chain: &[&TeamFileFolder],
        entry_id: Option<&str>,
    ) -> Vec<&'a TeamFileGrant> {
        let folders = folder_chain.iter().map(|folder| (TeamFileResourceKind::Folder, folder.id.as_str()));
        folders
            .chain(entry_id.map(|id| (TeamFileResourceKind::Entry, id)))
            .filter_map(|(kind, id)| self.0.get(&(workspace_id, kind, id)))
            .flatten()
            .copied()
            .collect()
    }
}

/// Single-source-of-truth authorization check combining workspace roles,
/// restricted folder inheritance breaks, explicit resource grants, and token
/// scope ceilings (ADR-0262 §3 amendment, F11b).
///
/// `folder_chain` MUST be ordered outermost-to-innermost live ancestor folders
/// (for a folder resource, include the folder itself as the last element).
pub fn resolve_effective_access(
    actor: &TeamFileActorContext,
    folder_chain: &[&TeamFileFolder],
    entry_id: Option<&str>,
    grants: &[&TeamFileGrant],
) -> TeamFileAccessLevel {
    let raw_level = reaching_grants(actor, folder_chain, entry_id, grants)
        .map(|(_, grant)| grant.permission.into())
        .fold(workspace_level(actor, folder_chain), TeamFileAccessLevel::max);

    match actor.token_scope {
        Some(TokenScope::Read) => raw_level.min(TeamFileAccessLevel::Read),
        Some(TokenScope::ReadWrite) => raw_level.min(TeamFileAccessLevel::Write),
        None => raw_level,
    }
}

/// The 409 body carried by [`crate::store::StoreError::Conflict`].
pub fn conflict_body(reason: &str, current: Option<&TeamFileEntry>) -> serde_json::Value {
    match current {
        Some(entry) => serde_json::json!({ "reason": reason, "current": entry }),
        None => serde_json::json!({ "reason": reason }),
    }
}

/// Whether a live entry at `existing` blocks writing `incoming`, and why.
/// The same path is the caller's to decide (a new version, or a conflict).
pub fn clash(existing_key: &str, incoming_key: &str) -> Option<&'static str> {
    if is_inside(existing_key, incoming_key) || is_inside(incoming_key, existing_key) {
        Some(conflict::FOLDER_CLASH)
    } else {
        None
    }
}

// ── Retention ────────────────────────────────────────────────────────────────

/// How long a workspace keeps old versions (ADR-0262 §2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Retention {
    /// The newest N versions of each entry.
    Versions(i64),
    /// Versions younger than N days.
    Days(i64),
    All,
}

impl Default for Retention {
    fn default() -> Self {
        Self::Versions(DEFAULT_RETENTION_VERSIONS)
    }
}

impl Retention {
    pub fn mode(self) -> &'static str {
        match self {
            Self::Versions(_) => "versions",
            Self::Days(_) => "days",
            Self::All => "all",
        }
    }

    pub fn value(self) -> Option<i64> {
        match self {
            Self::Versions(value) | Self::Days(value) => Some(value),
            Self::All => None,
        }
    }

    pub fn parse(mode: &str, value: Option<i64>) -> Result<Self, String> {
        match (mode, value) {
            ("versions", Some(value)) if (1..=MAX_RETENTION_VERSIONS).contains(&value) => {
                Ok(Self::Versions(value))
            }
            ("versions", _) => Err(format!(
                "retentionValue must be 1..={MAX_RETENTION_VERSIONS} versions"
            )),
            ("days", Some(value)) if (1..=MAX_RETENTION_DAYS).contains(&value) => {
                Ok(Self::Days(value))
            }
            ("days", _) => Err(format!(
                "retentionValue must be 1..={MAX_RETENTION_DAYS} days"
            )),
            ("all", None) => Ok(Self::All),
            ("all", Some(_)) => Err("retentionMode all takes no retentionValue".into()),
            _ => Err("retentionMode must be versions, days or all".into()),
        }
    }
}

/// The versions of one entry retention may delete. `versions` are newest
/// first. Never the current version, never a pinned one.
pub fn prunable(
    versions: &[(String, i64)],
    current_version_id: &str,
    pinned: &HashSet<String>,
    retention: Retention,
    now: i64,
) -> Vec<String> {
    versions
        .iter()
        .enumerate()
        .filter(|(rank, (id, created_at))| {
            let expired = match retention {
                Retention::Versions(keep) => (*rank as i64) >= keep,
                Retention::Days(days) => *created_at < now - days * DAY_MS,
                Retention::All => false,
            };
            expired && id != current_version_id && !pinned.contains(id)
        })
        .map(|(_, (id, _))| id.clone())
        .collect()
}

/// A workspace's team-file settings as stored. Absent until a Maintainer
/// first saves; then [`TeamFileSettingsRow::unset`] applies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamFileSettingsRow {
    pub quota_bytes: Option<i64>,
    pub retention: Retention,
    pub revision: i64,
    pub updated_by_user_id: Option<String>,
    pub updated_at: Option<i64>,
}

impl TeamFileSettingsRow {
    pub fn unset() -> Self {
        Self {
            quota_bytes: None,
            retention: Retention::default(),
            revision: 0,
            updated_by_user_id: None,
            updated_at: None,
        }
    }
}

// ── Access tokens ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenScope {
    Read,
    ReadWrite,
}

impl TokenScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::ReadWrite => "read_write",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "read" => Some(Self::Read),
            "read_write" => Some(Self::ReadWrite),
            _ => None,
        }
    }

    fn capability(self) -> WorkspaceCapability {
        match self {
            Self::Read => WorkspaceCapability::Read,
            Self::ReadWrite => WorkspaceCapability::Write,
        }
    }

    /// Whether someone with `issuer` access may issue a token of this scope:
    /// never wider than their own role.
    pub fn issuable_by(self, issuer: &EffectiveWorkspaceAccess) -> bool {
        issuer.allows(self.capability())
    }

    /// What a token of this scope may do today, given its issuer's current
    /// access: the narrower of the two, never Manage. `None` when the issuer
    /// no longer reaches the workspace.
    pub fn effective(
        self,
        issuer: Option<&EffectiveWorkspaceAccess>,
    ) -> Option<WorkspaceCapability> {
        let issuer = issuer?;
        let issuer_capability = if issuer.allows(WorkspaceCapability::Write) {
            WorkspaceCapability::Write
        } else if issuer.allows(WorkspaceCapability::Read) {
            WorkspaceCapability::Read
        } else {
            return None;
        };
        Some(match (self.capability(), issuer_capability) {
            (WorkspaceCapability::Write, WorkspaceCapability::Write) => WorkspaceCapability::Write,
            _ => WorkspaceCapability::Read,
        })
    }
}

/// An access token as served. The secret is shown once, at issue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFileToken {
    pub id: String,
    #[serde(skip_serializing)]
    pub org_id: String,
    pub workspace_id: String,
    pub issued_by_user_id: String,
    pub name: String,
    pub scope: TokenScope,
    #[serde(skip_serializing)]
    pub token_hash: String,
    pub expires_at: i64,
    pub revoked_at: Option<i64>,
    pub revoked_by_user_id: Option<String>,
    pub last_used_at: Option<i64>,
    pub created_at: i64,
}

impl TeamFileToken {
    pub fn usable(&self, now: i64) -> bool {
        self.revoked_at.is_none() && self.expires_at > now
    }
}

/// A fresh secret, and the hash that is stored.
pub fn generate_token() -> (String, String) {
    use base64::Engine as _;
    let mut bytes = [0u8; 32];
    rand::fill(&mut bytes);
    let secret = format!(
        "{TOKEN_PREFIX}{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    );
    let hash = token_hash(&secret);
    (secret, hash)
}

pub fn token_hash(secret: &str) -> String {
    hex::encode(Sha256::digest(secret.as_bytes()))
}

pub fn is_token(bearer: &str) -> bool {
    bearer.starts_with(TOKEN_PREFIX)
}

/// The id prefixes of team-file rows.
pub fn new_id(prefix: &str) -> String {
    format!("{prefix}{}", uuid::Uuid::new_v4().simple())
}

#[cfg(test)]
mod tests {
    use super::*;
    use cognia_tenant_auth::{membership::resolve_workspace_access, OrgRole, WorkspaceRole};

    #[test]
    fn paths_are_trimmed_nfc_and_keyed_by_lowercase() {
        let path = normalize_path("/Reports/Q1/Summary.PDF/").unwrap();
        assert_eq!(path.path, "Reports/Q1/Summary.PDF");
        assert_eq!(path.key, "reports/q1/summary.pdf");
        assert_eq!(path.depth(), 3);
        assert_eq!(path.name(), "Summary.PDF");
        // "é" as e + combining acute and as one code point name one file.
        let decomposed = normalize_path("cafe\u{301}.txt").unwrap();
        let composed = normalize_path("caf\u{e9}.txt").unwrap();
        assert_eq!(decomposed, composed);
        assert_eq!(decomposed.path, "caf\u{e9}.txt");
        assert_eq!(normalize_path("ÄRGER.md").unwrap().key, "ärger.md");
    }

    #[test]
    fn unsafe_paths_are_refused_not_repaired() {
        assert_eq!(normalize_path(""), Err(PathError::Empty));
        assert_eq!(normalize_path("///"), Err(PathError::Empty));
        assert_eq!(normalize_path("a//b"), Err(PathError::EmptySegment));
        assert_eq!(normalize_path("a/../b"), Err(PathError::DotSegment));
        assert_eq!(normalize_path("./a"), Err(PathError::DotSegment));
        assert_eq!(normalize_path("a/\u{0}b"), Err(PathError::ControlCharacter));
        assert_eq!(normalize_path("a\u{7f}"), Err(PathError::ControlCharacter));
        assert_eq!(normalize_path("a\u{85}"), Err(PathError::ControlCharacter));
        assert_eq!(normalize_path("a\nb"), Err(PathError::ControlCharacter));
        assert_eq!(normalize_path("a\\b"), Err(PathError::Backslash));
        assert_eq!(
            normalize_path(&"x".repeat(256)),
            Err(PathError::SegmentTooLong)
        );
        assert!(normalize_path(&"x".repeat(255)).is_ok());
        let long = vec!["x".repeat(200); 6].join("/");
        assert_eq!(normalize_path(&long), Err(PathError::TooLong));
        let deep = vec!["d"; 33].join("/");
        assert_eq!(normalize_path(&deep), Err(PathError::TooDeep));
        assert!(normalize_path(&vec!["d"; 32].join("/")).is_ok());
        // Dots inside a name are fine.
        assert!(normalize_path("a/..b/c.").is_ok());
    }

    #[test]
    fn prefixes_folders_and_clashes() {
        assert_eq!(normalize_prefix("").unwrap(), None);
        assert_eq!(normalize_prefix("/").unwrap(), None);
        assert_eq!(normalize_prefix("Docs/").unwrap().unwrap().key, "docs");
        assert_eq!(
            ancestor_keys("a/b/c.txt"),
            vec!["a".to_owned(), "a/b".to_owned()]
        );
        assert!(ancestor_keys("c.txt").is_empty());
        assert!(is_inside("a/b", "a"));
        assert!(!is_inside("ab/c", "a"));
        assert!(!is_inside("a", "a"));
        assert_eq!(
            clash("reports", "reports/q1.pdf"),
            Some(conflict::FOLDER_CLASH)
        );
        assert_eq!(
            clash("reports/q1.pdf", "reports"),
            Some(conflict::FOLDER_CLASH)
        );
        assert_eq!(clash("reports.pdf", "reports/q1.pdf"), None);
        assert_eq!(clash("a/b", "a/b"), None);
        assert_eq!(like_prefix("50%_off"), "50\\%\\_off/%");
    }

    #[test]
    fn folder_case_and_rebasing() {
        let incoming = normalize_path("docs/Specs/a.md").unwrap();
        let spelled = incoming.with_folder_case("Docs/specs/b.md", 2);
        assert_eq!(spelled.path, "Docs/specs/a.md");
        assert_eq!(spelled.key, incoming.key);
        let shallow = incoming.with_folder_case("Docs/x.md", 1);
        assert_eq!(shallow.path, "Docs/Specs/a.md");
        let from = normalize_path("Docs").unwrap();
        let to = normalize_path("Archive/2026").unwrap();
        let moved = normalize_path("Docs/Specs/a.md")
            .unwrap()
            .rebased(&from, &to)
            .unwrap();
        assert_eq!(moved.path, "Archive/2026/Specs/a.md");
        let too_deep = normalize_path(&vec!["d"; 31].join("/")).unwrap();
        let file = normalize_path(&format!("{}/f", too_deep.path)).unwrap();
        assert_eq!(
            file.rebased(
                &too_deep,
                &normalize_path(&vec!["e"; 32].join("/")).unwrap()
            ),
            Err(PathError::TooDeep)
        );
    }

    fn version(method: UploadMethod, user: &str) -> TeamFileVersion {
        TeamFileVersion {
            id: "v".into(),
            entry_id: "e".into(),
            entry_revision: 1,
            org_id: "o".into(),
            workspace_id: "w".into(),
            object_id: "obj".into(),
            byte_length: 1,
            sha256: "0".repeat(64),
            media_type: "text/plain".into(),
            uploaded_by_user_id: Some(user.into()),
            upload_method: method,
            token_id: None,
            source_host_id: None,
            source_session_id: None,
            source_run_id: None,
            promoted_from_version_id: None,
            created_at: 1,
        }
    }

    #[test]
    fn views_split_mine_others_and_agent() {
        let mine = version(UploadMethod::Person, "me");
        let token = version(UploadMethod::Token, "me");
        let theirs = version(UploadMethod::Person, "them");
        let agent = version(UploadMethod::Agent, "me");
        for (view, expected) in [
            (TeamFileView::All, [true, true, true, true]),
            (TeamFileView::Mine, [true, true, false, false]),
            (TeamFileView::Others, [false, false, true, false]),
            (TeamFileView::Agent, [false, false, false, true]),
        ] {
            let got = [&mine, &token, &theirs, &agent].map(|v| view.matches(v, "me"));
            assert_eq!(got, expected, "{view:?}");
        }
    }

    #[test]
    fn preconditions_take_exactly_one_base() {
        assert_eq!(
            Precondition::from_fields(Some("v1".into()), false, false),
            Ok(Precondition::BaseVersion("v1".into()))
        );
        assert_eq!(
            Precondition::from_fields(None, true, false),
            Ok(Precondition::MustNotExist)
        );
        assert_eq!(
            Precondition::from_fields(None, false, true),
            Ok(Precondition::Force)
        );
        assert!(Precondition::from_fields(None, false, false).is_err());
        assert!(Precondition::from_fields(Some("v1".into()), true, false).is_err());
        assert!(Precondition::from_fields(Some(" ".into()), false, false).is_err());
        assert!(Precondition::from_fields(None, true, true).is_err());
    }

    #[test]
    fn retention_never_takes_the_current_or_a_pinned_version() {
        let versions: Vec<(String, i64)> = (0..5)
            .rev()
            .map(|i| (format!("v{i}"), i * DAY_MS))
            .collect();
        // Newest first: v4 … v0.
        let none = HashSet::new();
        assert_eq!(
            prunable(&versions, "v4", &none, Retention::Versions(2), 10 * DAY_MS),
            vec!["v2", "v1", "v0"]
        );
        let pinned: HashSet<String> = ["v1".to_owned()].into();
        assert_eq!(
            prunable(
                &versions,
                "v4",
                &pinned,
                Retention::Versions(2),
                10 * DAY_MS
            ),
            vec!["v2", "v0"]
        );
        // A promoted old version is current: it stays even past the count.
        assert_eq!(
            prunable(&versions, "v0", &none, Retention::Versions(1), 10 * DAY_MS),
            vec!["v3", "v2", "v1"]
        );
        assert_eq!(
            prunable(&versions, "v4", &none, Retention::Days(2), 4 * DAY_MS),
            vec!["v1", "v0"]
        );
        assert!(prunable(&versions, "v4", &none, Retention::All, i64::MAX).is_empty());
        assert_eq!(
            Retention::parse("versions", Some(20)),
            Ok(Retention::Versions(20))
        );
        assert!(Retention::parse("versions", None).is_err());
        assert!(Retention::parse("days", Some(0)).is_err());
        assert_eq!(Retention::parse("all", None), Ok(Retention::All));
        assert!(Retention::parse("all", Some(1)).is_err());
        assert!(Retention::parse("forever", None).is_err());
    }

    #[test]
    fn tokens_are_capped_by_scope_and_by_the_issuers_current_role() {
        let viewer = resolve_workspace_access(None, Some(WorkspaceRole::Viewer)).unwrap();
        let member = resolve_workspace_access(None, Some(WorkspaceRole::Member)).unwrap();
        let admin = resolve_workspace_access(Some(OrgRole::Admin), None).unwrap();
        assert!(TokenScope::Read.issuable_by(&viewer));
        assert!(!TokenScope::ReadWrite.issuable_by(&viewer));
        assert!(TokenScope::ReadWrite.issuable_by(&member));
        assert_eq!(
            TokenScope::ReadWrite.effective(Some(&admin)),
            Some(WorkspaceCapability::Write)
        );
        assert_eq!(
            TokenScope::ReadWrite.effective(Some(&member)),
            Some(WorkspaceCapability::Write)
        );
        // Demoted to Viewer: the read-write token now only reads.
        assert_eq!(
            TokenScope::ReadWrite.effective(Some(&viewer)),
            Some(WorkspaceCapability::Read)
        );
        assert_eq!(
            TokenScope::Read.effective(Some(&admin)),
            Some(WorkspaceCapability::Read)
        );
        // Gone from the workspace: the token is dead.
        assert_eq!(TokenScope::Read.effective(None), None);
        let (secret, hash) = generate_token();
        assert!(is_token(&secret));
        assert_eq!(secret.len(), TOKEN_PREFIX.len() + 43);
        assert_eq!(token_hash(&secret), hash);
        assert_ne!(generate_token().0, secret);
    }

    fn mk_folder(id: &str, path: &str, restricted: bool) -> TeamFileFolder {
        TeamFileFolder {
            id: id.into(),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            parent_folder_id: None,
            name: path.rsplit('/').next().unwrap_or(path).into(),
            path: path.into(),
            path_key: path_key(path),
            revision: 1,
            restricted,
            trashed_at: None,
            trashed_by_user_id: None,
            trash_batch_id: None,
            purged_at: None,
            created_by_user_id: None,
            updated_by_user_id: None,
            created_at: 1,
            updated_at: 1,
            access: None,
        }
    }

    fn mk_grant(
        kind: TeamFileResourceKind,
        rid: &str,
        user: &str,
        perm: TeamFileGrantPermission,
        expires_at: Option<i64>,
    ) -> TeamFileGrant {
        TeamFileGrant {
            id: format!("g_{rid}_{user}"),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            resource_kind: kind,
            resource_id: rid.into(),
            grantee_user_id: user.into(),
            permission: perm,
            granted_by_user_id: Some("admin".into()),
            granted_at: 1,
            expires_at,
            revoked_at: None,
            revoked_by_user_id: None,
        }
    }

    #[test]
    fn effective_access_enforces_restricted_folders_grants_and_token_caps() {
        let root_open = mk_folder("f_open", "Docs", false);
        let secret = mk_folder("f_sec", "Docs/Secret", true);
        let deeper_secret = mk_folder("f_deep", "Docs/Secret/TopSecret", true);

        let member = TeamFileActorContext {
            user_id: "u_member".into(),
            workspace_capability: Some(WorkspaceCapability::Write),
            token_scope: None,
            now: 100,
        };
        let outsider = TeamFileActorContext {
            user_id: "u_out".into(),
            workspace_capability: None,
            token_scope: None,
            now: 100,
        };
        let maintainer = TeamFileActorContext {
            user_id: "u_maint".into(),
            workspace_capability: Some(WorkspaceCapability::Manage),
            token_scope: None,
            now: 100,
        };

        // Unrestricted folder inherits workspace role; restricted breaks it.
        assert_eq!(
            resolve_effective_access(&member, &[&root_open], Some("e1"), &[]),
            TeamFileAccessLevel::Write
        );
        assert_eq!(
            resolve_effective_access(&member, &[&root_open, &secret], Some("e1"), &[]),
            TeamFileAccessLevel::None
        );
        assert_eq!(
            resolve_effective_access(&maintainer, &[&root_open, &secret], Some("e1"), &[]),
            TeamFileAccessLevel::Manage
        );

        // Grant on parent above restricted folder must NOT pierce restricted folder.
        let grant_above = mk_grant(
            TeamFileResourceKind::Folder,
            "f_open",
            "u_member",
            TeamFileGrantPermission::Write,
            None,
        );
        assert_eq!(
            resolve_effective_access(&member, &[&root_open, &secret], Some("e1"), &[&grant_above]),
            TeamFileAccessLevel::None
        );

        // Grant on restricted folder grants access inside it, but NOT a deeper restricted subfolder.
        let grant_sec = mk_grant(
            TeamFileResourceKind::Folder,
            "f_sec",
            "u_member",
            TeamFileGrantPermission::Read,
            Some(200),
        );
        assert_eq!(
            resolve_effective_access(&member, &[&root_open, &secret], Some("e1"), &[&grant_sec]),
            TeamFileAccessLevel::Read
        );
        assert_eq!(
            resolve_effective_access(
                &member,
                &[&root_open, &secret, &deeper_secret],
                Some("e1"),
                &[&grant_sec]
            ),
            TeamFileAccessLevel::None
        );

        // Expired grant gives no access.
        let expired = mk_grant(
            TeamFileResourceKind::Entry,
            "e1",
            "u_out",
            TeamFileGrantPermission::Read,
            Some(50),
        );
        assert_eq!(
            resolve_effective_access(&outsider, &[&root_open], Some("e1"), &[&expired]),
            TeamFileAccessLevel::None
        );

        // Direct entry grant unlocks exact file for org outsider without unlocking sibling.
        let direct = mk_grant(
            TeamFileResourceKind::Entry,
            "e1",
            "u_out",
            TeamFileGrantPermission::Write,
            None,
        );
        assert_eq!(
            resolve_effective_access(&outsider, &[&root_open], Some("e1"), &[&direct]),
            TeamFileAccessLevel::Write
        );
        assert_eq!(
            resolve_effective_access(&outsider, &[&root_open], Some("e2"), &[&direct]),
            TeamFileAccessLevel::None
        );

        // Scoped token caps Maintainer / Write grants cleanly.
        let read_token = TeamFileActorContext {
            token_scope: Some(TokenScope::Read),
            ..maintainer.clone()
        };
        assert_eq!(
            resolve_effective_access(&read_token, &[&root_open, &secret], Some("e1"), &[]),
            TeamFileAccessLevel::Read
        );
    }

    #[test]
    fn resolved_access_names_what_gives_it_strongest_and_nearest_first() {
        use TeamFileGrantPermission::{Read, Write};
        let (docs, vault, inner) = (
            mk_folder("f_docs", "Docs", false),
            mk_folder("f_vault", "Docs/Vault", true),
            mk_folder("f_inner", "Docs/Vault/Inner", false),
        );
        let chain = [&docs, &vault, &inner];
        let mut revoked = mk_grant(TeamFileResourceKind::Folder, "f_inner", "u", Write, None);
        revoked.revoked_at = Some(50);
        let grants = [
            mk_grant(TeamFileResourceKind::Folder, "f_docs", "u", Write, None),
            mk_grant(TeamFileResourceKind::Folder, "f_vault", "u", Read, None),
            mk_grant(TeamFileResourceKind::Entry, "e1", "u", Read, Some(200)),
            mk_grant(TeamFileResourceKind::Folder, "f_inner", "u", Write, None),
            mk_grant(TeamFileResourceKind::Folder, "f_inner", "somebody", Write, None),
            mk_grant(TeamFileResourceKind::Entry, "e2", "u", Write, None),
            mk_grant(TeamFileResourceKind::Folder, "f_inner", "u", Write, Some(100)),
            revoked,
        ];
        let all: Vec<&TeamFileGrant> = grants.iter().collect();
        let mut actor = TeamFileActorContext {
            user_id: "u".into(),
            workspace_capability: Some(WorkspaceCapability::Write),
            token_scope: None,
            now: 100,
        };
        let named = |access: &ResolvedAccess| -> Vec<(String, Option<String>)> {
            access.grants.iter().map(|reaching| (reaching.grant.id.clone(), reaching.folder_path.clone())).collect()
        };
        let access = resolve_access(&actor, &chain, Some("e1"), &all);
        assert_eq!((access.level, access.workspace), (TeamFileAccessLevel::Write, TeamFileAccessLevel::None));
        assert_eq!(named(&access), [
            ("g_f_inner_u".to_owned(), Some("Docs/Vault/Inner".to_owned())),
            ("g_e1_u".to_owned(), None),
            ("g_f_vault_u".to_owned(), Some("Docs/Vault".to_owned())),
        ]);
        // Out of the restricted folder both the seat and the outer grant count.
        let access = resolve_access(&actor, &chain[..1], None, &all);
        assert_eq!((access.level, access.workspace), (TeamFileAccessLevel::Write, TeamFileAccessLevel::Write));
        assert_eq!(named(&access), [("g_f_docs_u".to_owned(), Some("Docs".to_owned()))]);
        // Who manages the workspace is not kept out by a restriction.
        actor.workspace_capability = Some(WorkspaceCapability::Manage);
        let access = resolve_access(&actor, &chain, Some("e1"), &[]);
        assert_eq!((access.level, access.workspace), (TeamFileAccessLevel::Manage, TeamFileAccessLevel::Manage));
    }

    /// However many grants a person holds, one resource is judged by those on
    /// it and on its folders, and the same way as by all of them.
    #[test]
    fn grants_by_resource_judge_as_all_of_them_do_and_read_only_the_near_ones() {
        let mut grants = Vec::new();
        for n in 0..400 {
            let permission = if n % 3 == 0 { TeamFileGrantPermission::Write } else { TeamFileGrantPermission::Read };
            let expires_at = (n % 7 == 0).then_some(50);
            grants.push(mk_grant(TeamFileResourceKind::Entry, &format!("e{n}"), "u", permission, expires_at));
            grants.push(mk_grant(TeamFileResourceKind::Folder, &format!("f{n}"), "u", permission, expires_at));
            // The same resource ids in another workspace say nothing here.
            let mut elsewhere =
                mk_grant(TeamFileResourceKind::Entry, &format!("e{}", n + 400), "u", TeamFileGrantPermission::Write, None);
            elsewhere.workspace_id = "ws_2".into();
            grants.push(elsewhere);
        }
        let here: Vec<&TeamFileGrant> = grants.iter().filter(|grant| grant.workspace_id == "ws_1").collect();
        let by_resource = GrantsByResource::new(&grants);
        let actor = TeamFileActorContext {
            user_id: "u".into(),
            workspace_capability: None,
            token_scope: None,
            now: 100,
        };
        let mut readable = 0;
        for n in 0..420 {
            let folders: Vec<TeamFileFolder> = (n..n + 3)
                .map(|id| mk_folder(&format!("f{id}"), &format!("F{id}"), id % 5 == 0))
                .collect();
            let chain: Vec<&TeamFileFolder> = folders.iter().collect();
            let entry = format!("e{n}");
            for entry_id in [None, Some(entry.as_str())] {
                let near = by_resource.around("ws_1", &chain, entry_id);
                assert!(near.len() <= chain.len() + 1, "{} grants read for one resource", near.len());
                let access = resolve_effective_access(&actor, &chain, entry_id, &near);
                assert_eq!(access, resolve_effective_access(&actor, &chain, entry_id, &here), "{n}");
                readable += usize::from(access.can_read());
            }
        }
        assert!((1..840).contains(&readable), "{readable}");
    }
}
