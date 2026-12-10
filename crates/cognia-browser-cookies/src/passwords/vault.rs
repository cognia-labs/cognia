//! The Rust-only password vault (ADR-0201).
//!
//! Every password is one `cognia-secrets` secret-store entry
//! ([`PASSWORD_SERVICE`] / credential id); its metadata (origin, realm,
//! username, source, timestamps, note) is a second entry
//! ([`METADATA_SERVICE`] / credential id, JSON). Origins the user chose
//! "never save" for are entries under [`NEVER_SAVE_SERVICE`]. The secret store
//! is AES-256-GCM encrypted at rest under the OS-keyring master key, so no
//! password is ever written to disk in plaintext, and nothing here logs a
//! value.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::{normalize_origin, ImportedCredential};
use crate::scope::site_of_host;
use crate::secret::SecretString;
use crate::ImportError;

pub const PASSWORD_SERVICE: &str = "cognia.browser.passwords";
pub const METADATA_SERVICE: &str = "cognia.browser.passwords.meta";
pub const NEVER_SAVE_SERVICE: &str = "cognia.browser.passwords.never";
pub const BATCH_SERVICE: &str = "cognia.browser.passwords.batches";

/// One atomic mutation inside [`VaultBackend::apply_batch`] (F20).
#[derive(Clone, Copy, Debug)]
pub enum VaultMutation<'a> {
    Set {
        service: &'a str,
        account: &'a str,
        value: &'a str,
    },
    Delete {
        service: &'a str,
        account: &'a str,
    },
}

/// Where vault entries are kept. Production uses [`SecretStoreBackend`].
pub trait VaultBackend: Send + Sync {
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, ImportError>;
    fn set(&self, service: &str, account: &str, value: &str) -> Result<(), ImportError>;
    fn delete(&self, service: &str, account: &str) -> Result<(), ImportError>;
    fn list_accounts(&self, service: &str) -> Result<Vec<String>, ImportError>;

    /// Apply multiple password/metadata writes or deletes atomically so a
    /// metadata failure can never leave a half-committed credential (F20).
    fn apply_batch(&self, mutations: &[VaultMutation<'_>]) -> Result<(), ImportError> {
        for mutation in mutations {
            match *mutation {
                VaultMutation::Set {
                    service,
                    account,
                    value,
                } => self.set(service, account, value)?,
                VaultMutation::Delete { service, account } => self.delete(service, account)?,
            }
        }
        Ok(())
    }
}

/// The `cognia-secrets` encrypted store.
pub struct SecretStoreBackend;

fn store_error(operation: &str, error: String) -> ImportError {
    // The store's messages name the failure (locked, unavailable), never a
    // value.
    log::warn!("browser password vault {operation} failed: {error}");
    ImportError::SecretStore
}

impl VaultBackend for SecretStoreBackend {
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, ImportError> {
        cognia_secrets::secret_store::get(service, account)
            .map_err(|error| store_error("read", error))
    }

    fn set(&self, service: &str, account: &str, value: &str) -> Result<(), ImportError> {
        cognia_secrets::secret_store::set(service, account, value)
            .map_err(|error| store_error("write", error))
    }

    fn delete(&self, service: &str, account: &str) -> Result<(), ImportError> {
        cognia_secrets::secret_store::delete(service, account)
            .map_err(|error| store_error("delete", error))
    }

    fn list_accounts(&self, service: &str) -> Result<Vec<String>, ImportError> {
        cognia_secrets::secret_store::list_accounts(service)
            .map_err(|error| store_error("list", error))
    }

