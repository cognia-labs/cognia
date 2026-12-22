//! Per-session terminal grants (ADR-0274).
//!
//! `terminal.open` lets a paired device reach every hosted terminal. A row
//! here lets it reach exactly one, for a bounded time, and only to watch
//! unless the owner said otherwise. The terminal adapters
//! (`cognia_companion::ws_terminal`) read these and filter the wire by them.
//!
//! A row exists only while the grant does: revoking or lapsing deletes it, and
//! the audit log keeps the history. Session ids are never reused, so a kept
//! row could authorize nothing.

use rusqlite::{params, OptionalExtension, TransactionBehavior};

use crate::security_store::{
    insert_audit, is_browser_device, SecurityStore, SecurityStoreError, OWNER_PREDICATE_SQL,
};

/// The longest one grant may run. Longer access to a terminal is the
/// device-wide `terminal.open` grant, which says so.
pub const MAX_TERMINAL_SESSION_GRANT_LIFETIME_SECS: i64 = 7 * 24 * 60 * 60;

/// What a grant lets the device do with the session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalSessionMode {
    /// Watch the output.
    View,
    /// Also type, resize and contend for the controller lease.
    Control,
}

impl TerminalSessionMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::View => "view",
            Self::Control => "control",
        }
    }

    /// `None` for anything else, a stored value included: an unknown mode
    /// grants nothing.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "view" => Some(Self::View),
            "control" => Some(Self::Control),
            _ => None,
        }
    }
}

/// One live grant.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionGrant {
    pub device_id: String,
    pub session_id: String,
    pub mode: TerminalSessionMode,
    /// Unix seconds.
    pub created_at: i64,
    /// Unix seconds. Never absent: a session grant always ends.
    pub expires_at: i64,
}

fn target(device_id: &str, session_id: &str) -> String {
    format!("{device_id}:{session_id}")
}

impl SecurityStore {
    /// Let `device_id` reach the hosted terminal `session_id` until
    /// `expires_at`. Granting again replaces the mode and the expiry.
    ///
    /// A restricted device (ADR-0245) qualifies: this is not a Host-level
    /// capability. A browser extension never does; its class has no terminal.
    #[allow(clippy::too_many_arguments)]
    pub fn grant_terminal_session(
        &self,
        tenant_id: &str,
        device_id: &str,
        session_id: &str,
        mode: TerminalSessionMode,
        expires_at: i64,
        actor_id: &str,
        now: i64,
    ) -> Result<TerminalSessionGrant, SecurityStoreError> {
        let session_id = uuid::Uuid::parse_str(session_id.trim())
            .ok()
            .filter(|id| !id.is_nil())
            .ok_or(SecurityStoreError::InvalidCapabilities)?
            .to_string();
        if expires_at <= now || expires_at - now > MAX_TERMINAL_SESSION_GRANT_LIFETIME_SECS {
            return Err(SecurityStoreError::InvalidTerminalGrantExpiry);
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let active: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM devices WHERE tenant_id = ?1 AND id = ?2 AND status = 'active'",
                params![tenant_id, device_id],
                |row| row.get(0),
            )
            .optional()?;
        if active.is_none() {
            return Err(SecurityStoreError::DeviceUnavailable);
        }
        if is_browser_device(&tx, tenant_id, device_id)? {
            return Err(SecurityStoreError::CapabilityOutsideDeviceClass);
        }
        tx.execute(
            "INSERT INTO terminal_session_grants
             (tenant_id, device_id, session_id, mode, created_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(tenant_id, device_id, session_id)
             DO UPDATE SET mode = excluded.mode, created_at = excluded.created_at,
                           expires_at = excluded.expires_at",
            params![
                tenant_id,
                device_id,
                session_id,
                mode.as_str(),
                now,
                expires_at
            ],
        )?;
        insert_audit(
            &tx,
            tenant_id,
            actor_id,
            "terminal_session_grant.granted",
            &format!("{}:{}", target(device_id, &session_id), mode.as_str()),
            now,
        )?;
        tx.commit()?;
        Ok(TerminalSessionGrant {
            device_id: device_id.to_string(),
            session_id,
            mode,
            created_at: now,
            expires_at,
        })
    }

    /// End one grant. Answers whether there was one.
    pub fn revoke_terminal_session(
        &self,
        tenant_id: &str,
        device_id: &str,
        session_id: &str,
        actor_id: &str,
        now: i64,
    ) -> Result<bool, SecurityStoreError> {
        let session_id = session_id.trim().to_ascii_lowercase();
        let mut conn = self.conn.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ended = tx.execute(
            "DELETE FROM terminal_session_grants
             WHERE tenant_id = ?1 AND device_id = ?2 AND session_id = ?3",
            params![tenant_id, device_id, session_id],
        )? > 0;
        if ended {
            insert_audit(
                &tx,
                tenant_id,
                actor_id,
                "terminal_session_grant.revoked",
                &target(device_id, &session_id),
                now,
            )?;
        }
        tx.commit()?;
        Ok(ended)
    }

    /// The live grants on one session, for the share dialog.
    pub fn list_terminal_session_grants(
        &self,
        tenant_id: &str,
        session_id: &str,
        now: i64,
    ) -> Result<Vec<TerminalSessionGrant>, SecurityStoreError> {
        self.query_terminal_grants(
            "SELECT device_id, session_id, mode, created_at, expires_at
             FROM terminal_session_grants
             WHERE tenant_id = ?1 AND session_id = ?2 AND expires_at > ?3
             ORDER BY device_id",
            tenant_id,
            &session_id.trim().to_ascii_lowercase(),
            now,
        )
    }

    /// The sessions `device_id` may reach right now. Empty for a device that
    /// is not active, or that belongs to somebody other than the person signed
    /// in here (the rule [`SecurityStore::has_capability`] applies), so
    /// neither needs a write here.
    pub fn live_terminal_session_grants(
        &self,
        tenant_id: &str,
        device_id: &str,
        now: i64,
    ) -> Result<Vec<TerminalSessionGrant>, SecurityStoreError> {
        self.query_terminal_grants(
            &format!(
                "SELECT g.device_id, g.session_id, g.mode, g.created_at, g.expires_at
                 FROM terminal_session_grants g
                 JOIN devices d ON d.tenant_id = g.tenant_id AND d.id = g.device_id
                 LEFT JOIN host_bindings h ON h.tenant_id = g.tenant_id
                 WHERE g.tenant_id = ?1 AND g.device_id = ?2 AND g.expires_at > ?3
                   AND d.status = 'active' AND {OWNER_PREDICATE_SQL}
                 ORDER BY g.session_id"
            ),
            tenant_id,
            device_id,
            now,
        )
    }

    fn query_terminal_grants(
        &self,
        sql: &str,
        tenant_id: &str,
        subject: &str,
        now: i64,
    ) -> Result<Vec<TerminalSessionGrant>, SecurityStoreError> {
        let conn = self.conn.lock();
        let mut statement = conn.prepare(sql)?;
        let rows = statement.query_map(params![tenant_id, subject, now], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })?;
        let mut grants = Vec::new();
        for row in rows {
            let (device_id, session_id, mode, created_at, expires_at) = row?;
            if let Some(mode) = TerminalSessionMode::parse(&mode) {
                grants.push(TerminalSessionGrant {
                    device_id,
                    session_id,
                    mode,
                    created_at,
                    expires_at,
                });
            }
        }
        Ok(grants)
    }

