//! This Host's side of the organization's ledger of member desktops
//! (ADR-0276): what was offered, who agreed, and which desktops exist.
//!
//! The ledger is the collaboration plane's. A Host that restarts, or loses its
//! disk, asks here which desktops it has to answer for. Rows pass through as
//! the caller's own type; the plane checks what must not depend on one Host.

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};

use super::workspace_access::{collab_client, CollabServiceConfig, WorkspaceAccessError};

/// A few desktops of one Host, each a few kilobytes.
const MAX_ANSWER_BYTES: usize = 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum LedgerError {
    /// The rule the plane named: `member_desktop_*` or `host_*`.
    #[error("the desktop ledger refused: {0}")]
    Refused(String),
    /// Nothing is known to have been written. Every operation may be repeated.
    #[error("the desktop ledger could not be used: {0}")]
    Unavailable(String),
}

impl LedgerError {
    pub fn code(&self) -> &str {
        match self {
            Self::Refused(code) => code,
            Self::Unavailable(_) => "member_desktop_ledger_unavailable",
        }
    }
}

impl From<WorkspaceAccessError> for LedgerError {
    fn from(error: WorkspaceAccessError) -> Self {
        Self::Unavailable(error.to_string())
    }
}

/// An offer, as its owner answers it.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub owner_id: String,
    pub device_id: String,
    pub provider_config_id: String,
    pub quote_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Confirmed {
    pub authorization_id: String,
    pub expires_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Approved<Q> {
    pub quote: Q,
    pub data_generation: u64,
}

/// The disk of one membership: a person who comes back gets another one.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskRef {
    pub owner_id: String,
    pub data_generation: u64,
}

/// Whose a disk is, as far as the organization knows.
#[derive(Clone, Debug, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskStanding {
    pub owner_id: String,
    pub data_generation: u64,
    pub display_name: String,
    /// Absent while it is a current member's. After that nobody may destroy it
    /// before this time, and then an owner or admin has to say so.
    pub kept_until_ms: Option<i64>,
}

#[derive(Clone, Debug)]
pub struct MemberDesktopLedger {
    config: CollabServiceConfig,
    org: String,
    host: String,
}

impl MemberDesktopLedger {
    pub fn new(
        config: CollabServiceConfig,
        org: &str,
        host: &str,
    ) -> Result<Self, WorkspaceAccessError> {
        let org = cognia_tenant_auth::OrgId::parse(org)
            .map_err(|error| WorkspaceAccessError::InvalidTarget(error.to_string()))?;
        if host.trim().is_empty() {
            return Err(WorkspaceAccessError::NotConfigured);
        }
        Ok(Self {
            config,
            org: org.as_str().to_string(),
            host: host.to_string(),
        })
    }

    /// The organization is the one this Host was set up for.
    pub fn from_env(host: &str) -> Result<Self, WorkspaceAccessError> {
        let config = CollabServiceConfig::from_env().ok_or(WorkspaceAccessError::NotConfigured)?;
        let org = std::env::var("COGNIA_COLLAB_ORG_ID")
            .map_err(|_| WorkspaceAccessError::NotConfigured)?;
        Self::new(config, &org, host)
    }

    pub fn org(&self) -> &str {
        &self.org
    }

    async fn ask<T: DeserializeOwned>(&self, request: Value) -> Result<T, LedgerError> {
        let unavailable = |error: reqwest::Error| LedgerError::Unavailable(error.to_string());
        let endpoint = format!(
            "{}/internal/v1/orgs/{}/member-desktops",
            self.config.base_url, self.org
        );
        let mut response = collab_client(&endpoint)?
            .post(&endpoint)
            .bearer_auth(&self.config.credential)
            .header("x-cognia-host-id", &self.host)
            .json(&request)
            .send()
            .await
            .map_err(unavailable)?;
        let status = response.status().as_u16();
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(unavailable)? {
            if body.len() + chunk.len() > MAX_ANSWER_BYTES {
                return Err(LedgerError::Unavailable("the answer is too large".into()));
            }
            body.extend_from_slice(&chunk);
        }
        match status {
            200..=299 => serde_json::from_slice(&body)
                .map_err(|error| LedgerError::Unavailable(error.to_string())),
            409 => {
                let answer: Value = serde_json::from_slice(&body).unwrap_or_default();
                let code = answer.pointer("/authoritative/code").and_then(Value::as_str);
                Err(match code {
                    Some(code) => LedgerError::Refused(code.to_string()),
                    None => LedgerError::Unavailable("an unnamed conflict".into()),
                })
            }
            // The offer is somebody else's, or was never made.
            404 => Err(LedgerError::Refused("member_desktop_consent_invalid".into())),
            403 => Err(LedgerError::Refused("member_desktop_not_permitted".into())),
            status => Err(WorkspaceAccessError::Upstream { status }.into()),
        }
    }

