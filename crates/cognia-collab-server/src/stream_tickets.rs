//! Single-use tickets that open a live stream or move one attachment's bytes.
//!
//! Shared chat, Canvas and the workspace feed each let a caller trade an
//! authenticated HTTP request for a short-lived ticket, then open a WebSocket
//! with it: a browser cannot set headers on that handshake. A ticket is spent
//! on the request *after* the one that minted it, and nothing says the two
//! reach the same server, so tickets live in a [`TicketStore`] every server
//! shares (`stream_tickets`, migration 0044).
//!
//! [`TicketBook`] is one stream's view of that store: its value prefix, its
//! bound and its own ticket type.

use std::collections::HashMap;
use std::marker::PhantomData;
use std::sync::Arc;

use async_trait::async_trait;
use parking_lot::RwLock;
use serde::{de::DeserializeOwned, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::store::{PgStore, StoreError};

/// Who a ticket was minted for and what it opens: everything a revocation can
/// ask about. The rest is the stream's own business.
#[derive(Debug, Clone, Copy)]
pub struct TicketHolder<'a> {
    pub org_id: &'a str,
    pub user_id: &'a str,
    pub workspace_id: Option<&'a str>,
    pub session_id: Option<&'a str>,
}

pub trait StreamTicket: Serialize + DeserializeOwned {
    fn holder(&self) -> TicketHolder<'_>;
    fn expires_at(&self) -> i64;
}

/// A ticket as a store keeps it.
#[derive(Debug, Clone)]
pub struct StoredTicket {
    /// SHA-256 of the value the caller holds.
    pub value_hash: String,
    /// The book it belongs to: its value prefix.
    pub kind: &'static str,
    pub org_id: String,
    pub user_id: String,
    pub workspace_id: Option<String>,
    pub session_id: Option<String>,
    pub body: serde_json::Value,
    pub expires_at: i64,
}

/// What redeeming a ticket hands over.
#[derive(Debug, Clone)]
pub struct TakenTicket {
    pub body: serde_json::Value,
    pub expires_at: i64,
}

/// Which unredeemed tickets of one organization to drop.
#[derive(Debug, Clone, Copy)]
pub enum Revocation<'a> {
    /// Somebody's tickets, in one workspace or in all of them.
    Member { user_id: &'a str, workspace_id: Option<&'a str> },
    /// Somebody's tickets for these conversations.
    SessionMember { user_id: &'a str, session_ids: &'a [String] },
    /// Everybody's tickets for one conversation.
    Session { session_id: &'a str },
}

impl Revocation<'_> {
    fn covers(&self, ticket: &StoredTicket) -> bool {
        match self {
            Self::Member { user_id, workspace_id } => {
                ticket.user_id == *user_id
                    && workspace_id.is_none_or(|workspace| ticket.workspace_id.as_deref() == Some(workspace))
            }
            Self::SessionMember { user_id, session_ids } => {
                ticket.user_id == *user_id
                    && ticket.session_id.as_ref().is_some_and(|session| session_ids.contains(session))
            }
            Self::Session { session_id } => ticket.session_id.as_deref() == Some(*session_id),
        }
    }
}

#[async_trait]
pub trait TicketStore: Send + Sync {
    /// Keep `ticket` unless its organization already holds `capacity` live
    /// ones of its kind. `false` means it was not kept.
    async fn put_ticket(&self, ticket: StoredTicket, capacity: usize, now: i64) -> Result<bool, StoreError>;
    /// Remove a ticket of `org_id` and hand it over, expired or not. Of any
    /// number of callers holding the same value, one receives it.
    async fn take_ticket(&self, org_id: &str, kind: &str, value_hash: &str) -> Result<Option<TakenTicket>, StoreError>;
    async fn revoke_tickets(&self, org_id: &str, kinds: &[&str], which: Revocation<'_>) -> Result<(), StoreError>;
    /// Drop what expired before it was redeemed, in every organization.
    async fn drop_expired_tickets(&self, now: i64) -> Result<u64, StoreError>;
}

/// The single-process store: tests and embedders without a database.
#[derive(Default)]
pub struct InMemoryTicketStore {
    tickets: RwLock<HashMap<String, StoredTicket>>,
}

#[async_trait]
impl TicketStore for InMemoryTicketStore {
    async fn put_ticket(&self, ticket: StoredTicket, capacity: usize, now: i64) -> Result<bool, StoreError> {
        let mut tickets = self.tickets.write();
        tickets.retain(|_, held| held.expires_at > now);
        let held = tickets
            .values()
            .filter(|held| held.org_id == ticket.org_id && held.kind == ticket.kind)
            .count();
        if held >= capacity {
            return Ok(false);
        }
        tickets.insert(ticket.value_hash.clone(), ticket);
        Ok(true)
    }

