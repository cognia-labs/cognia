//! Team-file rules both stores keep (ADR-0262). The library runs these against
//! the in-memory store as unit tests, and `postgres_rls.rs` runs the same
//! functions against PostgreSQL, so the two cannot drift apart.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use cognia_collab_server::object_layer::{ObjectLayer, ObjectPurpose, Reservation};
use cognia_collab_server::store::{AuthorizationContext, Store, StoreError, WorkspaceChange, WorkspaceState, RETIRE_GRACE_MS};
use cognia_collab_server::team_files::{
    normalize_path, ListCursor, PinHolderKind, Precondition, Retention, TeamFileAccessLevel, TeamFileActorContext, TeamFileEntry,
    TeamFileGrantPermission, TeamFileListItem, TeamFileListPage, TeamFilePin, TeamFileResourceKind, TeamFileView, TeamPath, TokenScope,
    UploadMethod, TRASH_RETENTION_MS,
};
use cognia_collab_server::team_files_acl::{
    CreateAccessRequest, CreateFolder, PurgeFolder, RestoreFolder, ReviewAccessRequest, TrashFolderById, UpdateFolder,
    UpsertGrant,
};
use cognia_collab_server::team_files_store::{
    CommitUpload, FolderMoved, FolderTrashed, ListQuery, MoveEntry, MoveFolder, NewPin, NewToken, PromoteVersion,
    PutSettings, RestoreEntry, TeamFileStore, UploadIntent, UploadSource,
};
use cognia_tenant_auth::WorkspaceCapability;
use sha2::{Digest, Sha256};

/// A store under test, with one workspace to work in.
pub struct Site {
    pub files: Arc<dyn TeamFileStore>,
    pub store: Arc<dyn Store>,
    pub objects: Arc<ObjectLayer>,
    pub org: String,
    pub ws: String,
    /// Owns the organization, so may archive and retire the workspace.
    pub owner: String,
    clock: AtomicI64,
}

pub fn at(path: &str) -> TeamPath {
    normalize_path(path).unwrap()
}

/// Why a write was refused: a conflict's reason or a refusal's.
pub fn refusal<T: std::fmt::Debug>(result: Result<T, StoreError>) -> String {
    match result.expect_err("must be refused") {
        StoreError::Conflict(body) => body["reason"].as_str().unwrap_or_default().to_owned(),
        StoreError::Refused(reason) => reason.to_owned(),
        StoreError::Policy(reason) => reason,
        StoreError::NotFound => "not_found".into(),
        other => panic!("{other:?}"),
    }
}

impl Site {
    pub fn new(
        files: Arc<dyn TeamFileStore>,
        store: Arc<dyn Store>,
        objects: Arc<ObjectLayer>,
        (org, ws, owner): (&str, &str, &str),
    ) -> Self {
        Self {
            files,
            store,
            objects,
            org: org.into(),
            ws: ws.into(),
            owner: owner.into(),
            clock: AtomicI64::new(1_000_000),
        }
    }

    /// Later than every time handed out before.
    pub fn now(&self) -> i64 {
        self.clock.fetch_add(1, Ordering::SeqCst)
    }

    pub fn actor(&self, capability: WorkspaceCapability) -> TeamFileActorContext {
        TeamFileActorContext {
            user_id: "usr_somebody".into(),
            workspace_capability: Some(capability),
            token_scope: None,
            now: self.now(),
        }
    }

    /// Upload `body` to `path`: a new file, or its next version.
    pub async fn put(&self, path: &str, body: &str) -> TeamFileEntry {
        self.files.commit_upload(self.uploaded(path, body).await).await.unwrap().entry
    }