    pub async fn offer(
        &self,
        device: &str,
        provider_config: &str,
        quote: &impl Serialize,
    ) -> Result<(), LedgerError> {
        self.ask::<Value>(json!({
            "operation": "offer",
            "deviceId": device,
            "providerConfigId": provider_config,
            "quote": quote,
        }))
        .await
        .map(|_| ())
    }

    pub async fn confirm(&self, offer: &Offer) -> Result<Confirmed, LedgerError> {
        self.ask(json!({ "operation": "confirm", "offer": offer })).await
    }

    pub async fn approved<Q: DeserializeOwned>(
        &self,
        offer: &Offer,
        authorization: &str,
    ) -> Result<Approved<Q>, LedgerError> {
        self.ask(json!({
            "operation": "approved",
            "offer": offer,
            "authorizationId": authorization,
        }))
        .await
    }

    /// Spend a confirmed offer. `host_limit` is how many desktops this Host is
    /// set up to hold.
    pub async fn reserve(
        &self,
        offer: &Offer,
        authorization: &str,
        host_limit: u32,
        allocation: &impl Serialize,
    ) -> Result<(), LedgerError> {
        self.ask::<Value>(json!({
            "operation": "reserve",
            "offer": offer,
            "authorizationId": authorization,
            "hostLimit": host_limit,
            "allocation": allocation,
        }))
        .await
        .map(|_| ())
    }

    pub async fn persist(
        &self,
        prior: &impl Serialize,
        allocation: &impl Serialize,
    ) -> Result<(), LedgerError> {
        self.ask::<Value>(json!({
            "operation": "persist",
            "prior": prior,
            "allocation": allocation,
        }))
        .await
        .map(|_| ())
    }

    /// Every desktop this Host has not settled.
    pub async fn list<A: DeserializeOwned>(&self) -> Result<Vec<A>, LedgerError> {
        #[derive(Deserialize)]
        struct Answer<A> {
            allocations: Vec<A>,
        }
        let answer: Answer<A> = self.ask(json!({ "operation": "list" })).await?;
        Ok(answer.allocations)
    }

    /// Whose `disks` are now. One the organization does not know is left out.
    pub async fn disks(&self, disks: &[DiskRef]) -> Result<Vec<DiskStanding>, LedgerError> {
        #[derive(Deserialize)]
        struct Answer {
            disks: Vec<DiskStanding>,
        }
        let answer: Answer = self.ask(json!({ "operation": "disks", "disks": disks })).await?;
        Ok(answer.disks)
    }