    fn apply_batch(&self, mutations: &[VaultMutation<'_>]) -> Result<(), ImportError> {
        let converted: Vec<cognia_secrets::secret_store::SecretMutation<'_>> = mutations
            .iter()
            .map(|m| match *m {
                VaultMutation::Set {
                    service,
                    account,
                    value,
                } => cognia_secrets::secret_store::SecretMutation::Set {
                    service,
                    account,
                    value,
                },
                VaultMutation::Delete { service, account } => {
                    cognia_secrets::secret_store::SecretMutation::Delete { service, account }
                }
            })
            .collect();
        cognia_secrets::secret_store::apply_batch(&converted)
            .map_err(|error| store_error("batch", error))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialMeta {
    pub id: String,
    pub origin: String,
    pub realm: Option<String>,
    pub username: String,
    /// `manual`, `saved` (from a page submit), `chrome`, `firefox`, `csv:<format>`, …
    pub source: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_used_at: Option<i64>,
    pub note: Option<String>,
}

#[derive(Clone, Debug)]
pub struct NewCredential {
    pub origin: String,
    pub realm: Option<String>,
    pub username: String,
    pub password: SecretString,
    pub source: String,
    pub note: Option<String>,
    pub created_at: Option<i64>,
    pub last_used_at: Option<i64>,
}

impl NewCredential {
    pub fn from_imported(credential: ImportedCredential, source: &str) -> Self {
        Self {
            origin: credential.origin,
            realm: credential.realm,
            username: credential.username,
            password: credential.password,
            source: source.to_owned(),
            note: credential.note,
            created_at: credential.created_at,
            last_used_at: credential.last_used_at,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct CredentialPatch {
    pub username: Option<String>,
    pub password: Option<SecretString>,
    /// `Some("")` clears the note.
    pub note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SaveOutcome {
    Created(CredentialMeta),
    Updated(CredentialMeta),
    Unchanged(CredentialMeta),
}

impl SaveOutcome {
    pub fn meta(&self) -> &CredentialMeta {
        match self {
            Self::Created(meta) | Self::Updated(meta) | Self::Unchanged(meta) => meta,
        }
    }

    pub fn into_meta(self) -> CredentialMeta {
        match self {
            Self::Created(meta) | Self::Updated(meta) | Self::Unchanged(meta) => meta,
        }
    }
}

/// How password import handles an entry whose `(origin, realm, username)`
/// already exists with a different password or note (F6).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportConflictPolicy {
    /// Keep existing vault passwords untouched (default, safe non-destructive).
    #[default]
    KeepExisting,
    /// Overwrite existing vault entries when the imported value differs.
    Overwrite,
}

/// Classification of one candidate entry during a dry-run import preview (F6).
/// Never carries passwords.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportPreviewStatus {
    New,
    Identical,
    Conflict,
    Invalid,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreviewEntry {
    pub index: usize,
    pub origin: String,
    pub realm: Option<String>,
    pub username: String,
    pub status: ImportPreviewStatus,
}

/// Value-free metadata recorded for an import batch so newly added entries can
/// be undone safely without storing overwritten passwords (F6).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportBatchRecord {
    pub id: String,
    pub source: String,
    pub imported_at: i64,
    pub created_ids: Vec<String>,
    pub updated_count: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportBatchOutcome {
    pub batch_id: Option<String>,
    pub tally: ImportTally,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportTally {
    pub imported: usize,
    pub updated: usize,
    pub skipped: usize,
    /// Existing entries preserved because of `ImportConflictPolicy::KeepExisting` (F6).
    pub conflicts_skipped: usize,
    /// Entries rejected because of invalid origin/format.
    pub invalid: usize,
    /// Entries that failed to persist into the secret store (F6: distinct from skipped).
    pub failed: usize,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn new_id() -> String {
    let mut bytes = [0_u8; 16];
    rand::fill(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn clean_note(note: Option<String>) -> Option<String> {
    note.map(|note| note.trim().to_owned())
        .filter(|note| !note.is_empty())
}

/// Whether a credential saved for `credential_origin` may be offered on
/// `page_url`: the same site (registrable domain; the exact host and port for
/// IP literals and single-label hosts like `localhost`), and never an https
/// credential on a plain-http page off loopback.
pub fn origin_matches_url(credential_origin: &str, page_url: &str) -> bool {
    let (Ok(credential), Ok(page)) = (
        url::Url::parse(credential_origin),
        url::Url::parse(page_url),
    ) else {
        return false;
    };
    let (Some(credential_host), Some(page_host)) = (credential.host_str(), page.host_str()) else {
        return false;
    };
    if !matches!(page.scheme(), "http" | "https") {
        return false;
    }
    let credential_site = site_of_host(credential_host);
    if credential_site != site_of_host(page_host) {
        return false;
    }
    let registrable = crate::scope::registrable_domain(credential_host).is_ok();
    if !registrable && credential.port_or_known_default() != page.port_or_known_default() {
        return false;
    }
    let loopback = matches!(page_host, "localhost" | "127.0.0.1" | "[::1]")
        || page_host.ends_with(".localhost");
    !(credential.scheme() == "https" && page.scheme() == "http" && !loopback)
}

fn csv_field(value: &str) -> String {
    if value.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_owned()
    }
}

pub struct Vault<B: VaultBackend> {
    backend: B,
    write: Mutex<()>,
}

impl<B: VaultBackend> Vault<B> {
    pub fn new(backend: B) -> Self {
        Self {
            backend,
            write: Mutex::new(()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.write
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn write_meta(&self, meta: &CredentialMeta) -> Result<(), ImportError> {
        let json = serde_json::to_string(meta).map_err(|_| ImportError::SecretStore)?;
        self.backend.set(METADATA_SERVICE, &meta.id, &json)
    }

    pub fn get(&self, id: &str) -> Result<Option<CredentialMeta>, ImportError> {
        if !valid_id(id) {
            return Ok(None);
        }
        let Some(json) = self.backend.get(METADATA_SERVICE, id)? else {
            return Ok(None);
        };
        Ok(serde_json::from_str(&json).ok())
    }

    fn require(&self, id: &str) -> Result<CredentialMeta, ImportError> {
        self.get(id)?.ok_or(ImportError::CredentialNotFound)
    }

    /// Every credential's metadata, by origin then username.
    pub fn list(&self) -> Result<Vec<CredentialMeta>, ImportError> {
        let mut all = Vec::new();
        for id in self.backend.list_accounts(METADATA_SERVICE)? {
            if let Some(meta) = self.get(&id)? {
                all.push(meta);
            }
        }
        all.sort_by(|a, b| {
            a.origin
                .cmp(&b.origin)
                .then_with(|| a.username.cmp(&b.username))
        });
        Ok(all)
    }

    fn find_exact(
        &self,
        origin: &str,
        realm: Option<&str>,
        username: &str,
    ) -> Result<Option<CredentialMeta>, ImportError> {
        Ok(self.list()?.into_iter().find(|meta| {
            meta.origin == origin && meta.realm.as_deref() == realm && meta.username == username
        }))
    }

    /// The saved password of `id`.
    pub fn password(&self, id: &str) -> Result<SecretString, ImportError> {
        self.require(id)?;
        self.backend
            .get(PASSWORD_SERVICE, id)?
            .map(SecretString::from)
            .ok_or(ImportError::CredentialNotFound)
    }

    /// Save a credential, updating the one with the same origin, realm and
    /// username if it exists. Password and metadata are written in one atomic
    /// batch (F20).
    pub fn save(&self, credential: NewCredential, now: i64) -> Result<SaveOutcome, ImportError> {
        self.save_with_policy(credential, now, ImportConflictPolicy::Overwrite)
    }

    /// Save a credential using an explicit conflict policy (F6) and atomic
    /// password+metadata commit (F20).
    pub fn save_with_policy(
        &self,
        credential: NewCredential,
        now: i64,
        policy: ImportConflictPolicy,
    ) -> Result<SaveOutcome, ImportError> {
        let _guard = self.lock();
        self.save_with_policy_locked(credential, now, policy)
    }

    fn save_with_policy_locked(
        &self,
        credential: NewCredential,
        now: i64,
        policy: ImportConflictPolicy,
    ) -> Result<SaveOutcome, ImportError> {
        let origin = normalize_origin(&credential.origin).ok_or(ImportError::InvalidDomain)?;
        if credential.password.is_empty() {
            return Err(ImportError::InvalidFormat);
        }
        let realm = credential.realm.filter(|realm| !realm.trim().is_empty());
        let note = clean_note(credential.note);
        if let Some(mut existing) =
            self.find_exact(&origin, realm.as_deref(), &credential.username)?
        {
            let current = self
                .backend
                .get(PASSWORD_SERVICE, &existing.id)?
                .map(SecretString::from);
            let same_password = current.as_ref() == Some(&credential.password);
            let note_changes = note.is_some() && note != existing.note;
            if same_password && !note_changes {
                return Ok(SaveOutcome::Unchanged(existing));
            }
            if policy == ImportConflictPolicy::KeepExisting {
                return Err(ImportError::CredentialExists);
            }
            if note_changes {
                existing.note = note;
            }
            existing.updated_at = now;
            let meta_json =
                serde_json::to_string(&existing).map_err(|_| ImportError::InvalidFormat)?;
            let mut batch = Vec::with_capacity(2);
            if !same_password {
                batch.push(VaultMutation::Set {
                    service: PASSWORD_SERVICE,
                    account: &existing.id,
                    value: credential.password.expose(),
                });
            }
            batch.push(VaultMutation::Set {
                service: METADATA_SERVICE,
                account: &existing.id,
                value: &meta_json,
            });
            self.backend.apply_batch(&batch)?;
            return Ok(SaveOutcome::Updated(existing));
        }
        let meta = CredentialMeta {
            id: new_id(),
            origin,
            realm,
            username: credential.username,
            source: credential.source,
            created_at: credential.created_at.unwrap_or(now),
            updated_at: now,
            last_used_at: credential.last_used_at,
            note,
        };
        let meta_json = serde_json::to_string(&meta).map_err(|_| ImportError::InvalidFormat)?;
        self.backend.apply_batch(&[
            VaultMutation::Set {
                service: PASSWORD_SERVICE,
                account: &meta.id,
                value: credential.password.expose(),
            },
            VaultMutation::Set {
                service: METADATA_SERVICE,
                account: &meta.id,
                value: &meta_json,
            },
        ])?;
        Ok(SaveOutcome::Created(meta))
    }

    pub fn update(
        &self,
        id: &str,
        patch: CredentialPatch,
        now: i64,
    ) -> Result<CredentialMeta, ImportError> {
        let _guard = self.lock();
        let mut meta = self.require(id)?;
        if let Some(username) = patch.username {
            if username != meta.username {
                if self
                    .find_exact(&meta.origin, meta.realm.as_deref(), &username)?
                    .is_some()
                {
                    return Err(ImportError::CredentialExists);
                }
                meta.username = username;
            }
        }
        let new_password = match patch.password {
            Some(password) => {
                if password.is_empty() {
                    return Err(ImportError::InvalidFormat);
                }
                Some(password)
            }
            None => None,
        };
        if let Some(note) = patch.note {
            meta.note = clean_note(Some(note));
        }
        meta.updated_at = now;
        let meta_json = serde_json::to_string(&meta).map_err(|_| ImportError::InvalidFormat)?;
        let mut batch = Vec::with_capacity(2);
        if let Some(ref password) = new_password {
            batch.push(VaultMutation::Set {
                service: PASSWORD_SERVICE,
                account: id,
                value: password.expose(),
            });
        }
        batch.push(VaultMutation::Set {
            service: METADATA_SERVICE,
            account: id,
            value: &meta_json,
        });
        self.backend.apply_batch(&batch)?;
        Ok(meta)
    }

    pub fn delete(&self, id: &str) -> Result<(), ImportError> {
        let _guard = self.lock();
        self.require(id)?;
        self.backend.apply_batch(&[
            VaultMutation::Delete {
                service: PASSWORD_SERVICE,
                account: id,
            },
            VaultMutation::Delete {
                service: METADATA_SERVICE,
                account: id,
            },
        ])
    }

    pub fn mark_used(&self, id: &str, now: i64) -> Result<CredentialMeta, ImportError> {
        let _guard = self.lock();
        let mut meta = self.require(id)?;
        meta.last_used_at = Some(now);
        self.write_meta(&meta)?;
        Ok(meta)
    }

    /// Credentials that may be offered on `url`, most recently used first.
    pub fn matches(&self, url: &str) -> Result<Vec<CredentialMeta>, ImportError> {
        let mut matching = self
            .list()?
            .into_iter()
            .filter(|meta| meta.realm.is_none() && origin_matches_url(&meta.origin, url))
            .collect::<Vec<_>>();
        matching.sort_by(|a, b| {
            b.last_used_at
                .cmp(&a.last_used_at)
                .then_with(|| a.username.cmp(&b.username))
        });
        Ok(matching)
    }

    /// Save every imported credential with explicit conflict handling and
    /// distinct tallies for unchanged, conflicts skipped, invalid rows, and
    /// secret-store write failures (F6).
    pub fn import_with_policy(
        &self,
        credentials: Vec<ImportedCredential>,
        source: &str,
        now: i64,
        policy: ImportConflictPolicy,
    ) -> ImportTally {
        let mut tally = ImportTally::default();
        for credential in credentials {
            match self.save_with_policy(NewCredential::from_imported(credential, source), now, policy) {
                Ok(SaveOutcome::Created(_)) => tally.imported += 1,
                Ok(SaveOutcome::Updated(_)) => tally.updated += 1,
                Ok(SaveOutcome::Unchanged(_)) => tally.skipped += 1,
                Err(ImportError::CredentialExists) => {
                    tally.conflicts_skipped += 1;
                    tally.skipped += 1;
                }
                Err(ImportError::InvalidDomain | ImportError::InvalidFormat) => {
                    tally.invalid += 1;
                    tally.skipped += 1;
                }
                Err(_) => {
                    tally.failed += 1;
                }
            }
        }
        tally
    }

    /// Classify incoming imported credentials against the vault (including
    /// intra-batch duplicate keys) without writing anything or returning
    /// passwords (F6).
    pub fn preview_import(
        &self,
        credentials: &[ImportedCredential],
    ) -> Result<Vec<ImportPreviewEntry>, ImportError> {
        let _guard = self.lock();
        let existing = self.list()?;
        let mut seen_in_batch: std::collections::HashMap<
            (String, Option<String>, String),
            (&SecretString, Option<String>),
        > = std::collections::HashMap::new();
        let mut out = Vec::with_capacity(credentials.len());
        for (index, credential) in credentials.iter().enumerate() {
            let realm = credential
                .realm
                .as_ref()
                .filter(|realm| !realm.trim().is_empty())
                .cloned();
            let Some(origin) = normalize_origin(&credential.origin) else {
                out.push(ImportPreviewEntry {
                    index,
                    origin: credential.origin.clone(),
                    realm,
                    username: credential.username.clone(),
                    status: ImportPreviewStatus::Invalid,
                });
                continue;
            };
            if credential.password.is_empty() {
                out.push(ImportPreviewEntry {
                    index,
                    origin,
                    realm,
                    username: credential.username.clone(),
                    status: ImportPreviewStatus::Invalid,
                });
                continue;
            }
            let note = clean_note(credential.note.clone());
            let key = (origin.clone(), realm.clone(), credential.username.clone());
            let matched = existing.iter().find(|meta| {
                meta.origin == origin
                    && meta.realm == realm
                    && meta.username == credential.username
            });
            let status = if let Some(meta) = matched {
                let current = self
                    .backend
                    .get(PASSWORD_SERVICE, &meta.id)?
                    .map(SecretString::from);
                let same_password = current.as_ref() == Some(&credential.password);
                let note_changes = note.is_some() && note != meta.note;
                if same_password && !note_changes {
                    ImportPreviewStatus::Identical
                } else {
                    ImportPreviewStatus::Conflict
                }
            } else if let Some((prev_password, prev_note)) = seen_in_batch.get(&key) {
                let same_password = *prev_password == &credential.password;
                let note_changes = note.is_some() && &note != prev_note;
                if same_password && !note_changes {
                    ImportPreviewStatus::Identical
                } else {
                    ImportPreviewStatus::Conflict
                }
            } else {
                seen_in_batch.insert(key, (&credential.password, note));
                ImportPreviewStatus::New
            };
            out.push(ImportPreviewEntry {
                index,
                origin,
                realm,
                username: credential.username.clone(),
                status,
            });
        }
        Ok(out)
    }

    /// Save imported credentials with a default conflict policy plus optional
    /// per-index overrides, holding the vault lock across the full batch and
    /// recording value-free batch metadata for undo (F6).
    pub fn import_with_overrides(
        &self,
        credentials: Vec<ImportedCredential>,
        source: &str,
        now: i64,
        default_policy: ImportConflictPolicy,
        overwrite_indices: &std::collections::HashSet<usize>,
        skip_indices: &std::collections::HashSet<usize>,
    ) -> ImportBatchOutcome {
        let _guard = self.lock();
        let mut tally = ImportTally::default();
        let mut created_ids = Vec::new();
        for (index, credential) in credentials.into_iter().enumerate() {
            if skip_indices.contains(&index) {
                tally.skipped += 1;
                continue;
            }
            let policy = if overwrite_indices.contains(&index) {
                ImportConflictPolicy::Overwrite
            } else {
                default_policy
            };
            match self.save_with_policy_locked(
                NewCredential::from_imported(credential, source),
                now,
                policy,
            ) {
                Ok(SaveOutcome::Created(meta)) => {
                    tally.imported += 1;
                    created_ids.push(meta.id);
                }
                Ok(SaveOutcome::Updated(_)) => tally.updated += 1,
                Ok(SaveOutcome::Unchanged(_)) => tally.skipped += 1,
                Err(ImportError::CredentialExists) => {
                    tally.conflicts_skipped += 1;
                    tally.skipped += 1;
                }
                Err(ImportError::InvalidDomain | ImportError::InvalidFormat) => {
                    tally.invalid += 1;
                    tally.skipped += 1;
                }
                Err(_) => {
                    tally.failed += 1;
                }
            }
        }
        let batch_id = if !created_ids.is_empty() {
            let record = ImportBatchRecord {
                id: new_id(),
                source: source.to_owned(),
                imported_at: now,
                created_ids,
                updated_count: tally.updated,
            };
            match serde_json::to_string(&record)
                .map_err(|_| ImportError::InvalidFormat)
                .and_then(|json| self.backend.set(BATCH_SERVICE, &record.id, &json))
            {
                Ok(()) => Some(record.id),
                Err(error) => {
                    log::warn!("browser password vault batch metadata write failed: {error:?}");
                    None
                }
            }
        } else {
            None
        };
        ImportBatchOutcome { batch_id, tally }
    }

    /// List recorded value-free import batches, most recent first (F6).
    #[cfg(test)]
    pub fn list_import_batches(&self) -> Result<Vec<ImportBatchRecord>, ImportError> {
        let _guard = self.lock();
        let ids = self.backend.list_accounts(BATCH_SERVICE)?;
        let mut batches = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(raw) = self.backend.get(BATCH_SERVICE, &id)? {
                if let Ok(record) = serde_json::from_str::<ImportBatchRecord>(&raw) {
                    batches.push(record);
                }
            }
        }
        batches.sort_by(|a, b| b.imported_at.cmp(&a.imported_at).then_with(|| a.id.cmp(&b.id)));
        Ok(batches)
    }

    /// Undo the newly created entries of one import batch atomically (F6).
    /// Returns how many credentials were removed.
    pub fn undo_import_batch(&self, batch_id: &str) -> Result<usize, ImportError> {
        if !valid_id(batch_id) {
            return Err(ImportError::CredentialNotFound);
        }
        let _guard = self.lock();
        let raw = self
            .backend
            .get(BATCH_SERVICE, batch_id)?
            .ok_or(ImportError::CredentialNotFound)?;
        let record: ImportBatchRecord =
            serde_json::from_str(&raw).map_err(|_| ImportError::InvalidFormat)?;
        // Check presence by account key only so plaintext passwords are never
        // decrypted onto the heap during undo.
        let meta_ids: std::collections::HashSet<String> = self
            .backend
            .list_accounts(METADATA_SERVICE)?
            .into_iter()
            .collect();
        let password_ids: std::collections::HashSet<String> = self
            .backend
            .list_accounts(PASSWORD_SERVICE)?
            .into_iter()
            .collect();
        let existing_ids: Vec<&str> = record
            .created_ids
            .iter()
            .filter(|id| meta_ids.contains(id.as_str()) || password_ids.contains(id.as_str()))
            .map(String::as_str)
            .collect();
        let mut mutations = Vec::with_capacity(existing_ids.len() * 2 + 1);
        for id in &existing_ids {
            mutations.push(VaultMutation::Delete {
                service: PASSWORD_SERVICE,
                account: id,
            });
            mutations.push(VaultMutation::Delete {
                service: METADATA_SERVICE,
                account: id,
            });
        }
        mutations.push(VaultMutation::Delete {
            service: BATCH_SERVICE,
            account: batch_id,
        });
        self.backend.apply_batch(&mutations)?;
        Ok(existing_ids.len())
    }

    /// Atomically remove every stored password, metadata record, never-save
    /// entry, and import batch record from the vault (F5).
    pub fn clear_all(&self) -> Result<usize, ImportError> {
        let _guard = self.lock();
        let password_ids = self.backend.list_accounts(PASSWORD_SERVICE)?;
        let meta_ids = self.backend.list_accounts(METADATA_SERVICE)?;
        let never_ids = self.backend.list_accounts(NEVER_SAVE_SERVICE)?;
        let batch_ids = self.backend.list_accounts(BATCH_SERVICE)?;
        let mut credential_ids = std::collections::BTreeSet::new();
        for id in &password_ids {
            credential_ids.insert(id.clone());
        }
        for id in &meta_ids {
            credential_ids.insert(id.clone());
        }
        let mut mutations = Vec::with_capacity(
            password_ids.len() + meta_ids.len() + never_ids.len() + batch_ids.len(),
        );
        for id in &password_ids {
            mutations.push(VaultMutation::Delete {
                service: PASSWORD_SERVICE,
                account: id,
            });
        }
        for id in &meta_ids {
            mutations.push(VaultMutation::Delete {
                service: METADATA_SERVICE,
                account: id,
            });
        }
        for id in &never_ids {
            mutations.push(VaultMutation::Delete {
                service: NEVER_SAVE_SERVICE,
                account: id,
            });
        }
        for id in &batch_ids {
            mutations.push(VaultMutation::Delete {
                service: BATCH_SERVICE,
                account: id,
            });
        }
        if !mutations.is_empty() {
            self.backend.apply_batch(&mutations)?;
        }
        Ok(credential_ids.len())
    }

    /// Save every imported credential, overwriting conflicts.
    pub fn import(
        &self,
        credentials: Vec<ImportedCredential>,
        source: &str,
        now: i64,
    ) -> ImportTally {
        self.import_with_policy(credentials, source, now, ImportConflictPolicy::Overwrite)
    }

    /// Every credential as a Chrome-format CSV
    /// (`name,url,username,password,note`) and the row count.
    pub fn export_csv(&self) -> Result<(SecretString, usize), ImportError> {
        let mut out = String::from("name,url,username,password,note\n");
        let all = self.list()?;
        for meta in &all {
            let password = self.password(&meta.id)?;
            let name = url::Url::parse(&meta.origin)
                .ok()
                .and_then(|url| url.host_str().map(str::to_owned))
                .unwrap_or_else(|| meta.origin.clone());
            out.push_str(&format!(
                "{},{},{},{},{}\n",
                csv_field(&name),
                csv_field(&meta.origin),
                csv_field(&meta.username),
                csv_field(password.expose()),
                csv_field(meta.note.as_deref().unwrap_or_default()),
            ));
        }
        Ok((SecretString::from(out), all.len()))
    }

    pub fn add_never_save(&self, origin: &str) -> Result<(), ImportError> {
        let origin = normalize_origin(origin).ok_or(ImportError::InvalidDomain)?;
        let _guard = self.lock();
        self.backend.set(NEVER_SAVE_SERVICE, &origin, "1")
    }

    pub fn is_never_save(&self, origin: &str) -> Result<bool, ImportError> {
        let Some(origin) = normalize_origin(origin) else {
            return Ok(false);
        };
        Ok(self.backend.get(NEVER_SAVE_SERVICE, &origin)?.is_some())
    }

    pub fn remove_never_save(&self, origin: &str) -> Result<(), ImportError> {
        let origin = normalize_origin(origin).ok_or(ImportError::InvalidDomain)?;
        let _guard = self.lock();
        self.backend.delete(NEVER_SAVE_SERVICE, &origin)
    }

    /// Whether saving `password` for `(origin, username)` would create, update
    /// or change nothing — for the save/update prompt.
    pub fn classify_pending(
        &self,
        origin: &str,
        username: &str,
        password: &SecretString,
    ) -> Result<PendingKind, ImportError> {
        let Some(origin) = normalize_origin(origin) else {
            return Err(ImportError::InvalidDomain);
        };
        if self.is_never_save(&origin)? {
            return Ok(PendingKind::Suppressed);
        }
        match self.find_exact(&origin, None, username)? {
            None => Ok(PendingKind::Save),
            Some(existing) => {
                let current = self
                    .backend
                    .get(PASSWORD_SERVICE, &existing.id)?
                    .map(SecretString::from);
                Ok(if current.as_ref() == Some(password) {
                    PendingKind::Unchanged
                } else {
                    PendingKind::Update { id: existing.id }
                })
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PendingKind {
    Save,
    Update { id: String },
    Unchanged,
    Suppressed,
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    use super::*;

    #[derive(Default)]
    pub struct MemoryBackend {
        pub entries: Mutex<BTreeMap<(String, String), String>>,
        pub fail_meta_writes: std::sync::atomic::AtomicBool,
        pub fail_meta_deletes: std::sync::atomic::AtomicBool,
    }

    impl VaultBackend for MemoryBackend {
        fn get(&self, service: &str, account: &str) -> Result<Option<String>, ImportError> {
            Ok(self
                .entries
                .lock()
                .unwrap()
                .get(&(service.to_owned(), account.to_owned()))
                .cloned())
        }

        fn set(&self, service: &str, account: &str, value: &str) -> Result<(), ImportError> {
            if service == METADATA_SERVICE
                && self
                    .fail_meta_writes
                    .load(std::sync::atomic::Ordering::SeqCst)
            {
                return Err(ImportError::SecretStore);
            }
            self.entries
                .lock()
                .unwrap()
                .insert((service.to_owned(), account.to_owned()), value.to_owned());
            Ok(())
        }

        fn delete(&self, service: &str, account: &str) -> Result<(), ImportError> {
            self.entries
                .lock()
                .unwrap()
                .remove(&(service.to_owned(), account.to_owned()));
            Ok(())
        }

        fn list_accounts(&self, service: &str) -> Result<Vec<String>, ImportError> {
            Ok(self
                .entries
                .lock()
                .unwrap()
                .keys()
                .filter(|(entry_service, _)| entry_service == service)
                .map(|(_, account)| account.clone())
                .collect())
        }

        fn apply_batch(&self, mutations: &[VaultMutation<'_>]) -> Result<(), ImportError> {
            for mutation in mutations {
                match *mutation {
                    VaultMutation::Set { service, .. }
                        if service == METADATA_SERVICE
                            && self
                                .fail_meta_writes
                                .load(std::sync::atomic::Ordering::SeqCst) =>
                    {
                        return Err(ImportError::SecretStore);
                    }
                    VaultMutation::Delete { service, .. }
                        if service == METADATA_SERVICE
                            && self
                                .fail_meta_deletes
                                .load(std::sync::atomic::Ordering::SeqCst) =>
                    {
                        return Err(ImportError::SecretStore);
                    }
                    _ => {}
                }
            }
            let mut entries = self.entries.lock().unwrap();
            for mutation in mutations {
                match *mutation {
                    VaultMutation::Set {
                        service,
                        account,
                        value,
                    } => {
                        entries.insert((service.to_owned(), account.to_owned()), value.to_owned());
                    }
                    VaultMutation::Delete { service, account } => {
                        entries.remove(&(service.to_owned(), account.to_owned()));
                    }
                }
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::MemoryBackend;
    use super::*;

    fn new_credential(origin: &str, username: &str, password: &str) -> NewCredential {
        NewCredential {
            origin: origin.into(),
            realm: None,
            username: username.into(),
            password: password.into(),
            source: "manual".into(),
            note: None,
            created_at: None,
            last_used_at: None,
        }
    }

    #[test]
    fn saves_passwords_and_metadata_as_separate_entries() {
        let vault = Vault::new(MemoryBackend::default());
        let meta = vault
            .save(new_credential("https://github.com/login", "me", "pw"), 10)
            .unwrap()
            .into_meta();
        assert_eq!(meta.origin, "https://github.com");
        assert_eq!(meta.created_at, 10);
        assert!(valid_id(&meta.id));
        let entries = vault.backend.entries.lock().unwrap().clone();
        assert_eq!(
            entries
                .get(&(PASSWORD_SERVICE.into(), meta.id.clone()))
                .unwrap(),
            "pw"
        );
        let stored_meta = entries
            .get(&(METADATA_SERVICE.into(), meta.id.clone()))
            .unwrap();
        assert!(!stored_meta.contains("\"pw\""));
        assert!(stored_meta.contains("\"createdAt\":10"));
        drop(entries);
        assert_eq!(vault.password(&meta.id).unwrap().expose(), "pw");
        assert_eq!(vault.list().unwrap(), vec![meta]);
    }

    #[test]
    fn saving_the_same_login_updates_or_leaves_it_unchanged() {
        let vault = Vault::new(MemoryBackend::default());
        let first = vault
            .save(new_credential("https://a.com", "me", "one"), 1)
            .unwrap();
        assert!(matches!(first, SaveOutcome::Created(_)));
        let same = vault
            .save(new_credential("https://a.com/x", "me", "one"), 2)
            .unwrap();
        assert!(matches!(same, SaveOutcome::Unchanged(_)));
        let changed = vault
            .save(new_credential("https://a.com", "me", "two"), 3)
            .unwrap();
        let SaveOutcome::Updated(meta) = changed else {
            panic!("expected an update")
        };
        assert_eq!(meta.id, first.meta().id);
        assert_eq!(meta.updated_at, 3);
        assert_eq!(vault.password(&meta.id).unwrap().expose(), "two");
        let mut with_note = new_credential("https://a.com", "me", "two");
        with_note.note = Some(" hi ".into());
        let SaveOutcome::Updated(noted) = vault.save(with_note, 4).unwrap() else {
            panic!("a new note updates")
        };
        assert_eq!(noted.note.as_deref(), Some("hi"));
        assert_eq!(vault.list().unwrap().len(), 1);
    }

    #[test]
    fn rejects_invalid_origins_and_empty_passwords() {
        let vault = Vault::new(MemoryBackend::default());
        assert_eq!(
            vault.save(new_credential("chrome://x", "me", "pw"), 1),
            Err(ImportError::InvalidDomain)
        );
        assert_eq!(
            vault.save(new_credential("https://a.com", "me", ""), 1),
            Err(ImportError::InvalidFormat)
        );
    }

    #[test]
    fn a_failed_metadata_write_rolls_back_the_password() {
        let vault = Vault::new(MemoryBackend::default());
        vault
            .backend
            .fail_meta_writes
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            vault.save(new_credential("https://a.com", "me", "pw"), 1),
            Err(ImportError::SecretStore)
        );
        assert!(vault.backend.entries.lock().unwrap().is_empty());
    }

    #[test]
    fn updates_patch_fields_and_refuse_collisions() {
        let vault = Vault::new(MemoryBackend::default());
        let a = vault
            .save(new_credential("https://a.com", "alice", "1"), 1)
            .unwrap()
            .into_meta();
        vault
            .save(new_credential("https://a.com", "bob", "2"), 1)
            .unwrap();
        let patched = vault
            .update(
                &a.id,
                CredentialPatch {
                    username: Some("carol".into()),
                    password: Some("3".into()),
                    note: Some("n".into()),
                },
                5,
            )
            .unwrap();
        assert_eq!(patched.username, "carol");
        assert_eq!(patched.note.as_deref(), Some("n"));
        assert_eq!(patched.updated_at, 5);
        assert_eq!(vault.password(&a.id).unwrap().expose(), "3");
        let cleared = vault
            .update(
                &a.id,
                CredentialPatch {
                    note: Some(String::new()),
                    ..Default::default()
                },
                6,
            )
            .unwrap();
        assert_eq!(cleared.note, None);
        assert_eq!(
            vault.update(
                &a.id,
                CredentialPatch {
                    username: Some("bob".into()),
                    ..Default::default()
                },
                7
            ),
            Err(ImportError::CredentialExists)
        );
        assert_eq!(
            vault.update(
                &a.id,
                CredentialPatch {
                    password: Some("".into()),
                    ..Default::default()
                },
                7
            ),
            Err(ImportError::InvalidFormat)
        );
        assert_eq!(
            vault.update(
                "00000000000000000000000000000000",
                CredentialPatch::default(),
                7
            ),
            Err(ImportError::CredentialNotFound)
        );
    }

    #[test]
    fn deletes_both_entries_and_rejects_unknown_ids() {
        let vault = Vault::new(MemoryBackend::default());
        let meta = vault
            .save(new_credential("https://a.com", "me", "pw"), 1)
            .unwrap()
            .into_meta();
        vault.delete(&meta.id).unwrap();
        assert!(vault.backend.entries.lock().unwrap().is_empty());
        assert_eq!(vault.delete(&meta.id), Err(ImportError::CredentialNotFound));
        assert_eq!(
            vault.password("../../etc"),
            Err(ImportError::CredentialNotFound)
        );
        assert_eq!(vault.get("short").unwrap(), None);
    }

    #[test]
    fn matches_by_site_and_orders_by_last_use() {
        let vault = Vault::new(MemoryBackend::default());
        let old = vault
            .save(new_credential("https://accounts.github.com", "old", "1"), 1)
            .unwrap()
            .into_meta();
        let recent = vault
            .save(new_credential("https://github.com", "recent", "2"), 1)
            .unwrap()
            .into_meta();
        vault
            .save(new_credential("https://evilgithub.com", "x", "3"), 1)
            .unwrap();
        let mut realm = new_credential("https://github.com", "basic", "4");
        realm.realm = Some("Staff".into());
        vault.save(realm, 1).unwrap();
        vault.mark_used(&recent.id, 100).unwrap();
        vault.mark_used(&old.id, 50).unwrap();
        let matches = vault.matches("https://www.github.com/login").unwrap();
        assert_eq!(
            matches
                .iter()
                .map(|meta| meta.username.as_str())
                .collect::<Vec<_>>(),
            ["recent", "old"]
        );
        assert!(vault.matches("http://github.com/login").unwrap().is_empty());
        assert!(vault.matches("not a url").unwrap().is_empty());
    }

    #[test]
    fn origin_matching_rules() {
        assert!(origin_matches_url(
            "https://github.com",
            "https://gist.github.com/x"
        ));
        assert!(origin_matches_url(
            "http://github.com",
            "https://github.com"
        ));
        assert!(!origin_matches_url(
            "https://github.com",
            "http://github.com"
        ));
        assert!(origin_matches_url(
            "http://localhost:3000",
            "http://localhost:3000/login"
        ));
        assert!(!origin_matches_url(
            "http://localhost:3000",
            "http://localhost:5173/login"
        ));
        assert!(origin_matches_url(
            "https://localhost:8443",
            "https://localhost:8443/"
        ));
        assert!(origin_matches_url(
            "https://127.0.0.1:8443",
            "http://127.0.0.1:8443/"
        ));
        assert!(!origin_matches_url("https://a.co.uk", "https://b.co.uk"));
        assert!(!origin_matches_url("https://a.com", "file:///a.com"));
        assert!(!origin_matches_url("garbage", "https://a.com"));
    }

    #[test]
    fn imports_and_tallies() {
        let vault = Vault::new(MemoryBackend::default());
        vault
            .save(new_credential("https://a.com", "me", "same"), 1)
            .unwrap();
        vault
            .save(new_credential("https://b.com", "me", "old"), 1)
            .unwrap();
        let imported = |origin: &str, password: &str| ImportedCredential {
            origin: origin.into(),
            realm: None,
            username: "me".into(),
            password: password.into(),
            created_at: Some(7),
            last_used_at: None,
            note: None,
        };
        let tally = vault.import(
            vec![
                imported("https://a.com", "same"),
                imported("https://b.com", "new"),
                imported("https://c.com", "pw"),
                imported("ftp://d.com", "pw"),
            ],
            "chrome",
            9,
        );
        assert_eq!(
            tally,
            ImportTally {
                imported: 1,
                updated: 1,
                skipped: 2,
                conflicts_skipped: 0,
                invalid: 1,
                failed: 0,
            }
        );
        let c = vault
            .list()
            .unwrap()
            .into_iter()
            .find(|meta| meta.origin == "https://c.com")
            .unwrap();
        assert_eq!(c.source, "chrome");
        assert_eq!(c.created_at, 7);
    }

    #[test]
    fn exports_chrome_csv_with_escaping() {
        let vault = Vault::new(MemoryBackend::default());
        let mut credential = new_credential("https://a.com", "me", "p,w\"x");
        credential.note = Some("line1\nline2".into());
        vault.save(credential, 1).unwrap();
        let (csv, count) = vault.export_csv().unwrap();
        assert_eq!(count, 1);
        assert_eq!(
            csv.expose(),
            "name,url,username,password,note\na.com,https://a.com,me,\"p,w\"\"x\",\"line1\nline2\"\n"
        );
        let reparsed = super::super::csv::import_csv(csv.expose().to_owned(), None).unwrap();
        assert_eq!(reparsed.credentials[0].password.expose(), "p,w\"x");
    }

    #[test]
    fn never_save_list_and_pending_classification() {
        let vault = Vault::new(MemoryBackend::default());
        let saved = vault
            .save(new_credential("https://a.com", "me", "pw"), 1)
            .unwrap()
            .into_meta();
        assert_eq!(
            vault.classify_pending("https://a.com/login", "me", &"pw".into()),
            Ok(PendingKind::Unchanged)
        );
        assert_eq!(
            vault.classify_pending("https://a.com", "me", &"new".into()),
            Ok(PendingKind::Update { id: saved.id })
        );
        assert_eq!(
            vault.classify_pending("https://a.com", "you", &"x".into()),
            Ok(PendingKind::Save)
        );
        vault.add_never_save("https://b.com/path").unwrap();
        assert!(vault.is_never_save("https://b.com").unwrap());
        assert_eq!(
            vault.classify_pending("https://b.com", "x", &"y".into()),
            Ok(PendingKind::Suppressed)
        );
        vault.remove_never_save("https://b.com").unwrap();
        assert!(!vault.is_never_save("https://b.com").unwrap());
        assert!(!vault.is_never_save("bad://").unwrap());
        assert_eq!(
            vault.classify_pending("bad://", "x", &"y".into()),
            Err(ImportError::InvalidDomain)
        );
        // The never-save list is not a credential.
        assert_eq!(vault.list().unwrap().len(), 1);
    }

    #[test]
    fn secret_store_backend_round_trips_in_memory() {
        let backend = SecretStoreBackend;
        let vault = Vault::new(backend);
        let meta = vault
            .save(new_credential("https://store-test.example", "me", "pw"), 1)
            .unwrap()
            .into_meta();
        assert_eq!(vault.password(&meta.id).unwrap().expose(), "pw");
        assert!(vault
            .list()
            .unwrap()
            .iter()
            .any(|entry| entry.id == meta.id));
        vault.delete(&meta.id).unwrap();
        assert_eq!(vault.get(&meta.id).unwrap(), None);
    }

    #[test]
    fn failed_update_and_delete_leave_no_half_committed_state_f20() {
        let vault = Vault::new(MemoryBackend::default());
        let created = vault
            .save(
                NewCredential {
                    origin: "https://example.com".into(),
                    realm: None,
                    username: "alice".into(),
                    password: SecretString::from("original-pass".to_string()),
                    source: "manual".into(),
                    note: None,
                    created_at: None,
                    last_used_at: None,
                },
                100,
            )
            .unwrap()
            .into_meta();

        vault
            .backend
            .fail_meta_writes
            .store(true, std::sync::atomic::Ordering::SeqCst);

        assert_eq!(
            vault.update(
                &created.id,
                CredentialPatch {
                    username: Some("alice-renamed".into()),
                    password: Some(SecretString::from("new-pass".to_string())),
                    note: None,
                },
                200,
            ),
            Err(ImportError::SecretStore)
        );
        assert_eq!(vault.password(&created.id).unwrap().expose(), "original-pass");
        assert_eq!(vault.list().unwrap()[0].username, "alice");

        assert_eq!(
            vault.save(
                NewCredential {
                    origin: "https://example.com".into(),
                    realm: None,
                    username: "alice".into(),
                    password: SecretString::from("imported-new-pass".to_string()),
                    source: "chrome".into(),
                    note: None,
                    created_at: None,
                    last_used_at: None,
                },
                300,
            ),
            Err(ImportError::SecretStore)
        );
        assert_eq!(vault.password(&created.id).unwrap().expose(), "original-pass");

        vault
            .backend
            .fail_meta_writes
            .store(false, std::sync::atomic::Ordering::SeqCst);
        vault
            .backend
            .fail_meta_deletes
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(vault.delete(&created.id), Err(ImportError::SecretStore));
        assert_eq!(vault.password(&created.id).unwrap().expose(), "original-pass");
        assert_eq!(vault.list().unwrap().len(), 1);
    }

    #[test]
    fn import_with_policy_preserves_conflicts_by_default_and_separates_write_failures_f6() {
        let vault = Vault::new(MemoryBackend::default());
        let saved = vault
            .save(
                NewCredential {
                    origin: "https://example.com".into(),
                    realm: None,
                    username: "alice".into(),
                    password: SecretString::from("keep-me".to_string()),
                    source: "manual".into(),
                    note: None,
                    created_at: None,
                    last_used_at: None,
                },
                100,
            )
            .unwrap()
            .into_meta();

        let tally = vault.import_with_policy(
            vec![
                ImportedCredential {
                    origin: "https://example.com".into(),
                    realm: None,
                    username: "alice".into(),
                    password: SecretString::from("different-pass".to_string()),
                    created_at: None,
                    last_used_at: None,
                    note: None,
                },
                ImportedCredential {
                    origin: "https://other.example".into(),
                    realm: None,
                    username: "bob".into(),
                    password: SecretString::from("bob-pass".to_string()),
                    created_at: None,
                    last_used_at: None,
                    note: None,
                },
            ],
            "csv",
            200,
            ImportConflictPolicy::KeepExisting,
        );
        assert_eq!(tally.imported, 1);
        assert_eq!(tally.updated, 0);
        assert_eq!(tally.conflicts_skipped, 1);
        assert_eq!(tally.failed, 0);
        assert_eq!(vault.password(&saved.id).unwrap().expose(), "keep-me");

        vault
            .backend
            .fail_meta_writes
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let fail_tally = vault.import_with_policy(
            vec![ImportedCredential {
                origin: "https://fail.example".into(),
                realm: None,
                username: "carol".into(),
                password: SecretString::from("carol-pass".to_string()),
                created_at: None,
                last_used_at: None,
                note: None,
            }],
            "csv",
            300,
            ImportConflictPolicy::KeepExisting,
        );
        assert_eq!(fail_tally.failed, 1);
        assert_eq!(fail_tally.skipped, 0);
    }

    #[test]
    fn preview_per_item_override_batch_undo_and_clear_all_work_atomically() {
        let vault = Vault::new(MemoryBackend::default());
        let kept = vault
            .save(new_credential("https://keep.example", "alice", "old-keep"), 100)
            .unwrap()
            .into_meta();
        let overwritten = vault
            .save(new_credential("https://over.example", "bob", "old-over"), 100)
            .unwrap()
            .into_meta();

        let incoming = vec![
            ImportedCredential {
                origin: "https://keep.example".into(),
                realm: None,
                username: "alice".into(),
                password: SecretString::from("new-keep".to_string()),
                created_at: None,
                last_used_at: None,
                note: None,
            },
            ImportedCredential {
                origin: "https://over.example".into(),
                realm: None,
                username: "bob".into(),
                password: SecretString::from("new-over".to_string()),
                created_at: None,
                last_used_at: None,
                note: None,
            },
            ImportedCredential {
                origin: "https://fresh.example".into(),
                realm: None,
                username: "carol".into(),
                password: SecretString::from("fresh-pass".to_string()),
                created_at: None,
                last_used_at: None,
                note: None,
            },
            ImportedCredential {
                origin: "javascript:alert(1)".into(),
                realm: None,
                username: "bad".into(),
                password: SecretString::from("x".to_string()),
                created_at: None,
                last_used_at: None,
                note: None,
            },
        ];

        let preview = vault.preview_import(&incoming).unwrap();
        assert_eq!(preview.len(), 4);
        assert_eq!(preview[0].status, ImportPreviewStatus::Conflict);
        assert_eq!(preview[1].status, ImportPreviewStatus::Conflict);
        assert_eq!(preview[2].status, ImportPreviewStatus::New);
        assert_eq!(preview[3].status, ImportPreviewStatus::Invalid);

        let mut overwrite_indices = std::collections::HashSet::new();
        overwrite_indices.insert(1);
        let skip_indices = std::collections::HashSet::new();
        let outcome = vault.import_with_overrides(
            incoming,
            "csv:chrome",
            200,
            ImportConflictPolicy::KeepExisting,
            &overwrite_indices,
            &skip_indices,
        );
        assert_eq!(outcome.tally.imported, 1);
        assert_eq!(outcome.tally.updated, 1);
        assert_eq!(outcome.tally.conflicts_skipped, 1);
        assert_eq!(outcome.tally.invalid, 1);
        assert_eq!(vault.password(&kept.id).unwrap().expose(), "old-keep");
        assert_eq!(vault.password(&overwritten.id).unwrap().expose(), "new-over");

        let batch_id = outcome.batch_id.expect("batch id recorded");
        assert_eq!(vault.list_import_batches().unwrap().len(), 1);
        let undone = vault.undo_import_batch(&batch_id).unwrap();
        assert_eq!(undone, 1);
        assert_eq!(vault.list().unwrap().len(), 2);
        assert!(vault.list_import_batches().unwrap().is_empty());

        vault.add_never_save("https://never.example").unwrap();
        let cleared = vault.clear_all().unwrap();
        assert_eq!(cleared, 2);
        assert!(vault.list().unwrap().is_empty());
        assert!(!vault.is_never_save("https://never.example").unwrap());
    }

    #[test]
    fn preview_detects_identical_and_intra_batch_duplicates_and_undo_rejects_bad_batch_ids() {
        let vault = Vault::new(MemoryBackend::default());
        vault
            .save(new_credential("https://same.example", "alice", "same-pw"), 100)
            .unwrap();
        let incoming = vec![
            ImportedCredential {
                origin: "https://same.example".into(),
                realm: None,
                username: "alice".into(),
                password: SecretString::from("same-pw".to_string()),
                created_at: None,
                last_used_at: None,
                note: None,
            },
            ImportedCredential {
                origin: "https://dup.example".into(),
                realm: None,
                username: "bob".into(),
                password: SecretString::from("pw1".to_string()),
                created_at: None,
                last_used_at: None,
                note: None,
            },
            ImportedCredential {
                origin: "https://dup.example".into(),
                realm: None,
                username: "bob".into(),
                password: SecretString::from("pw2".to_string()),
                created_at: None,
                last_used_at: None,
                note: None,
            },
        ];
        let preview = vault.preview_import(&incoming).unwrap();
        assert_eq!(preview[0].status, ImportPreviewStatus::Identical);
        assert_eq!(preview[1].status, ImportPreviewStatus::New);
        assert_eq!(preview[2].status, ImportPreviewStatus::Conflict);

        let mut skip_indices = std::collections::HashSet::new();
        skip_indices.insert(2);
        let outcome = vault.import_with_overrides(
            incoming,
            "csv",
            200,
            ImportConflictPolicy::KeepExisting,
            &std::collections::HashSet::new(),
            &skip_indices,
        );
        assert_eq!(outcome.tally.imported, 1);
        assert_eq!(outcome.tally.skipped, 2);

        // Invalid and missing batch IDs fail cleanly
        assert_eq!(
            vault.undo_import_batch("not-a-hex-id"),
            Err(ImportError::CredentialNotFound)
        );
        assert_eq!(
            vault.undo_import_batch("00000000000000000000000000000000"),
            Err(ImportError::CredentialNotFound)
        );

        // Metadata write failure rolls back the individual credential write cleanly
        vault
            .backend
            .fail_meta_writes
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let fail_outcome = vault.import_with_overrides(
            vec![ImportedCredential {
                origin: "https://rollback.example".into(),
                realm: None,
                username: "dan".into(),
                password: SecretString::from("pw-rollback".to_string()),
                created_at: None,
                last_used_at: None,
                note: None,
            }],
            "csv",
            300,
            ImportConflictPolicy::KeepExisting,
            &std::collections::HashSet::new(),
            &std::collections::HashSet::new(),
        );
        assert_eq!(fail_outcome.tally.failed, 1);
        assert!(fail_outcome.batch_id.is_none());
        assert_eq!(vault.list().unwrap().len(), 2);
    }
}