    /// Delete and audit every grant whose time has passed. The reads above
    /// already ignore them; this keeps the table to what is live.
    pub fn expire_terminal_session_grants(&self, now: i64) -> Result<usize, SecurityStoreError> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let lapsed: Vec<(String, String, String)> = {
            let mut statement = tx.prepare(
                "DELETE FROM terminal_session_grants WHERE expires_at <= ?1
                 RETURNING tenant_id, device_id, session_id",
            )?;
            let rows = statement.query_map(params![now], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?;
            rows.collect::<Result<_, _>>()?
        };
        for (tenant_id, device_id, session_id) in &lapsed {
            insert_audit(
                &tx,
                tenant_id,
                "security-store",
                "terminal_session_grant.expired",
                &target(device_id, session_id),
                now,
            )?;
        }
        tx.commit()?;
        Ok(lapsed.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TENANT: &str = "tenant-a";
    const NOW: i64 = 1_800_000_000;
    const SESSION: &str = "6f1c3a52-0f9b-4b53-9d0e-3f1f7a6f2b11";
    const OTHER: &str = "0a4d7c1e-93f1-4a7a-8f0d-55f0b6a0c922";

    fn store() -> std::sync::Arc<SecurityStore> {
        let store = SecurityStore::in_memory().expect("store");
        let conn = store.conn.lock();
        conn.execute(
            "INSERT OR IGNORE INTO tenants (id, name, created_at) VALUES (?1, ?1, 1)",
            [TENANT],
        )
        .ok();
        for (id, role, status, restricted) in [
            ("phone", "owner", "active", 0),
            ("guest", "member", "active", 1),
            ("paused", "member", "suspended", 0),
        ] {
            conn.execute(
                "INSERT INTO devices
                 (id, tenant_id, display_name, role, status, restricted, created_at, updated_at)
                 VALUES (?1, ?2, ?1, ?3, ?4, ?5, 1, 1)",
                params![id, TENANT, role, status, restricted],
            )
            .expect("device");
        }
        drop(conn);
        store
    }

    fn grant(
        store: &SecurityStore,
        device: &str,
        session: &str,
        mode: TerminalSessionMode,
        expires_at: i64,
    ) -> Result<TerminalSessionGrant, SecurityStoreError> {
        store.grant_terminal_session(TENANT, device, session, mode, expires_at, "owner", NOW)
    }

    fn audits(store: &SecurityStore, action: &str) -> i64 {
        store
            .conn
            .lock()
            .query_row(
                "SELECT COUNT(*) FROM audit_events WHERE action = ?1",
                [action],
                |row| row.get(0),
            )
            .unwrap()
    }

    #[test]
    fn a_grant_names_one_session_and_lapses_on_its_own() {
        let store = store();
        let made = grant(
            &store,
            "guest",
            SESSION,
            TerminalSessionMode::View,
            NOW + 60,
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(&made).unwrap(),
            serde_json::json!({
                "deviceId": "guest", "sessionId": SESSION, "mode": "view",
                "createdAt": NOW, "expiresAt": NOW + 60,
            })
        );
        let live = |now| {
            store
                .live_terminal_session_grants(TENANT, "guest", now)
                .unwrap()
        };
        assert_eq!(live(NOW + 59), vec![made]);
        assert!(live(NOW + 60).is_empty(), "lapsed before any sweep ran");
        assert!(store
            .list_terminal_session_grants(TENANT, OTHER, NOW)
            .unwrap()
            .is_empty());

        assert_eq!(store.expire_terminal_session_grants(NOW + 59).unwrap(), 0);
        assert_eq!(store.expire_terminal_session_grants(NOW + 60).unwrap(), 1);
        assert_eq!(store.expire_terminal_session_grants(NOW + 60).unwrap(), 0);
        assert_eq!(audits(&store, "terminal_session_grant.expired"), 1);
    }

    #[test]
    fn granting_again_replaces_the_mode_and_revoking_ends_it() {
        let store = store();
        grant(
            &store,
            "phone",
            SESSION,
            TerminalSessionMode::Control,
            NOW + 60,
        )
        .unwrap();
        grant(
            &store,
            "phone",
            SESSION,
            TerminalSessionMode::View,
            NOW + 90,
        )
        .unwrap();
        let listed = store
            .list_terminal_session_grants(TENANT, SESSION, NOW)
            .unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].mode, TerminalSessionMode::View);
        assert_eq!(listed[0].expires_at, NOW + 90);

        let revoke = || {
            store
                .revoke_terminal_session(TENANT, "phone", &SESSION.to_uppercase(), "owner", NOW)
                .unwrap()
        };
        assert!(revoke());
        assert!(!revoke());
        assert_eq!(audits(&store, "terminal_session_grant.revoked"), 1);
        assert!(store
            .live_terminal_session_grants(TENANT, "phone", NOW)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_grant_must_end_name_a_session_and_go_to_an_active_non_browser_device() {
        let store = store();
        for bad in [
            NOW,
            NOW - 1,
            NOW + MAX_TERMINAL_SESSION_GRANT_LIFETIME_SECS + 1,
        ] {
            assert!(matches!(
                grant(&store, "phone", SESSION, TerminalSessionMode::View, bad),
                Err(SecurityStoreError::InvalidTerminalGrantExpiry)
            ));
        }
        for bad in ["", "*", "00000000-0000-0000-0000-000000000000"] {
            assert!(matches!(
                grant(&store, "phone", bad, TerminalSessionMode::View, NOW + 60),
                Err(SecurityStoreError::InvalidCapabilities)
            ));
        }
        for gone in ["paused", "nobody"] {
            assert!(matches!(
                grant(&store, gone, SESSION, TerminalSessionMode::View, NOW + 60),
                Err(SecurityStoreError::DeviceUnavailable)
            ));
        }
    }

    #[test]
    fn a_device_that_stops_being_active_reaches_nothing() {
        let store = store();
        grant(
            &store,
            "phone",
            SESSION,
            TerminalSessionMode::Control,
            NOW + 60,
        )
        .unwrap();
        store
            .conn
            .lock()
            .execute(
                "UPDATE devices SET status = 'suspended' WHERE id = 'phone'",
                [],
            )
            .unwrap();
        assert!(store
            .live_terminal_session_grants(TENANT, "phone", NOW)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_share_does_not_outlive_the_person_it_was_made_under() {
        let store = store();
        grant(
            &store,
            "phone",
            SESSION,
            TerminalSessionMode::View,
            NOW + 60,
        )
        .unwrap();
        let reaches = |host_person: &str| {
            let conn = store.conn.lock();
            conn.execute(
                "UPDATE devices SET user_id = 'usr_a' WHERE id = 'phone'",
                [],
            )
            .unwrap();
            conn.execute("DELETE FROM host_bindings", []).unwrap();
            conn.execute(
                "INSERT INTO host_bindings (local_account_namespace, tenant_id, user_id, bound_at, updated_at)
                 VALUES ('acct', ?1, ?2, 1, 1)",
                params![TENANT, host_person],
            )
            .unwrap();
            drop(conn);
            !store
                .live_terminal_session_grants(TENANT, "phone", NOW)
                .unwrap()
                .is_empty()
        };
        assert!(reaches("usr_a"));
        assert!(!reaches("usr_b"));
    }

    #[test]
    fn an_unknown_stored_mode_grants_nothing() {
        let store = store();
        grant(
            &store,
            "phone",
            SESSION,
            TerminalSessionMode::View,
            NOW + 60,
        )
        .unwrap();
        store
            .conn
            .lock()
            .execute_batch(
                "PRAGMA ignore_check_constraints = ON;
                 UPDATE terminal_session_grants SET mode = 'root';",
            )
            .unwrap();
        assert!(store
            .live_terminal_session_grants(TENANT, "phone", NOW)
            .unwrap()
            .is_empty());
    }
}