    /// Ask for, and put on record, that `actor` may destroy `disk`.
    pub async fn discard(&self, actor: &str, disk: &DiskRef) -> Result<(), LedgerError> {
        self.ask::<Value>(json!({ "operation": "discard", "actorId": actor, "disk": disk }))
            .await
            .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{body_json, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    async fn ledger(server: &MockServer) -> MemberDesktopLedger {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .unwrap();
        let config = CollabServiceConfig::from_parts(Some(server.uri()), Some("secret".into()));
        MemberDesktopLedger::new(config.unwrap(), "org_acme", "h1").unwrap()
    }

    fn offer() -> Offer {
        Offer {
            owner_id: "u".into(),
            device_id: "d".into(),
            provider_config_id: "host".into(),
            quote_id: "q".into(),
        }
    }

    /// The bodies are the ones the plane's own test sends.
    #[tokio::test]
    async fn each_operation_is_asked_as_this_host_and_read_back() {
        let server = MockServer::start().await;
        let named = json!({
            "ownerId": "u", "deviceId": "d", "providerConfigId": "host", "quoteId": "q",
        });
        let row = json!({ "allocationId": "a" });
        for (body, answer) in [
            (
                json!({ "operation": "offer", "deviceId": "d", "providerConfigId": "host",
                    "quote": { "quoteId": "q" } }),
                json!({ "quoteId": "q" }),
            ),
            (
                json!({ "operation": "confirm", "offer": named }),
                json!({ "authorizationId": "yes", "expiresAtMs": 5 }),
            ),
            (
                json!({ "operation": "approved", "offer": named, "authorizationId": "yes" }),
                json!({ "quote": { "quoteId": "q" }, "dataGeneration": 3 }),
            ),
            (
                json!({ "operation": "reserve", "offer": named, "authorizationId": "yes",
                    "hostLimit": 2, "allocation": row }),
                json!({ "reserved": "a" }),
            ),
            (
                json!({ "operation": "persist", "prior": "reserved", "allocation": row }),
                json!({ "state": "active" }),
            ),
            (json!({ "operation": "list" }), json!({ "allocations": [row] })),
            (
                json!({ "operation": "disks", "disks": [{ "ownerId": "u", "dataGeneration": 1 }] }),
                json!({ "disks": [{ "ownerId": "u", "dataGeneration": 1, "displayName": "Ann",
                    "keptUntilMs": 9 }] }),
            ),
            (
                json!({ "operation": "discard", "actorId": "admin",
                    "disk": { "ownerId": "u", "dataGeneration": 1 } }),
                json!({ "ownerId": "u", "dataGeneration": 1 }),
            ),
        ] {
            Mock::given(method("POST"))
                .and(path("/internal/v1/orgs/org_acme/member-desktops"))
                .and(header("authorization", "Bearer secret"))
                .and(header("x-cognia-host-id", "h1"))
                .and(body_json(body))
                .respond_with(ResponseTemplate::new(200).set_body_json(answer))
                .expect(1)
                .mount(&server)
                .await;
        }
        let ledger = ledger(&server).await;
        ledger.offer("d", "host", &json!({ "quoteId": "q" })).await.unwrap();
        let confirmed = ledger.confirm(&offer()).await.unwrap();
        assert_eq!((&*confirmed.authorization_id, confirmed.expires_at_ms), ("yes", 5));
        let approved: Approved<Value> = ledger.approved(&offer(), "yes").await.unwrap();
        assert_eq!(approved.data_generation, 3);
        ledger.reserve(&offer(), "yes", 2, &row).await.unwrap();
        ledger.persist(&"reserved", &row).await.unwrap();
        assert_eq!(ledger.list::<Value>().await.unwrap(), [row]);
        let disk = DiskRef { owner_id: "u".into(), data_generation: 1 };
        let standing = ledger.disks(std::slice::from_ref(&disk)).await.unwrap();
        assert_eq!((&*standing[0].display_name, standing[0].kept_until_ms), ("Ann", Some(9)));
        ledger.discard("admin", &disk).await.unwrap();
    }

    #[tokio::test]
    async fn a_refusal_names_its_rule_and_an_outage_does_not_look_like_one() {
        for (status, body, code) in [
            (
                409,
                json!({ "error": "revision conflict",
                    "authoritative": { "code": "member_desktop_cap_reached" } }),
                "member_desktop_cap_reached",
            ),
            (404, json!({}), "member_desktop_consent_invalid"),
            (403, json!({}), "member_desktop_not_permitted"),
            (409, json!({}), "member_desktop_ledger_unavailable"),
            (401, json!({}), "member_desktop_ledger_unavailable"),
            (500, json!({}), "member_desktop_ledger_unavailable"),
            // An answer that says nothing about desktops is not "none".
            (200, json!({}), "member_desktop_ledger_unavailable"),
        ] {
            let server = MockServer::start().await;
            Mock::given(method("POST"))
                .respond_with(ResponseTemplate::new(status).set_body_json(body))
                .mount(&server)
                .await;
            let error = ledger(&server).await.list::<Value>().await.unwrap_err();
            assert_eq!(error.code(), code, "{status}");
        }
    }

    #[test]
    fn an_organization_or_host_that_cannot_exist_is_not_asked_about() {
        let config = || CollabServiceConfig::from_parts(Some("http://c".into()), Some("s".into()));
        assert!(MemberDesktopLedger::new(config().unwrap(), "../org", "h").is_err());
        assert!(MemberDesktopLedger::new(config().unwrap(), "org_acme", " ").is_err());
    }
}
