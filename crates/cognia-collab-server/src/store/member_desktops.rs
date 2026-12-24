//! The ledger of member desktops (ADR-0276), as their Host reads and writes it.
//!
//! The Host decides what a desktop is doing. This side holds it to what must
//! not depend on one Host's memory: an offer is confirmed by its owner and
//! spent once, a member has one desktop, a Host has a bounded number, and an
//! allocation moves only from the state the writer believes it is in.

use serde::Deserialize;
use serde_json::{json, Value};
use tokio_postgres::error::SqlState;

use super::execution::{claim_partition, member_under_fence};
use super::{PgStore, StoreError};

/// Desktops a Host may hold at once, whatever their state, unless it was set up
/// for another number (ADR-0276 §8).
const DEFAULT_PER_HOST: u32 = 2;
/// An offer is good for five minutes. The Host's clock may be a little ahead.
const MAX_OFFER_MS: i64 = 6 * 60 * 1000;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Request {
    /// Keep a quote the Host made, until its owner confirms it.
    Offer {
        device_id: String,
        provider_config_id: String,
        quote: Value,
    },
    /// The owner agrees, from the device the quote was shown on.
    Confirm { offer: Offer },
    /// A confirmed offer that has not been spent.
    Approved {
        offer: Offer,
        authorization_id: String,
    },
    /// Spend a confirmed offer on `allocation`.
    Reserve {
        offer: Offer,
        authorization_id: String,
        /// How many the Host is set up for. Its machine is its own to fill.
        host_limit: Option<u32>,
        allocation: Value,
    },
    /// Write `allocation` if it is still in state `prior`.
    Persist { prior: String, allocation: Value },
    /// Everything this Host has not settled.
    List,
    /// Whose the disks on this Host are now. Only this side knows who left.
    Disks { disks: Vec<Disk> },
    /// `actor` wants a disk destroyed for good. The answer is the permission,
    /// and it is on record before anything is deleted.
    Discard { actor_id: String, disk: Disk },
}

/// The disk of one membership: a person who comes back gets another one.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Disk {
    owner_id: String,
    data_generation: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Offer {
    owner_id: String,
    device_id: String,
    provider_config_id: String,
    quote_id: String,
}

/// The parts of an allocation this side checks or constrains.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Allocation {
    allocation_id: String,
    org_id: String,
    owner_id: String,
    host_id: String,
    provider_account_ref: String,
    provider_instance_id: Option<String>,
    template_digest: String,
    data_generation: i64,
    state: String,
    quote_id: String,
    deadline_ms: i64,
    reserved_cents: i64,
    currency: String,
    settlement: String,
    destroy_receipt: Option<String>,
    usage: Option<Value>,
}

fn conflict(code: &str) -> StoreError {
    StoreError::Conflict(json!({ "code": code }))
}

fn db(error: tokio_postgres::Error) -> StoreError {
    StoreError::Database(error.to_string())
}

fn parse(org: &str, host: &str, raw: &Value) -> Result<Allocation, StoreError> {
    let row = Allocation::deserialize(raw).map_err(|_| StoreError::Forbidden)?;
    if row.org_id != org || row.host_id != host || row.allocation_id.trim().is_empty() {
        return Err(StoreError::Forbidden);
    }
    Ok(row)
}

/// Lock the offer `offer` names. `NotFound` covers an offer made to somebody
/// else, so its existence is not given away.
async fn locked_offer(
    tx: &deadpool_postgres::Transaction<'_>,
    org: &str,
    host: &str,
    offer: &Offer,
) -> Result<tokio_postgres::Row, StoreError> {
    tx.query_opt(
        "SELECT quote, data_generation, authorization_id, spent_on,
                expires_at > clock_timestamp() AS live,
                (extract(epoch FROM expires_at) * 1000)::bigint AS expires_ms
         FROM member_desktop_offers
         WHERE org_id=$1 AND quote_id=$2 AND host_id=$3 AND owner_id=$4 AND device_id=$5
           AND provider_config_id=$6 FOR UPDATE",
        &[
            &org,
            &offer.quote_id,
            &host,
            &offer.owner_id,
            &offer.device_id,
            &offer.provider_config_id,
        ],
    )
    .await
    .map_err(db)?
    .ok_or(StoreError::NotFound)
}