    async fn take_ticket(&self, org_id: &str, kind: &str, value_hash: &str) -> Result<Option<TakenTicket>, StoreError> {
        let mut tickets = self.tickets.write();
        if !tickets.get(value_hash).is_some_and(|held| held.org_id == org_id && held.kind == kind) {
            return Ok(None);
        }
        Ok(tickets.remove(value_hash).map(|held| TakenTicket { body: held.body, expires_at: held.expires_at }))
    }

    async fn revoke_tickets(&self, org_id: &str, kinds: &[&str], which: Revocation<'_>) -> Result<(), StoreError> {
        self.tickets
            .write()
            .retain(|_, held| held.org_id != org_id || !kinds.contains(&held.kind) || !which.covers(held));
        Ok(())
    }

    async fn drop_expired_tickets(&self, now: i64) -> Result<u64, StoreError> {
        let mut tickets = self.tickets.write();
        let before = tickets.len();
        tickets.retain(|_, held| held.expires_at > now);
        Ok((before - tickets.len()) as u64)
    }
}

fn db(error: tokio_postgres::Error) -> StoreError {
    StoreError::Database(error.to_string())
}

/// Expired rows one statement deletes, so a sweep never holds many locks.
const SWEEP_BATCH: i64 = 1_000;

#[async_trait]
impl TicketStore for PgStore {
    async fn put_ticket(&self, ticket: StoredTicket, capacity: usize, now: i64) -> Result<bool, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &ticket.org_id).await?;
        let capacity = i64::try_from(capacity).unwrap_or(i64::MAX);
        let kept = tx
            .execute(
                "INSERT INTO stream_tickets (value_hash, org_id, kind, user_id, workspace_id, session_id, body, expires_at) \
                 SELECT $1, $2, $3, $4, $5, $6, $7, $8 WHERE (SELECT COUNT(*) FROM \
                   (SELECT 1 FROM stream_tickets WHERE org_id = $2 AND kind = $3 AND expires_at > $9 LIMIT $10) held) < $10",
                &[
                    &ticket.value_hash, &ticket.org_id, &ticket.kind, &ticket.user_id, &ticket.workspace_id,
                    &ticket.session_id, &ticket.body, &ticket.expires_at, &now, &capacity,
                ],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(kept == 1)
    }

    async fn take_ticket(&self, org_id: &str, kind: &str, value_hash: &str) -> Result<Option<TakenTicket>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                "DELETE FROM stream_tickets WHERE value_hash = $1 AND org_id = $2 AND kind = $3 \
                 RETURNING body, expires_at",
                &[&value_hash, &org_id, &kind],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(row.map(|row| TakenTicket { body: row.get(0), expires_at: row.get(1) }))
    }

    async fn revoke_tickets(&self, org_id: &str, kinds: &[&str], which: Revocation<'_>) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let (user_id, workspace_id, session_ids): (Option<&str>, Option<&str>, Option<Vec<&str>>) = match which {
            Revocation::Member { user_id, workspace_id } => (Some(user_id), workspace_id, None),
            Revocation::SessionMember { user_id, session_ids } => {
                (Some(user_id), None, Some(session_ids.iter().map(String::as_str).collect()))
            }
            Revocation::Session { session_id } => (None, None, Some(vec![session_id])),
        };
        tx.execute(
            "DELETE FROM stream_tickets WHERE org_id = $1 AND kind = ANY($2) \
               AND ($3::text IS NULL OR user_id = $3) \
               AND ($4::text IS NULL OR workspace_id = $4) \
               AND ($5::text[] IS NULL OR session_id = ANY($5))",
            &[&org_id, &kinds, &user_id, &workspace_id, &session_ids],
        )
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)
    }

    async fn drop_expired_tickets(&self, now: i64) -> Result<u64, StoreError> {
        let mut dropped = 0;
        loop {
            let mut client = self.client().await?;
            let tx = self.settings_scoped(&mut client, &[("app.stream_ticket_sweep", "expired")]).await?;
            // Several servers may sweep at once; each takes rows the others
            // have not.
            let removed = tx
                .execute(
                    "DELETE FROM stream_tickets WHERE value_hash IN (SELECT value_hash FROM stream_tickets \
                       WHERE expires_at <= $1 LIMIT $2 FOR UPDATE SKIP LOCKED)",
                    &[&now, &SWEEP_BATCH],
                )
                .await
                .map_err(db)?;
            tx.commit().await.map_err(db)?;
            dropped += removed;
            if removed < SWEEP_BATCH as u64 {
                return Ok(dropped);
            }
        }
    }
}

/// How often tickets nobody redeemed are dropped.
const SWEEP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(300);