    /// An upload to `path` with every byte sent, ready to commit.
    async fn uploaded(&self, path: &str, body: &str) -> CommitUpload {
        let now = self.now();
        let sha = hex::encode(Sha256::digest(body.as_bytes()));
        let upload = self
            .objects
            .reserve(
                Reservation {
                    org_id: self.org.clone(),
                    workspace_id: self.ws.clone(),
                    purpose: ObjectPurpose::TeamFile,
                    created_by_user_id: self.owner.clone(),
                    idempotency_key: format!("key-{now}"),
                    byte_length: body.len() as i64,
                    sha256: sha.clone(),
                    media_type: "text/plain".into(),
                    quota_bytes: None,
                },
                now,
            )
            .await
            .unwrap();
        self.objects
            .put_part(&self.org, &upload.id, 1, &sha, bytes::Bytes::copy_from_slice(body.as_bytes()), now)
            .await
            .unwrap();
        let object = self.objects.complete(&self.org, &upload.id, now).await.unwrap();
        self.files
            .record_upload(UploadIntent {
                upload_id: upload.id.clone(),
                org_id: self.org.clone(),
                workspace_id: self.ws.clone(),
                path: at(path),
                precondition: Precondition::Force,
                method: UploadMethod::Person,
                token_id: None,
                source: UploadSource::default(),
                created_by_user_id: self.owner.clone(),
                committed_version_id: None,
                committed_path: None,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        CommitUpload {
            org_id: self.org.clone(),
            workspace_id: self.ws.clone(),
            upload_id: upload.id,
            object,
            path: None,
            precondition: None,
            quota_bytes: i64::MAX,
            now,
            auth: None,
        }
    }

    async fn create_folder(&self, path: &str, restricted: bool) -> Result<String, StoreError> {
        self.files
            .create_folder(CreateFolder {
                org_id: self.org.clone(),
                workspace_id: self.ws.clone(),
                path: at(path),
                restricted,
                actor_user_id: self.owner.clone(),
                now: self.now(),
                audit: None,
            })
            .await
            .map(|folder| folder.id)
    }

    pub async fn folder(&self, path: &str, restricted: bool) -> String {
        self.create_folder(path, restricted).await.unwrap()
    }

    /// The live folder at `path`.
    pub async fn folder_id(&self, path: &str) -> String {
        let key = at(path);
        let parent = key.ancestor_keys().last().map(|parent| at(parent));
        let found = self.list(parent, false).await.into_iter().find_map(|item| match item {
            TeamFileListItem::Folder { path: listed, id, .. } if at(&listed).key == key.key => id,
            _ => None,
        });
        found.unwrap_or_else(|| panic!("no live folder at {path}"))
    }

    pub async fn trash_folder(&self, folder_id: &str) -> Result<FolderTrashed, StoreError> {
        self.files
            .trash_folder_by_id(TrashFolderById {
                org_id: self.org.clone(),
                workspace_id: self.ws.clone(),
                folder_id: folder_id.into(),
                base_revision: None,
                base_seq: None,
                actor_user_id: self.owner.clone(),
                now: self.now(),
            })
            .await
    }

    /// Move the live folder at `path` to the Trash and answer its id.
    pub async fn trash_at(&self, path: &str) -> String {
        let id = self.folder_id(path).await;
        self.trash_folder(&id).await.unwrap();
        id
    }

    pub async fn trash_entry(&self, entry_id: &str) -> Result<TeamFileEntry, StoreError> {
        self.files.trash_entry(&self.org, &self.ws, entry_id, None, &self.owner, self.now()).await
    }

    pub async fn rename_folder(&self, folder_id: &str, to: &str) -> Result<String, StoreError> {
        self.files
            .update_folder(UpdateFolder {
                org_id: self.org.clone(),
                workspace_id: self.ws.clone(),
                folder_id: folder_id.into(),
                target_path: Some(at(to)),
                restricted: None,
                base_revision: None,
                actor_user_id: self.owner.clone(),
                now: self.now(),
                audit: None,
            })
            .await
            .map(|folder| folder.path)
    }

    pub async fn move_folder(&self, from: &str, to: &str) -> Result<FolderMoved, StoreError> {
        self.files
            .move_folder(MoveFolder {
                org_id: self.org.clone(),
                workspace_id: self.ws.clone(),
                from: at(from),
                to: at(to),
                base_seq: None,
                actor_user_id: self.owner.clone(),
                now: self.now(),
            })
            .await
    }

    pub async fn restore_folder(&self, folder_id: &str) -> Result<u64, StoreError> {
        self.restore_folder_to(folder_id, None).await
    }

    pub async fn restore_folder_to(&self, folder_id: &str, to: Option<&str>) -> Result<u64, StoreError> {
        self.files
            .restore_folder(RestoreFolder {
                org_id: self.org.clone(),
                workspace_id: self.ws.clone(),
                folder_id: folder_id.into(),
                target_path: to.map(at),
                base_revision: None,
                actor_user_id: self.owner.clone(),
                now: self.now(),
            })
            .await
            .map(|restored| restored.restored_entries)
    }

    pub async fn restore_entry(&self, entry_id: &str) -> Result<TeamFileEntry, StoreError> {
        self.restore_entry_seen_at(entry_id, None).await
    }

    async fn restore_entry_seen_at(&self, entry_id: &str, revision: Option<i64>) -> Result<TeamFileEntry, StoreError> {
        self.files
            .restore(RestoreEntry {
                org_id: self.org.clone(),
                workspace_id: self.ws.clone(),
                entry_id: entry_id.into(),
                to: None,
                base_revision: revision,
                actor_user_id: self.owner.clone(),
                now: self.now(),
            })
            .await
    }

    pub async fn purge_folder(&self, folder_id: &str) -> Result<u64, StoreError> {
        self.files
            .purge_folder(PurgeFolder {
                org_id: self.org.clone(),
                workspace_id: self.ws.clone(),
                folder_id: folder_id.into(),
                base_revision: None,
                now: self.now(),
                audit: None,
            })
            .await
            .map(|purged| purged.purged_entries)
    }

    fn everything(&self, prefix: Option<TeamPath>, recursive: bool) -> ListQuery {
        ListQuery {
            org_id: self.org.clone(),
            workspace_id: self.ws.clone(),
            prefix,
            recursive,
            folders_only: false,
            view: TeamFileView::All,
            user_id: self.owner.clone(),
            actor: None,
            cursor: None,
            since: None,
            limit: 1_000,
        }
    }

    pub async fn list(&self, prefix: Option<TeamPath>, recursive: bool) -> Vec<TeamFileListItem> {
        self.files.list(self.everything(prefix, recursive)).await.unwrap().items
    }

    /// Everything live: each folder's id, and each file's id and folder with
    /// its versions by id and content, newest first.
    pub async fn tree(&self) -> BTreeMap<String, String> {
        let mut tree = BTreeMap::new();
        let mut open = vec![None];
        while let Some(prefix) = open.pop() {
            for item in self.list(prefix, false).await {
                match item {
                    TeamFileListItem::Folder { path, id, .. } => {
                        open.push(Some(at(&path)));
                        tree.insert(format!("{path}/"), id.expect("every live folder has a row"));
                    }
                    TeamFileListItem::File(entry) => {
                        let page = self.files.versions(&self.org, &self.ws, &entry.id, None, None).await.unwrap();
                        let versions: Vec<String> =
                            page.versions.iter().map(|v| format!("{}={}", v.version.id, v.version.sha256)).collect();
                        let folder = entry.folder_id.as_deref().unwrap_or("-");
                        tree.insert(entry.path.clone(), format!("{} in {folder}: {}", entry.id, versions.join(" ")));
                    }
                }
            }
        }
        tree
    }

    /// Paths in the Trash as somebody with `capability` sees them, folders
    /// with a slash.
    pub async fn trashed(&self, capability: WorkspaceCapability) -> Vec<String> {
        let page = self.files.trash(&self.org, &self.ws, &self.actor(capability), None, 1_000).await.unwrap();
        let mut paths: Vec<String> = page.items.iter().map(|entry| entry.path.clone()).collect();
        paths.extend(page.folders.iter().map(|trashed| format!("{}/", trashed.folder.path)));
        paths.sort();
        paths
    }

    /// The Trash's totals and up to when they count: files, folders, pinned.
    async fn trash_totals(&self) -> ((i64, i64, i64), i64) {
        let trash = self.files.trash_summary(&self.org, &self.ws, self.now()).await.unwrap();
        ((trash.files, trash.folders, trash.pinned), trash.as_of)
    }

    /// Empty the Trash up to `trashed_before`: files and folders deleted, and
    /// files kept for a pin.
    async fn empty_trash(&self, trashed_before: i64) -> Result<(u64, u64, u64), StoreError> {
        let emptied = self.files.empty_trash(&self.org, &self.ws, trashed_before, None).await?;
        Ok((emptied.purged, emptied.purged_folders, emptied.skipped_pinned))
    }

    async fn pin(&self, version_id: &str) -> Result<TeamFilePin, StoreError> {
        let now = self.now();
        let pin = NewPin {
            org_id: self.org.clone(),
            workspace_id: self.ws.clone(),
            version_id: version_id.into(),
            holder_kind: PinHolderKind::Run,
            holder_id: "run".into(),
            actor_user_id: self.owner.clone(),
            now,
            expires_at: i64::MAX,
        };
        self.files.pin(pin).await
    }

    fn by_owner(&self) -> AuthorizationContext {
        AuthorizationContext {
            actor_user_id: self.owner.clone(),
            reason: "scenario".into(),
            request_id: format!("request-{}", self.now()),
            grant_id: None,
            source: serde_json::json!({}),
            now: self.now(),
        }
    }

    pub async fn set_state(&self, state: WorkspaceState) {
        let workspaces = self.store.list_workspaces(&self.org, None).await.unwrap();
        let expected_updated_at = workspaces.iter().find(|workspace| workspace.id == self.ws).unwrap().updated_at;
        let change = WorkspaceChange { expected_updated_at, name: None, state: Some(state) };
        self.store.change_workspace(&self.org, &self.ws, change, self.by_owner()).await.unwrap();
    }

    /// Another workspace of the same organization, in the same stores.
    async fn beside(&self, ws: &str) -> Site {
        self.store.create_workspace(&self.org, ws, ws, self.by_owner()).await.unwrap();
        let beside = Site::new(self.files.clone(), self.store.clone(), self.objects.clone(), (&self.org, ws, &self.owner));
        beside.clock.store(self.now() + 1_000_000, Ordering::SeqCst);
        beside
    }
}

/// `Plans/` created and deleted twice, with different files, subfolders and
/// versions: the two folders in the Trash, and what the tree was before each
/// went there.
async fn twice_deleted(site: &Site) -> [(String, BTreeMap<String, String>); 2] {
    site.put("Plans/first.txt", "first, v1").await;
    site.put("Plans/first.txt", "first, v2").await;
    site.put("Plans/Notes/same.txt", "same path, first time").await;
    site.folder("Plans/Only first", false).await;
    let first = site.tree().await;
    let first_id = site.trash_at("Plans").await;
    site.put("Plans/second.txt", "second, v1").await;
    site.put("Plans/second.txt", "second, v2").await;
    site.put("Plans/second.txt", "second, v3").await;
    site.put("plans/notes/same.txt", "same path, second time").await;
    site.put("Plans/Deep/er/still.txt", "deep").await;
    site.folder("Plans/Only second", false).await;
    let second = site.tree().await;
    let second_id = site.trash_at("Plans").await;
    [(first_id, first), (second_id, second)]
}

/// Deleting a folder for good takes what went to the Trash with it, and
/// nothing another deletion put there from the same path.
pub async fn a_folder_deleted_for_good_leaves_the_others_from_its_path(site: &Site) {
    let [(first_id, _), (second_id, second)] = twice_deleted(site).await;
    assert_eq!(site.purge_folder(&first_id).await.unwrap(), 2);
    assert_eq!(site.restore_folder(&second_id).await.unwrap(), 3);
    assert_eq!(site.tree().await, second, "the second deletion comes back whole");
    assert!(site.trashed(WorkspaceCapability::Manage).await.is_empty());
    assert_eq!(refusal(site.restore_folder(&first_id).await), "not_found");

    // The other way round.
    site.purge_folder(&site.trash_at("Plans").await).await.unwrap();
    let [(first_id, first), (second_id, _)] = twice_deleted(site).await;
    assert_eq!(site.purge_folder(&second_id).await.unwrap(), 3);
    assert_eq!(site.restore_folder(&first_id).await.unwrap(), 2);
    assert_eq!(site.tree().await, first, "the first deletion comes back whole");
}

/// What was trashed on its own before its folder went is an item of its own.
pub async fn what_was_trashed_on_its_own_outlives_its_folder(site: &Site) {
    site.put("Plans/Notes/note.txt", "note").await;
    let single = site.put("Plans/single.txt", "single").await;
    let notes = site.trash_at("Plans/Notes").await;
    site.trash_entry(&single.id).await.unwrap();
    site.put("Plans/rest.txt", "rest").await;
    let plans = site.trash_at("Plans").await;
    // Deleted again from the same path, which the first two were never in.
    site.put("Plans/Notes/other.txt", "other").await;
    let again = site.trash_at("Plans").await;
    assert_eq!(site.purge_folder(&again).await.unwrap(), 1);
    assert_eq!(site.purge_folder(&plans).await.unwrap(), 1);

    let left = ["Plans/Notes/", "Plans/Notes/note.txt", "Plans/single.txt"];
    assert_eq!(site.trashed(WorkspaceCapability::Manage).await, left);
    // The folder itself is gone, whatever its row still holds together.
    for gone in [&plans, &again] {
        assert!(site.files.folder(&site.org, &site.ws, gone).await.unwrap().is_none());
        assert_eq!(refusal(site.restore_folder(gone).await), "not_found");
        assert_eq!(refusal(site.purge_folder(gone).await), "not_found");
        assert_eq!(refusal(site.trash_folder(gone).await), "not_found");
    }
    assert_eq!(site.restore_entry(&single.id).await.unwrap().path, "Plans/single.txt");
    assert_eq!(site.restore_folder(&notes).await.unwrap(), 1);
    assert_eq!(site.tree().await.keys().cloned().collect::<Vec<_>>(), [
        "Plans/",
        "Plans/Notes/",
        "Plans/Notes/note.txt",
        "Plans/single.txt"
    ]);
}

/// Members who could not see into a restricted folder do not learn what was
/// in it because the folder was deleted for good.
pub async fn a_restriction_outlives_the_folder_deleted_for_good(site: &Site) {
    site.folder("Vault", true).await;
    let secret = site.put("Vault/secret.txt", "secret").await;
    site.put("Vault/Inner/key.txt", "key").await;
    let inner = site.trash_at("Vault/Inner").await;
    site.trash_entry(&secret.id).await.unwrap();
    let vault = site.trash_at("Vault").await;
    site.purge_folder(&vault).await.unwrap();

    let all = ["Vault/Inner/", "Vault/Inner/key.txt", "Vault/secret.txt"];
    assert_eq!(site.trashed(WorkspaceCapability::Manage).await, all);
    assert!(site.trashed(WorkspaceCapability::Write).await.is_empty());
    let member = site.actor(WorkspaceCapability::Write);
    let access = site.files.entry_access(&site.org, &site.ws, &secret.id, &member).await.unwrap().unwrap();
    assert!(!access.level.can_read());
    let access = site.files.folder_access(&site.org, &site.ws, &inner, &member).await.unwrap().unwrap();
    assert!(!access.level.can_read());
    assert!(site.files.folder_access(&site.org, &site.ws, &vault, &member).await.unwrap().is_none());
}

/// Emptying the Trash keeps what a run still pins, with the folders it is in
/// and none that only share its path.
pub async fn emptying_the_trash_keeps_only_what_is_pinned_and_its_folders(site: &Site) {
    let [(first_id, _), (second_id, _)] = twice_deleted(site).await;
    let page = site.files.trash(&site.org, &site.ws, &site.actor(WorkspaceCapability::Manage), None, 1_000).await.unwrap();
    let held = page.items.iter().find(|entry| entry.path == "Plans/Deep/er/still.txt").unwrap();
    site.pin(&held.current_version.id).await.unwrap();
    let (totals, as_of) = site.trash_totals().await;
    assert_eq!(totals, (5, 8, 1));
    assert_eq!(site.empty_trash(as_of).await.unwrap(), (4, 5, 1));
    assert_eq!(site.trash_totals().await, ((1, 3, 1), as_of));
    let left = ["Plans/", "Plans/Deep/", "Plans/Deep/er/", "Plans/Deep/er/still.txt"];
    assert_eq!(site.trashed(WorkspaceCapability::Manage).await, left);
    assert!(site.files.folder(&site.org, &site.ws, &first_id).await.unwrap().is_none());
    assert_eq!(site.restore_folder(&second_id).await.unwrap(), 1);
}

/// Emptying the Trash deletes what was counted for it, and nothing that went
/// there while somebody was asked.
pub async fn emptying_the_trash_spares_what_went_there_later(site: &Site) {
    let asked_at = site.now();
    assert!(matches!(site.trash_totals().await, ((0, 0, 0), as_of) if as_of > asked_at));
    let old = site.put("old.txt", "old").await;
    site.trash_entry(&old.id).await.unwrap();
    site.put("Plans/Notes/old.txt", "old").await;
    let notes = site.trash_at("Plans/Notes").await;
    let (totals, as_of) = site.trash_totals().await;
    assert_eq!(totals, (2, 1, 0));

    let new = site.put("new.txt", "new").await;
    site.trash_entry(&new.id).await.unwrap();
    site.put("Plans/Notes/new.txt", "new").await;
    let plans = site.trash_at("Plans").await;
    assert_eq!(site.trash_totals().await.0, (4, 3, 0));
    assert_eq!(site.empty_trash(as_of).await.unwrap(), (2, 1, 0));
    assert_eq!(refusal(site.restore_folder(&notes).await), "not_found");
    let left = ["Plans/", "Plans/Notes/", "Plans/Notes/new.txt", "new.txt"];
    assert_eq!(site.trashed(WorkspaceCapability::Manage).await, left);
    assert_eq!(site.empty_trash(as_of).await.unwrap(), (0, 0, 0), "a second click finds nothing more");
    assert_eq!(site.restore_folder(&plans).await.unwrap(), 1);

    // Whatever clocks stamped them, a folder is not taken from under what
    // stays in it, be that only another folder.
    site.folder("Plans/Hollow", false).await;
    let hollow = site.trash_at("Plans/Hollow").await;
    let after_hollow = site.now();
    site.clock.store(as_of + 1, Ordering::SeqCst);
    let plans = site.trash_at("Plans").await;
    let before_hollow = site.now();
    site.clock.store(after_hollow, Ordering::SeqCst);
    assert_eq!(site.empty_trash(before_hollow).await.unwrap(), (1, 1, 0));
    assert_eq!(site.trashed(WorkspaceCapability::Manage).await, ["Plans/", "Plans/Hollow/", "new.txt"]);
    site.restore_folder(&plans).await.unwrap();
    assert_eq!(site.restore_folder(&hollow).await.unwrap(), 0);
    assert_eq!(site.tree().await.into_keys().collect::<Vec<_>>(), ["Plans/", "Plans/Hollow/"]);
}

/// Undoing a deletion undoes that one, not a later one of the same file.
pub async fn an_entry_comes_back_only_from_the_deletion_that_was_seen(site: &Site) {
    let entry = site.put("notes.md", "text").await;
    let seen = site.trash_entry(&entry.id).await.unwrap();
    site.restore_entry_seen_at(&entry.id, Some(seen.revision)).await.unwrap();
    assert_eq!(refusal(site.restore_entry_seen_at(&entry.id, Some(seen.revision)).await), "revision_mismatch");
    let again = site.trash_entry(&entry.id).await.unwrap();
    match site.restore_entry_seen_at(&entry.id, Some(seen.revision)).await.unwrap_err() {
        StoreError::Conflict(body) => {
            assert_eq!(body["reason"], "revision_mismatch");
            assert_eq!((&body["current"]["id"], &body["current"]["revision"]), (&entry.id.into(), &again.revision.into()));
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(site.trashed(WorkspaceCapability::Manage).await, ["notes.md"]);
    let back = site.restore_entry_seen_at(&again.id, Some(again.revision)).await.unwrap();
    assert!(back.trashed_at.is_none());
}

/// A folder in the Trash counts what restoring it or deleting it for good
/// takes along, on whichever page it is.
pub async fn a_trashed_folder_counts_what_goes_with_it(site: &Site) {
    site.put("Plans/Alone/alone.txt", "trashed before its folder").await;
    site.trash_at("Plans/Alone").await;
    let single = site.put("Plans/single.txt", "single").await;
    site.trash_entry(&single.id).await.unwrap();
    let [(first, _), (second, _)] = twice_deleted(site).await;
    let (actor, mut cursor, mut counts) = (site.actor(WorkspaceCapability::Manage), None, BTreeMap::new());
    loop {
        let page = site.files.trash(&site.org, &site.ws, &actor, cursor, 3).await.unwrap();
        for trashed in page.folders {
            counts.insert(trashed.folder.id, (trashed.folder.path, trashed.entry_count, trashed.folder_count));
        }
        let Some(next) = page.next_cursor else { break };
        cursor = next.split_once(':').map(|(at, id)| (at.parse().unwrap(), id.to_owned()));
    }
    assert_eq!(counts[&first], ("Plans".into(), 2, 2));
    assert_eq!(counts[&second], ("Plans".into(), 3, 4));
    let mut all: Vec<_> = counts.values().cloned().collect();
    all.sort();
    let expected = [
        ("Plans", 2, 2),
        ("Plans", 3, 4),
        ("Plans/Alone", 1, 0),
        ("Plans/Deep", 1, 1),
        ("Plans/Deep/er", 1, 0),
        ("Plans/Notes", 1, 0),
        ("Plans/Only first", 0, 0),
        ("Plans/Only second", 0, 0),
        ("Plans/notes", 1, 0),
    ];
    assert_eq!(all, expected.map(|(path, entries, folders)| (path.to_owned(), entries, folders)));
    assert_eq!(site.purge_folder(&first).await.unwrap(), 2);
    assert_eq!(site.restore_folder(&second).await.unwrap(), 3);
}

/// A folder deleted for good out of a deletion does not come back with the
/// rest of it, even when something else in the Trash still says it was there.
pub async fn a_folder_deleted_for_good_stays_gone_when_the_one_above_returns(site: &Site) {
    let single = site.put("Plans/Notes/single.txt", "single").await;
    site.trash_entry(&single.id).await.unwrap();
    site.put("Plans/Notes/note.txt", "note").await;
    site.put("Plans/plan.txt", "plan").await;
    let notes = site.folder_id("Plans/Notes").await;
    let plans = site.trash_at("Plans").await;
    assert_eq!(site.purge_folder(&notes).await.unwrap(), 1);
    assert_eq!(site.restore_folder(&plans).await.unwrap(), 1);
    let live = |tree: BTreeMap<String, String>| tree.into_keys().collect::<Vec<_>>();
    assert_eq!(live(site.tree().await), ["Plans/", "Plans/plan.txt"]);
    assert_eq!(refusal(site.restore_folder(&notes).await), "not_found");
    assert_eq!(site.trashed(WorkspaceCapability::Manage).await, ["Plans/Notes/single.txt"]);
    site.restore_entry(&single.id).await.unwrap();
    assert_eq!(live(site.tree().await), ["Plans/", "Plans/Notes/", "Plans/Notes/single.txt", "Plans/plan.txt"]);
    assert_ne!(site.folder_id("Plans/Notes").await, notes);
}

/// A folder with nothing in it goes to the Trash by its path as any other
/// does, and the answer names it.
pub async fn an_empty_folder_goes_to_the_trash_by_its_path(site: &Site) {
    let empty = site.folder("Empty", false).await;
    let trashed = site.files.trash_folder(&site.org, &site.ws, &at("empty"), None, &site.owner, site.now()).await.unwrap();
    assert_eq!((trashed.trashed, trashed.entry_ids, trashed.folder_id), (0, vec![], Some(empty.clone())));
    assert!(site.tree().await.is_empty());
    assert_eq!(site.trashed(WorkspaceCapability::Manage).await, ["Empty/"]);
    assert_eq!(site.restore_folder(&empty).await.unwrap(), 0);
    assert_eq!(site.folder_id("Empty").await, empty);
}

/// A listing of a folder says which one it is, on every page and in every
/// view, as long as it is there and the reader may see it.
pub async fn a_listing_names_the_folder_it_lists(site: &Site) {
    for name in ["a", "b", "c"] {
        site.put(&format!("Plans/{name}.txt"), name).await;
    }
    site.folder("Vault/Open", true).await;
    let plans = site.folder_id("Plans").await;
    let read = |prefix: &str, change: fn(&mut ListQuery)| {
        let mut query = site.everything((!prefix.is_empty()).then(|| at(prefix)), false);
        query.actor = Some(site.actor(WorkspaceCapability::Write));
        change(&mut query);
        site.files.list(query)
    };
    let first = read("plans", |query| query.limit = 2).await.unwrap();
    let folder = first.folder.clone().expect("the folder is live");
    assert_eq!((&folder.id, folder.path.as_str()), (&plans, "Plans"));
    assert_eq!(folder.access, Some(TeamFileAccessLevel::Write));
    let mut next = site.everything(Some(at("Plans")), false);
    next.actor = Some(site.actor(WorkspaceCapability::Write));
    next.cursor = Some(ListCursor::parse(first.next_cursor.as_deref().unwrap()).unwrap());
    let later = site.files.list(next).await.unwrap();
    assert_eq!((later.items.len(), later.folder.as_ref()), (1, Some(&folder)));
    for change in [
        (|query| query.recursive = true) as fn(&mut ListQuery),
        |query| query.folders_only = true,
        |query| query.view = TeamFileView::Agent,
    ] {
        assert_eq!(read("Plans", change).await.unwrap().folder.as_ref(), Some(&folder));
    }

    assert!(read("", |_| ()).await.unwrap().folder.is_none(), "the workspace is no folder");
    assert!(read("Nowhere", |_| ()).await.unwrap().folder.is_none());
    let hidden = read("Vault/Open", |_| ()).await;
    assert!(matches!(hidden, Err(StoreError::Forbidden)), "{hidden:?}");
    site.trash_folder(&plans).await.unwrap();
    assert!(read("Plans", |_| ()).await.unwrap().folder.is_none());
}

/// What expires is what was trashed long enough ago, each deletion by itself.
pub async fn the_sweep_ends_each_deletion_by_its_own_age(site: &Site) {
    let started = site.now();
    site.put("Plans/Notes/early.txt", "early").await;
    site.trash_at("Plans").await;
    site.clock.store(started + TRASH_RETENTION_MS / 2, Ordering::SeqCst);
    site.put("Plans/late.txt", "late").await;
    site.put("Plans/Notes/late.txt", "late").await;
    let late = site.tree().await;
    let late_id = site.trash_at("Plans").await;
    let swept = site.files.sweep(started + TRASH_RETENTION_MS + 100, 100).await.unwrap();
    assert_eq!(swept.purged_entries, 1);
    let left = ["Plans/", "Plans/Notes/", "Plans/Notes/late.txt", "Plans/late.txt"];
    assert_eq!(site.trashed(WorkspaceCapability::Manage).await, left);
    site.restore_folder(&late_id).await.unwrap();
    assert_eq!(site.tree().await, late);
}

/// A purged workspace takes its whole Trash, what a deleted folder still holds
/// included, and nothing from the same paths of the workspace beside it.
pub async fn a_purged_workspace_takes_its_trash_and_no_one_elses(site: &Site) {
    let beside = site.beside("ws_beside").await;
    let [(first_id, first), _] = twice_deleted(&beside).await;
    twice_deleted(site).await;
    let single = site.put("Plans/single.txt", "single").await;
    site.trash_entry(&single.id).await.unwrap();
    site.purge_folder(&site.trash_at("Plans").await).await.unwrap();

    site.set_state(WorkspaceState::Retired).await;
    let due = site.now() + RETIRE_GRACE_MS;
    assert!(site.store.purge_workspace(&site.org, &site.ws, due).await.unwrap().is_some());
    assert!(site.trashed(WorkspaceCapability::Manage).await.is_empty());
    assert!(site.tree().await.is_empty());
    assert_eq!(refusal(site.files.entry(&site.org, &site.ws, &single.id).await), "not_found");

    assert_eq!(beside.restore_folder(&first_id).await.unwrap(), 2);
    assert_eq!(beside.tree().await, first);
}

/// An archived or retired workspace keeps every file, folder and version as it
/// is, in the Trash as well. Access can still be taken back, and holds let go.
pub async fn a_frozen_workspace_refuses_every_change(site: &Site) {
    let old = site.put("Plans/live.txt", "v1").await;
    let live = site.put("Plans/live.txt", "v2").await;
    let plans = site.folder_id("Plans").await;
    let single = site.put("single.txt", "single").await;
    site.trash_entry(&single.id).await.unwrap();
    site.put("Old/gone.txt", "gone").await;
    let old_folder = site.trash_at("Old").await;
    site.pin(&live.current_version.id).await.unwrap();
    let (org, ws, owner, files) = (site.org.as_str(), site.ws.as_str(), site.owner.as_str(), &site.files);
    let grant_on = |id: &str| UpsertGrant {
        org_id: org.into(),
        workspace_id: ws.into(),
        resource_kind: TeamFileResourceKind::Folder,
        resource_id: id.into(),
        grantee_user_id: owner.into(),
        permission: TeamFileGrantPermission::Read,
        expires_at: None,
        actor_user_id: owner.into(),
        now: site.now(),
        audit: None,
    };
    let ask_for = |kind: TeamFileResourceKind, id: &str| CreateAccessRequest {
        org_id: org.into(),
        workspace_id: ws.into(),
        resource_kind: kind,
        resource_id: id.into(),
        requester_user_id: owner.into(),
        requested_permission: TeamFileGrantPermission::Read,
        reason: "please".into(),
        now: site.now(),
        audit: None,
    };
    let decide = |id: &str, approve: bool| ReviewAccessRequest {
        org_id: org.into(),
        workspace_id: ws.into(),
        request_id: id.into(),
        approve,
        permission: None,
        expires_at: None,
        note: None,
        reviewer_user_id: owner.into(),
        now: site.now(),
        audit: None,
    };
    let token = |id: &str| NewToken {
        id: id.into(),
        org_id: org.into(),
        workspace_id: ws.into(),
        issued_by_user_id: owner.into(),
        name: "CI".into(),
        scope: TokenScope::Read,
        token_hash: hex::encode(Sha256::digest(id.as_bytes())),
        idempotency_key: None,
        expires_at: i64::MAX,
        now: site.now(),
        audit: None,
    };
    let grant = files.upsert_grant(grant_on(&plans)).await.unwrap();
    let request = files.create_access_request(ask_for(TeamFileResourceKind::Folder, &plans)).await.unwrap();
    files.issue_token(token("token-one")).await.unwrap();
    let in_flight = site.uploaded("Plans/new.txt", "new").await;
    let (tree, trash) = (site.tree().await, site.trashed(WorkspaceCapability::Manage).await);

    for (state, reason) in
        [(WorkspaceState::Archived, "workspace_archived"), (WorkspaceState::Retired, "workspace_retired")]
    {
        site.set_state(state).await;
        let (path, new) = (at("Plans/live.txt"), at("new.txt"));
        let promote = PromoteVersion {
            org_id: org.into(),
            workspace_id: ws.into(),
            entry_id: live.id.clone(),
            version_id: old.current_version.id.clone(),
            base_version_id: None,
            actor_user_id: owner.into(),
            method: UploadMethod::Person,
            token_id: None,
            now: site.now(),
        };
        let move_entry = MoveEntry {
            org_id: org.into(),
            workspace_id: ws.into(),
            entry_id: live.id.clone(),
            to: at("elsewhere.txt"),
            base_revision: None,
            actor_user_id: owner.into(),
            now: site.now(),
        };
        let settings = PutSettings {
            org_id: org.into(),
            workspace_id: ws.into(),
            quota_bytes: None,
            retention: Retention::Versions(1),
            base_revision: files.settings(org, ws).await.unwrap().revision,
            actor_user_id: owner.into(),
            now: site.now(),
            audit: None,
        };
        let answers = [
            ("send bytes", refusal(files.check_admission(org, ws, false).await)),
            ("start a version", refusal(files.check_upload(org, ws, &path, &Precondition::Force).await)),
            ("start a file", refusal(files.check_upload(org, ws, &new, &Precondition::MustNotExist).await)),
            ("finish an upload", refusal(files.commit_upload(in_flight.clone()).await)),
            ("go back to a version", refusal(files.promote(promote).await)),
            ("move a file", refusal(files.move_entry(move_entry).await)),
            ("move a folder", refusal(site.move_folder("Plans", "Moved").await)),
            ("rename a folder", refusal(site.rename_folder(&plans, "Renamed").await)),
            ("make a folder", refusal(site.create_folder("New", false).await)),
            ("trash a file", refusal(site.trash_entry(&live.id).await)),
            ("trash a folder", refusal(site.trash_folder(&plans).await)),
            ("trash a path", refusal(files.trash_folder(org, ws, &at("Plans"), None, owner, site.now()).await)),
            ("restore a file", refusal(site.restore_entry(&single.id).await)),
            ("restore a folder", refusal(site.restore_folder(&old_folder).await)),
            ("delete a file for good", refusal(files.purge(org, ws, &single.id, None, None).await)),
            ("delete a folder for good", refusal(site.purge_folder(&old_folder).await)),
            ("empty the trash", refusal(site.empty_trash(i64::MAX).await)),
            ("change the settings", refusal(files.put_settings(settings).await)),
            ("pin a version", refusal(site.pin(&old.current_version.id).await)),
            ("issue a token", refusal(files.issue_token(token("token-two")).await)),
            ("give access", refusal(files.upsert_grant(grant_on(&plans)).await)),
            ("ask for access", refusal(files.create_access_request(ask_for(TeamFileResourceKind::Entry, &live.id)).await)),
            ("approve a request", refusal(files.review_access_request(decide(&request.id, true)).await)),
        ];
        for (what, why) in answers {
            assert_eq!(why, reason, "{what}");
        }
        assert_eq!(site.tree().await, tree);
        assert_eq!(site.trashed(WorkspaceCapability::Manage).await, trash);
        if state == WorkspaceState::Retired {
            files.revoke_grant(org, ws, &grant.id, owner, site.now(), None).await.unwrap();
            files.revoke_token(org, ws, "token-one", owner, None, site.now(), None).await.unwrap();
            files.unpin(org, ws, &live.current_version.id, PinHolderKind::Run, "run", None).await.unwrap();
            files.review_access_request(decide(&request.id, false)).await.unwrap();
        }
        site.set_state(WorkspaceState::Active).await;
    }
    files.commit_upload(in_flight).await.unwrap();
    site.restore_folder(&old_folder).await.unwrap();
    site.trash_entry(&live.id).await.unwrap();
    files.purge(org, ws, &live.id, None, None).await.unwrap();
}

/// A folder that arrives where one already is becomes that one, with or
/// without files in either. A file and a folder never share a path.
pub async fn a_moved_folder_meets_what_is_already_there(site: &Site) {
    site.folder("Empty/there", false).await;
    site.put("Files/there", "a file by the name of a folder").await;
    site.put("Files/other.txt", "other").await;
    let before = site.tree().await;
    for (from, to) in [("Files", "Empty"), ("Empty", "Files")] {
        assert_eq!(refusal(site.move_folder(from, to).await), "folder_clash", "{from} to {to}");
        assert_eq!(site.tree().await, before, "a refused move changes nothing");
    }
    let (org, ws) = (&site.org, &site.ws);
    let upload = site.files.check_upload(org, ws, &at("Empty/there"), &Precondition::MustNotExist).await;
    assert_eq!(refusal(upload), "folder_clash", "told before the bytes are sent");

    // Empty folders merge as well, and everything takes the spelling it finds.
    let kept = site.folder("Team/Docs", true).await;
    let moved = site.folder("incoming/docs", false).await;
    let inner = site.folder("incoming/docs/Drafts", false).await;
    site.put("incoming/docs/a.txt", "a").await;
    let trashed = site.put("incoming/docs/trashed.txt", "trashed").await;
    site.trash_entry(&trashed.id).await.unwrap();
    assert_eq!(site.move_folder("Incoming", "team").await.unwrap(), FolderMoved { path: "Team".into(), moved: 1 });
    let tree = site.tree().await;
    assert_eq!((&tree["Team/Docs/"], &tree["Team/Docs/Drafts/"]), (&kept, &inner));
    assert!(tree["Team/Docs/a.txt"].contains(&format!(" in {kept}:")));
    assert!(!tree.keys().any(|path| path.to_lowercase().starts_with("incoming")));
    assert!(site.files.folder(org, ws, &moved).await.unwrap().is_none());
    // What was in the Trash is in the folder that took its place, which is
    // restricted.
    assert!(site.trashed(WorkspaceCapability::Write).await.is_empty());

    // Out of a folder and into the one above, over its own old paths.
    site.put("N/N/N/deep.txt", "deep").await;
    site.put("N/N/one.txt", "one").await;
    site.folder("N/N/Hollow", false).await;
    let hollow = site.folder_id("N/N/Hollow").await;
    assert_eq!(site.move_folder("N/N", "N").await.unwrap().moved, 2);
    let tree = site.tree().await;
    let found: Vec<&str> = tree.keys().filter(|path| path.starts_with("N/")).map(String::as_str).collect();
    assert_eq!(found, ["N/", "N/Hollow/", "N/N/", "N/N/deep.txt", "N/one.txt"]);
    assert_eq!(tree["N/Hollow/"], hollow);

    // Only the folder's own name changes case; the one above keeps its.
    assert_eq!(site.move_folder("n/n", "n/n").await.unwrap().path, "N/n");
    assert!(site.tree().await.contains_key("N/n/deep.txt"));
}

/// A folder change that one path refuses leaves every path as it was.
pub async fn a_folder_change_that_cannot_finish_changes_nothing(site: &Site) {
    let long = "x".repeat(240);
    let deep = format!("A/{long}/{long}/{long}/file.txt");
    site.put(&deep, "deep").await;
    site.put("A/short.txt", "short").await;
    site.put("B/kept.txt", "kept").await;
    let (id, name) = (site.folder_id("A").await, format!("{}/{}", "y".repeat(200), "z".repeat(200)));
    let before = site.tree().await;
    assert_eq!(refusal(site.rename_folder(&id, &name).await), "path_invalid");
    assert_eq!(refusal(site.move_folder("A", &name).await), "path_invalid");
    assert_eq!(refusal(site.rename_folder(&id, "B").await), "path_occupied");
    assert_eq!(site.tree().await, before);
    site.trash_at("A").await;
    let trash = site.trashed(WorkspaceCapability::Manage).await;
    assert_eq!(refusal(site.restore_folder_to(&id, Some(&name)).await), "path_invalid");
    assert_eq!(site.trashed(WorkspaceCapability::Manage).await, trash);
    assert_eq!(site.restore_folder_to(&id, Some("b/c")).await.unwrap(), 2);
    let tree = site.tree().await;
    assert_eq!(tree[&format!("B/c/{}", &deep[2..])], before[&deep], "the same file, versions and folder");
    assert_eq!(tree["B/c/"], id);
}

/// Access that runs out writes nothing, and still ends what the person holds:
/// the listing they have is not current any more.
pub async fn a_listing_held_past_the_end_of_a_grant_is_read_again(site: &Site) {
    let vault = site.folder("Vault", true).await;
    site.put("Vault/secret.txt", "secret").await;
    let ends = site.now() + 1_000;
    let grant = UpsertGrant {
        org_id: site.org.clone(),
        workspace_id: site.ws.clone(),
        resource_kind: TeamFileResourceKind::Folder,
        resource_id: vault,
        grantee_user_id: site.owner.clone(),
        permission: TeamFileGrantPermission::Read,
        expires_at: Some(ends),
        actor_user_id: site.owner.clone(),
        now: site.now(),
        audit: None,
    };
    site.files.upsert_grant(grant).await.unwrap();
    // A member here, whoever they are elsewhere.
    let read = |now: i64, since: Option<&str>| {
        site.files.list(ListQuery {
            actor: Some(TeamFileActorContext {
                user_id: site.owner.clone(),
                workspace_capability: Some(WorkspaceCapability::Write),
                token_scope: None,
                now,
            }),
            since: since.map(str::to_owned),
            ..site.everything(None, false)
        })
    };
    let open = |page: &TeamFileListPage| match &page.items[..] {
        [TeamFileListItem::Folder { can_access, .. }] => can_access.unwrap(),
        other => panic!("{other:?}"),
    };
    let held = read(ends - 2, None).await.unwrap();
    assert!(open(&held));
    assert!(read(ends - 1, Some(&held.snapshot)).await.unwrap().unchanged);
    let after = read(ends, Some(&held.snapshot)).await.unwrap();
    assert!(!after.unchanged && !open(&after));
    assert_eq!((after.snapshot_seq, after.access), (held.snapshot_seq, held.access), "nothing else tells");
    assert!(read(ends + 1, Some(&after.snapshot)).await.unwrap().unchanged, "once is enough");
}