/// The confirmed offer, unspent and unexpired, or why not.
fn approved(row: &tokio_postgres::Row, authorization: &str) -> Result<(), StoreError> {
    if row.get::<_, Option<&str>>("authorization_id") != Some(authorization) {
        return Err(conflict("member_desktop_consent_invalid"));
    }
    open(row)
}

/// The offer can still be used.
fn open(row: &tokio_postgres::Row) -> Result<(), StoreError> {
    if row.get::<_, Option<&str>>("spent_on").is_some() {
        return Err(conflict("member_desktop_consent_spent"));
    }
    if !row.get::<_, bool>("live") {
        return Err(conflict("member_desktop_offer_expired"));
    }
    Ok(())
}

pub(super) async fn apply(
    store: &PgStore,
    org: &str,
    host: &str,
    request: Request,
) -> Result<Value, StoreError> {
    let mut client = store.client().await?;
    let tx = store.scoped(&mut client, org).await?;
    let answer = match request {
        Request::Offer {
            device_id,
            provider_config_id,
            quote,
        } => {
            let field = |name: &str| quote[name].as_str().unwrap_or("");
            let (owner, quote_id) = (field("ownerId"), field("quoteId"));
            if field("orgId") != org
                || field("hostId") != host
                || owner.is_empty()
                || quote_id.is_empty()
                || device_id.is_empty()
                || provider_config_id.is_empty()
            {
                return Err(StoreError::Forbidden);
            }
            let expires = quote["expiresAtMs"].as_i64().unwrap_or(0);
            member_under_fence(&tx, org, owner).await?;
            let generation: i64 = claim_partition(&tx, org, owner, host, None).await?.get(1);
            // Nobody reads an offer after it ran out.
            tx.execute(
                "DELETE FROM member_desktop_offers
                 WHERE org_id=$1 AND expires_at < now() - interval '1 day'",
                &[&org],
            )
            .await
            .map_err(db)?;
            let kept = tx
                .execute(
                    "INSERT INTO member_desktop_offers (org_id, quote_id, owner_id, host_id,
                        device_id, provider_config_id, quote, data_generation, expires_at)
                     SELECT $1,$2,$3,$4,$5,$6,$7,$8, to_timestamp($9::bigint / 1000.0)
                     WHERE to_timestamp($9::bigint / 1000.0) BETWEEN clock_timestamp()
                        AND clock_timestamp() + $10::bigint * interval '1 millisecond'
                     ON CONFLICT DO NOTHING",
                    &[
                        &org,
                        &quote_id,
                        &owner,
                        &host,
                        &device_id,
                        &provider_config_id,
                        &quote,
                        &generation,
                        &expires,
                        &MAX_OFFER_MS,
                    ],
                )
                .await
                .map_err(db)?;
            if kept != 1 {
                return Err(conflict("member_desktop_offer_invalid"));
            }
            json!({ "quoteId": quote_id })
        }
        Request::Confirm { offer } => {
            member_under_fence(&tx, org, &offer.owner_id).await?;
            let row = locked_offer(&tx, org, host, &offer).await?;
            open(&row)?;
            let authorization = match row.get::<_, Option<String>>("authorization_id") {
                // A repeated answer to the same question.
                Some(authorization) => authorization,
                None => uuid::Uuid::new_v4().to_string(),
            };
            tx.execute(
                "UPDATE member_desktop_offers SET authorization_id=$3
                 WHERE org_id=$1 AND quote_id=$2",
                &[&org, &offer.quote_id, &authorization],
            )
            .await
            .map_err(db)?;
            json!({
                "authorizationId": authorization,
                "expiresAtMs": row.get::<_, i64>("expires_ms"),
            })
        }
        Request::Approved {
            offer,
            authorization_id,
        } => {
            let row = locked_offer(&tx, org, host, &offer).await?;
            approved(&row, &authorization_id)?;
            json!({
                "quote": row.get::<_, Value>("quote"),
                "dataGeneration": row.get::<_, i64>("data_generation"),
            })
        }
        Request::Reserve {
            offer,
            authorization_id,
            host_limit,
            allocation,
        } => {
            let row = parse(org, host, &allocation)?;
            if row.owner_id != offer.owner_id
                || row.quote_id != offer.quote_id
                || row.state != "reserved"
            {
                return Err(StoreError::Forbidden);
            }
            // The fence also puts reservations in a line, so the counts below
            // cannot be passed by two at once.
            member_under_fence(&tx, org, &offer.owner_id).await?;
            let offered = locked_offer(&tx, org, host, &offer).await?;
            if offered.get::<_, Option<&str>>("spent_on") == Some(&row.allocation_id) {
                // The Host did not hear the first answer.
                return Ok(json!({ "reserved": row.allocation_id }));
            }
            approved(&offered, &authorization_id)?;
            let quote: Value = offered.get("quote");
            let current: i64 = claim_partition(&tx, org, &offer.owner_id, host, None)
                .await?
                .get(1);
            if row.data_generation != current
                || row.data_generation != offered.get::<_, i64>("data_generation")
                || quote["templateDigest"] != row.template_digest.as_str()
                || quote["providerAccountRef"] != row.provider_account_ref.as_str()
                || quote["settlement"] != row.settlement.as_str()
            {
                return Err(conflict("member_desktop_offer_changed"));
            }
            let held: i64 = tx
                .query_one(
                    "SELECT count(*) FROM member_desktop_allocations
                     WHERE org_id=$1 AND host_id=$2 AND state <> 'settled'",
                    &[&org, &host],
                )
                .await
                .map_err(db)?
                .get(0);
            if held >= host_limit.unwrap_or(DEFAULT_PER_HOST).into() {
                return Err(conflict("host_undestroyed_desktop_cap_reached"));
            }
            tx.execute(
                "INSERT INTO member_desktop_allocations (allocation_id, org_id, owner_id, host_id,
                    provider_account_ref, template_digest, data_generation, state, quote_max_cents,
                    currency, hard_deadline_at, settlement_kind, record)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,'reserved',$8,$9,
                    to_timestamp($10::bigint / 1000.0),$11,$12)",
                &[
                    &row.allocation_id,
                    &org,
                    &row.owner_id,
                    &host,
                    &row.provider_account_ref,
                    &row.template_digest,
                    &row.data_generation,
                    &row.reserved_cents,
                    &row.currency,
                    &row.deadline_ms,
                    &row.settlement,
                    &allocation,
                ],
            )
            .await
            .map_err(|error| {
                let constraint = error.as_db_error().and_then(|e| e.constraint());
                if constraint == Some("member_desktop_one_per_member_idx") {
                    conflict("member_desktop_cap_reached")
                } else {
                    db(error)
                }
            })?;
            tx.execute(
                "UPDATE member_desktop_offers SET spent_on=$3 WHERE org_id=$1 AND quote_id=$2",
                &[&org, &offer.quote_id, &row.allocation_id],
            )
            .await
            .map_err(db)?;
            json!({ "reserved": row.allocation_id })
        }
        Request::Persist { prior, allocation } => {
            let row = parse(org, host, &allocation)?;
            // No standing is asked for: a member who left still has a desktop
            // to remove. Settled is final.
            let moved = tx
                .execute(
                    "UPDATE member_desktop_allocations
                     SET state=$6, provider_instance_id=$7, provider_destroy_receipt=$8,
                         usage_receipt=$9, record=$10, revision=revision+1, updated_at=now()
                     WHERE org_id=$1 AND allocation_id=$2 AND host_id=$3 AND data_generation=$4
                       AND state=$5 AND state <> 'settled' AND owner_id=$11
                       AND provider_account_ref=$12 AND settlement_kind=$13
                       AND (provider_instance_id IS NULL OR provider_instance_id = $7)",
                    &[
                        &org,
                        &row.allocation_id,
                        &host,
                        &row.data_generation,
                        &prior,
                        &row.state,
                        &row.provider_instance_id,
                        &row.destroy_receipt,
                        &row.usage,
                        &allocation,
                        &row.owner_id,
                        &row.provider_account_ref,
                        &row.settlement,
                    ],
                )
                .await
                .map_err(|error| match error.code() {
                    Some(&SqlState::CHECK_VIOLATION | &SqlState::UNIQUE_VIOLATION) => {
                        conflict("member_desktop_evidence_refused")
                    }
                    _ => db(error),
                })?;
            let written = moved == 1
                || tx
                    .query_opt(
                        "SELECT 1 FROM member_desktop_allocations
                         WHERE org_id=$1 AND allocation_id=$2 AND host_id=$3 AND record=$4",
                        &[&org, &row.allocation_id, &host, &allocation],
                    )
                    .await
                    .map_err(db)?
                    .is_some();
            if !written {
                return Err(conflict("member_desktop_state_changed"));
            }
            json!({ "state": row.state })
        }
        Request::List => {
            let rows = tx
                .query(
                    "SELECT record FROM member_desktop_allocations
                     WHERE org_id=$1 AND host_id=$2 AND state <> 'settled' AND record IS NOT NULL
                     ORDER BY created_at",
                    &[&org, &host],
                )
                .await
                .map_err(db)?;
            let rows: Vec<Value> = rows.iter().map(|row| row.get(0)).collect();
            json!({ "allocations": rows })
        }
        Request::Disks { disks } => {
            let (owners, generations): (Vec<_>, Vec<_>) = disks
                .into_iter()
                .map(|disk| (disk.owner_id, disk.data_generation))
                .unzip();
            let rows = tx
                .query(
                    "SELECT p.subject_id, p.data_generation, coalesce(u.display_name,''),
                        CASE WHEN p.state <> 'active' THEN
                            floor(extract(epoch FROM p.retention_expires_at) * 1000)::bigint END
                     FROM unnest($3::text[], $4::bigint[]) AS disk(owner_id, generation)
                     JOIN member_partitions p ON p.org_id=$1 AND p.subject_id=disk.owner_id
                        AND p.data_generation=disk.generation
                     LEFT JOIN users u ON u.id=p.subject_id
                     WHERE (p.state='active' OR p.retention_expires_at IS NOT NULL)
                       AND EXISTS (SELECT 1 FROM member_desktop_allocations a WHERE a.org_id=$1
                        AND a.owner_id=p.subject_id AND a.data_generation=p.data_generation
                        AND a.host_id=$2)
                     ORDER BY 4 NULLS FIRST, 1, 2",
                    &[&org, &host, &owners, &generations],
                )
                .await
                .map_err(db)?;
            let disks: Vec<Value> = rows
                .iter()
                .map(|row| {
                    json!({
                        "ownerId": row.get::<_, &str>(0),
                        "dataGeneration": row.get::<_, i64>(1),
                        "displayName": row.get::<_, &str>(2),
                        // Absent while the disk is a current member's.
                        "keptUntilMs": row.get::<_, Option<i64>>(3),
                    })
                })
                .collect();
            json!({ "disks": disks })
        }
        Request::Discard { actor_id, disk } => {
            // Serialized with leaving, coming back and reserving a desktop.
            let role = member_under_fence(&tx, org, &actor_id).await?;
            let row = tx
                .query_opt(
                    "SELECT p.state='active' AS current,
                        coalesce(p.retention_expires_at <= clock_timestamp(), false) AS released,
                        EXISTS (SELECT 1 FROM member_desktop_allocations a WHERE a.org_id=$1
                            AND a.owner_id=$2 AND a.data_generation=$3 AND a.host_id=$4
                            AND a.state <> 'settled') AS used
                     FROM member_partitions p
                     WHERE p.org_id=$1 AND p.subject_id=$2 AND p.data_generation=$3
                       AND EXISTS (SELECT 1 FROM member_desktop_allocations a WHERE a.org_id=$1
                        AND a.owner_id=$2 AND a.data_generation=$3 AND a.host_id=$4)
                     FOR UPDATE OF p",
                    &[&org, &disk.owner_id, &disk.data_generation, &host],
                )
                .await
                .map_err(db)?;
            let current = row.as_ref().is_some_and(|row| row.get("current"));
            let own = current && actor_id == disk.owner_id;
            if !own && !matches!(role.as_str(), "owner" | "admin") {
                return Err(StoreError::Forbidden);
            }
            let row = row.ok_or_else(|| conflict("member_desktop_disk_not_found"))?;
            if current && !own {
                return Err(conflict("member_desktop_disk_in_membership"));
            }
            // ADR-0272 Q2: sealed for 30 days, and then a person confirms.
            if !current && !row.get::<_, bool>("released") {
                return Err(conflict("member_desktop_disk_retained"));
            }
            if row.get("used") {
                return Err(conflict("member_desktop_disk_in_use"));
            }
            let context = super::AuthorizationContext {
                actor_user_id: actor_id,
                reason: if own { "own_disk" } else { "retention_over" }.into(),
                request_id: uuid::Uuid::new_v4().to_string(),
                grant_id: None,
                source: json!({
                    "resourceType": "member_desktop_disk",
                    "resourceId": format!("{}:{}", disk.owner_id, disk.data_generation),
                    "hostId": host,
                }),
                now: super::wall_clock_ms(),
            };
            let action = "org.desktop_disk.deletion_confirmed";
            let owner = &disk.owner_id;
            let event =
                super::membership_audit_event(org, None, owner, action, None, None, context);
            super::insert_authorization_audit(&tx, &event).await?;
            json!({ "ownerId": disk.owner_id, "dataGeneration": disk.data_generation })
        }
    };
    tx.commit().await.map_err(db)?;
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_operation_names_everything_it_needs() {
        let parses = |value: Value| serde_json::from_value::<Request>(value).is_ok();
        assert!(parses(json!({ "operation": "list" })));
        let offer = json!({
            "ownerId": "u", "deviceId": "d", "providerConfigId": "host", "quoteId": "q",
        });
        let confirm = |offer: Value| parses(json!({ "operation": "confirm", "offer": offer }));
        assert!(confirm(offer.clone()));
        for field in ["ownerId", "deviceId", "providerConfigId", "quoteId"] {
            let mut short = offer.clone();
            short.as_object_mut().unwrap().remove(field);
            assert!(!confirm(short), "{field}");
        }
        assert!(!parses(
            json!({ "operation": "settle", "allocationId": "a" })
        ));
        let disk = json!({ "ownerId": "u", "dataGeneration": 1 });
        assert!(parses(json!({ "operation": "disks", "disks": [disk] })));
        assert!(parses(json!({ "operation": "discard", "actorId": "a", "disk": disk })));
        // Nobody is taken to be the owner because a name is missing.
        assert!(!parses(json!({ "operation": "discard", "disk": disk })));
    }

    #[test]
    fn an_allocation_belongs_to_the_host_that_sends_it() {
        let row = json!({
            "allocationId": "a", "orgId": "o", "ownerId": "u", "hostId": "h",
            "providerAccountRef": "host:h", "templateDigest": "sha256:x",
            "dataGeneration": 1, "state": "reserved", "quoteId": "q", "deadlineMs": 1,
            "reservedCents": 0, "currency": "USD", "settlement": "usage",
        });
        assert!(parse("o", "h", &row).is_ok());
        assert!(parse("o", "other", &row).is_err());
        assert!(parse("other", "h", &row).is_err());
        assert!(parse("o", "h", &json!({})).is_err());
    }
}