/// Run the sweeper for as long as the server runs.
pub fn spawn_sweeper(store: Arc<dyn TicketStore>, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(SWEEP_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            if let Err(error) = store.drop_expired_tickets(now()).await {
                tracing::warn!(%error, "expired stream tickets were not dropped; retrying next interval");
            }
        }
    })
}

#[derive(Debug, thiserror::Error)]
pub enum TicketError {
    /// A caller keeps minting tickets it never redeems.
    #[error("too many pending tickets")]
    Capacity,
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// One stream's tickets, under one value prefix (`st_`, `ct_`, `ft_`).
pub struct TicketBook<T> {
    prefix: &'static str,
    capacity: usize,
    store: Arc<dyn TicketStore>,
    ticket: PhantomData<fn() -> T>,
}

fn value_hash(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

impl<T: StreamTicket> TicketBook<T> {
    /// `capacity` bounds the live tickets one organization may hold.
    pub fn new(prefix: &'static str, capacity: usize, store: Arc<dyn TicketStore>) -> Self {
        Self { prefix, capacity, store, ticket: PhantomData }
    }

    /// Mint a ticket at `now`.
    pub async fn issue(&self, ticket: &T, now: i64) -> Result<String, TicketError> {
        let value = format!("{}{}", self.prefix, Uuid::new_v4().simple());
        let holder = ticket.holder();
        let stored = StoredTicket {
            value_hash: value_hash(&value),
            kind: self.prefix,
            org_id: holder.org_id.to_owned(),
            user_id: holder.user_id.to_owned(),
            workspace_id: holder.workspace_id.map(str::to_owned),
            session_id: holder.session_id.map(str::to_owned),
            body: serde_json::to_value(ticket).map_err(|error| StoreError::Corrupt(error.to_string()))?,
            expires_at: ticket.expires_at(),
        };
        if self.store.put_ticket(stored, self.capacity, now).await? { Ok(value) } else { Err(TicketError::Capacity) }
    }

    /// Redeem a ticket of `org_id`. It is gone whether or not it was still
    /// valid, so a leaked one cannot be replayed even by the person it was
    /// minted for.
    pub async fn consume(&self, org_id: &str, value: &str, now: i64) -> Result<Option<T>, StoreError> {
        let Some(held) = self.store.take_ticket(org_id, self.prefix, &value_hash(value)).await? else {
            return Ok(None);
        };
        if held.expires_at <= now {
            return Ok(None);
        }
        serde_json::from_value(held.body).map(Some).map_err(|error| StoreError::Corrupt(error.to_string()))
    }

    /// Withdraw one ticket unredeemed, e.g. when the write it was minted for
    /// failed after the ticket had been issued.
    pub async fn discard(&self, org_id: &str, value: &str) {
        if let Err(error) = self.store.take_ticket(org_id, self.prefix, &value_hash(value)).await {
            tracing::warn!(%error, "an unused ticket was not withdrawn; it expires on its own");
        }
    }

    pub fn kind(&self) -> &'static str {
        self.prefix
    }
}

/// Drop the tickets of somebody who lost access, so an unredeemed one cannot
/// outlive what it proved. Opening a stream asks for standing again, so a
/// failure here only leaves a ticket that will be refused.
pub(crate) async fn revoke(store: &dyn TicketStore, org_id: &str, kinds: &[&str], which: Revocation<'_>) {
    if let Err(error) = store.revoke_tickets(org_id, kinds, which).await {
        tracing::warn!(%error, org = %org_id, "stream tickets were not revoked; they expire on their own");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
    struct Ticket {
        org: String,
        user: String,
        workspace: Option<String>,
        session: Option<String>,
        expires_at: i64,
    }

    impl StreamTicket for Ticket {
        fn holder(&self) -> TicketHolder<'_> {
            TicketHolder {
                org_id: &self.org,
                user_id: &self.user,
                workspace_id: self.workspace.as_deref(),
                session_id: self.session.as_deref(),
            }
        }
        fn expires_at(&self) -> i64 {
            self.expires_at
        }
    }

    fn ticket(org: &str, user: &str, expires_at: i64) -> Ticket {
        Ticket { org: org.into(), user: user.into(), workspace: None, session: None, expires_at }
    }

    fn book(capacity: usize, store: &Arc<InMemoryTicketStore>) -> TicketBook<Ticket> {
        TicketBook::new("ft_", capacity, store.clone())
    }

    #[tokio::test]
    async fn a_ticket_minted_on_one_server_is_redeemed_once_on_any_of_them() {
        let store = Arc::new(InMemoryTicketStore::default());
        let (first, second) = (book(8, &store), book(8, &store));
        let value = first.issue(&ticket("org", "a", 100), 0).await.unwrap();
        assert!(value.starts_with("ft_"));
        assert_eq!(second.consume("org", &value, 10).await.unwrap(), Some(ticket("org", "a", 100)));
        assert_eq!(first.consume("org", &value, 10).await.unwrap(), None, "a redeemed ticket is gone everywhere");
    }

    #[tokio::test]
    async fn the_store_never_holds_a_usable_value() {
        let store = Arc::new(InMemoryTicketStore::default());
        let value = book(8, &store).issue(&ticket("org", "a", 100), 0).await.unwrap();
        let held = store.tickets.read().values().next().unwrap().clone();
        assert_ne!(held.value_hash, value);
        assert!(!held.body.to_string().contains(&value));
        assert_eq!(book(8, &store).consume("org", &held.value_hash, 1).await.unwrap(), None);
    }

    #[tokio::test]
    async fn an_expired_ticket_is_refused_and_spent() {
        let store = Arc::new(InMemoryTicketStore::default());
        let value = book(8, &store).issue(&ticket("org", "a", 100), 0).await.unwrap();
        assert_eq!(book(8, &store).consume("org", &value, 100).await.unwrap(), None);
        assert!(store.tickets.read().is_empty());
    }

    #[tokio::test]
    async fn a_ticket_opens_only_its_own_organization_and_kind_of_stream() {
        let store = Arc::new(InMemoryTicketStore::default());
        let value = book(8, &store).issue(&ticket("org", "a", 100), 0).await.unwrap();
        let other: TicketBook<Ticket> = TicketBook::new("st_", 8, store.clone());
        assert_eq!(other.consume("org", &value, 1).await.unwrap(), None);
        assert_eq!(book(8, &store).consume("elsewhere", &value, 1).await.unwrap(), None);
        assert!(book(8, &store).consume("org", &value, 1).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn the_bound_counts_live_tickets_of_one_organization() {
        let store = Arc::new(InMemoryTicketStore::default());
        let book = book(1, &store);
        book.issue(&ticket("org", "a", 10), 0).await.unwrap();
        assert!(matches!(book.issue(&ticket("org", "b", 100), 5).await, Err(TicketError::Capacity)));
        assert!(book.issue(&ticket("other", "b", 100), 5).await.is_ok(), "one organization does not fill another's");
        assert!(book.issue(&ticket("org", "b", 100), 10).await.is_ok(), "an expired ticket no longer counts");
    }

    #[tokio::test]
    async fn revoking_drops_exactly_what_it_names() {
        let store = Arc::new(InMemoryTicketStore::default());
        let book = book(8, &store);
        let scoped = |user: &str, workspace: &str, session: &str| Ticket {
            workspace: Some(workspace.into()),
            session: Some(session.into()),
            ..ticket("org", user, 100)
        };
        for (which, gone) in [
            (Revocation::Member { user_id: "a", workspace_id: None }, [true, true, false]),
            (Revocation::Member { user_id: "a", workspace_id: Some("w1") }, [true, false, false]),
            (Revocation::SessionMember { user_id: "a", session_ids: &["s2".into()] }, [false, true, false]),
            (Revocation::Session { session_id: "s1" }, [true, false, true]),
        ] {
            let mut values = Vec::new();
            for held in [scoped("a", "w1", "s1"), scoped("a", "w2", "s2"), scoped("b", "w1", "s1")] {
                values.push(book.issue(&held, 0).await.unwrap());
            }
            revoke(store.as_ref(), "elsewhere", &["ft_"], which).await;
            revoke(store.as_ref(), "org", &["st_"], which).await;
            assert_eq!(store.tickets.read().len(), 3, "another organization and another stream are left alone");
            revoke(store.as_ref(), "org", &["ft_"], which).await;
            for (value, gone) in values.iter().zip(gone) {
                assert_eq!(book.consume("org", value, 1).await.unwrap().is_none(), gone, "{which:?}");
            }
        }
    }

    #[tokio::test]
    async fn a_discarded_ticket_cannot_be_redeemed() {
        let store = Arc::new(InMemoryTicketStore::default());
        let book = book(8, &store);
        let value = book.issue(&ticket("org", "a", 100), 0).await.unwrap();
        book.discard("org", &value).await;
        assert_eq!(book.consume("org", &value, 1).await.unwrap(), None);
    }

    #[tokio::test]
    async fn a_sweep_drops_only_expired_tickets() {
        let store = Arc::new(InMemoryTicketStore::default());
        let book = book(8, &store);
        book.issue(&ticket("org", "a", 10), 0).await.unwrap();
        let live = book.issue(&ticket("org", "b", 100), 0).await.unwrap();
        assert_eq!(store.drop_expired_tickets(50).await.unwrap(), 1);
        assert!(book.consume("org", &live, 50).await.unwrap().is_some());
    }
}
