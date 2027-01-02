//! P6c partition-only model brokerage. Kept separate from operator provider
//! administration so the sole org value reader cannot become a generic RPC.
use axum::{http::StatusCode, Json};
use cognia_companion::{
    deployment::DeploymentMode, person_partition::PersonPartition, rpc_error::RpcError,
};
use cognia_gateway::{
    route_ticket::{
        default_ticket_operations, MemberBinding, MintRequest, TicketAffinity, TicketCandidate,
    },
    GatewayState,
};
use serde::Deserialize;
use serde_json::{json, Value};

type PersonResult<T> = Result<T, (StatusCode, Json<RpcError>)>;
pub fn person_forbidden() -> (StatusCode, Json<RpcError>) {
    (
        StatusCode::FORBIDDEN,
        Json(RpcError::new(
            "host_surface_forbidden",
            "host_surface_forbidden",
        )),
    )
}
/// ADR-0253 §8: a person-partition refusal with its catalog status and retry
/// flag (`protocol/person-partition-problems.json`).
pub fn person_partition_refusal(code: &'static str) -> (StatusCode, Json<RpcError>) {
    let (status, retryable) = cognia_companion::person_partition::person_problem_status(code);
    let error = RpcError::new(code, code);
    (
        status,
        Json(if retryable { error.retryable() } else { error }),
    )
}
/// A refused tool-less send, with the reason logged; the caller only sees the code.
fn person_send_refused(reason: &'static str) -> (StatusCode, Json<RpcError>) {
    log::warn!("person chat send refused: {reason}");
    person_forbidden()
}
fn person_unavailable() -> (StatusCode, Json<RpcError>) {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(RpcError::new(
            "model_access_unavailable",
            "model_access_unavailable",
        )),
    )
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PersonModelRequest {
    pub provider: String,
    pub model: String,
    pub session_id: String,
}

/// Called only in a blocking worker; rotation uses the same synchronous fence.
pub fn person_mint(
    mode: DeploymentMode,
    person: &PersonPartition,
    request: PersonModelRequest,
    gateway: &GatewayState,
    port: u16,
) -> PersonResult<Value> {
    cognia_companion::org_policy::require_mode(mode).map_err(|problem| {
        (
            problem.status_code(),
            Json(RpcError::new(problem.code, problem.detail)),
        )
    })?;
    if request.provider.is_empty() || request.model.is_empty() || request.session_id.is_empty() {
        return Err(RpcError::malformed("invalid person model request".into()));
    }
    let _p6c_fence = cognia_companion::org_policy::PERSON_CREDENTIAL_FENCE.lock();
    // ADR-0253 §3: a revoked person's brain is being stopped; it mints
    // nothing meanwhile. Checked under the fence the revocation takes.
    if let Some(code) = cognia_companion::standing::authority().partition_revocation(person) {
        return Err(person_partition_refusal(code));
    }
    let key = cognia_companion::org_credentials::OrgCredentials::org_provider_key(
        &person.org_id,
        &request.provider,
    )
    .map_err(|_| person_unavailable())?
    .ok_or_else(person_unavailable)?;
    let fingerprint = cognia_companion::org_credentials::OrgCredentials::list(&person.org_id)
        .map_err(|_| person_unavailable())?
        .into_iter()
        .find(|entry| entry.provider == request.provider)
        .ok_or_else(person_unavailable)?
        .fingerprint;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    gateway.with_snapshot(|snapshot| {
        let snapshot = snapshot.ok_or_else(person_unavailable)?;
        let mut provider = snapshot
            .provider(&request.provider)
            .cloned()
            .ok_or_else(person_unavailable)?;
        // An unserved model reads as no model access, the code a member's
        // device explains, not a bare 400.
        if !provider.models.contains(&request.model) {
            return Err(person_unavailable());
        }
        let member = MemberBinding {
            org_id: person.org_id.clone(),
            user_id: person.user_id.clone(),
        };
        if let Some(reset_at) = gateway.tickets.exhausted_member_cap_reset_at(&member, now) {
            let code = "member_usage_cap_reached";
            let mut error = RpcError::new(code, code);
            error.details = Some(json!({"resetAt": reset_at}));
            return Err((StatusCode::TOO_MANY_REQUESTS, Json(error)));
        }
        provider.api_key = Some(key);
        provider.api_keys.clear();
        provider.rotation_enabled = false;
        provider.rotation_strategy = None;
        let deployment_id = provider
            .deployment_id
            .clone()
            .unwrap_or_else(|| provider.id.clone());
        let minted = gateway
            .tickets
            .person_mint_owned(
                MintRequest {
                    provider_overrides: vec![provider],
                    session_id: request.session_id,
                    parent_session_id: None,
                    execution_fingerprint: format!("person_p6c_{}", uuid::Uuid::new_v4()),
                    candidates: vec![TicketCandidate {
                        deployment_id,
                        model_id: request.model.clone(),
                    }],
                    model_bindings: std::collections::BTreeMap::from([(
                        request.model.clone(),
                        request.model.clone(),
                    )]),
                    selector_deployments: Default::default(),
                    strict_selectors: true,
                    credential_affinity: TicketAffinity::SessionSticky,
                    allow_auth_failover: false,
                    route_policy: "person_p6c_tool_less".into(),
                    ttl_ms: Some(900_000),
                    model: Some(request.model.clone()),
                    operations: Some(default_ticket_operations()),
                    budget: None,
                },
                Some(snapshot),
                now,
                Some(person.local_account_id.clone()),
                Some(member),
            )
            .map_err(|_| person_unavailable())?;
        Ok(
            json!({"ticketId":minted.ticket.ticket_id, "secret":minted.secret,
            "endpoint":format!("http://127.0.0.1:{port}/v1"), "gatewayPort":port,
            "provider":request.provider, "model":request.model,
            "expiresAt":minted.ticket.expires_at_ms, "credentialFingerprint":fingerprint}),
        )
    })
}

fn person_model_caller(scope: Option<&str>, tenant: Option<&str>) -> PersonResult<PersonPartition> {
    if scope != Some("person-brain") {
        return Err(person_forbidden());
    }
    let person = cognia_companion::person_partition::current()
        .filter(|person| Some(person.local_account_id.as_str()) == tenant)
        .ok_or_else(person_forbidden)?;
    cognia_companion::org_policy::require_mode(cognia_companion::deployment::deployment_mode())
        .map_err(|problem| {
            (
                problem.status_code(),
                Json(RpcError::new(problem.code, problem.detail)),
            )
        })?;
    Ok(person)
}

struct PersonModelTicket {
    gateway: GatewayState,
    value: Value,
    generation: u64,
}

impl PersonModelTicket {
    fn release(mut self) -> Value {
        self.value.take()
    }
}

impl Drop for PersonModelTicket {
    fn drop(&mut self) {
        if let Some(id) = self.value["ticketId"].as_str() {
            self.gateway.tickets.person_cancel_temporary_ticket(id);
        }
    }
}

async fn mint_person_ticket(
    person: PersonPartition,
    request: PersonModelRequest,
    state: &cognia_companion::SharedState,
    host: &dyn crate::rpc_host::RpcHost,
) -> PersonResult<PersonModelTicket> {
    let provider = request.provider.clone();
    let model = request.model.clone();
    let shared = host.to_shared();
    let audit_person = person.clone();
    // Construct the guard in the worker so a cancelled join revokes its ticket too.
    let mut ticket = tokio::task::spawn_blocking(move || {
        let gateway = shared.gateway().ok_or_else(person_unavailable)?;
        let generation = gateway.status().account_generation;
        // The port is filled in once the ticket-only listener is confirmed.
        person_mint(
            cognia_companion::deployment::deployment_mode(),
            &person,
            request,
            gateway,
            0,
        )
        .map(|value| PersonModelTicket {
            gateway: gateway.clone(),
            value,
            generation,
        })
    })
    .await
    .map_err(|_| person_unavailable())??;
    let ticket_id = ticket.value["ticketId"]
        .as_str()
        .ok_or_else(person_unavailable)?;
    let port =
        person_listener_port(state, host, &ticket.gateway, ticket_id, ticket.generation).await?;
    ticket.value["endpoint"] = json!(format!("http://127.0.0.1:{port}/v1"));
    ticket.value["gatewayPort"] = json!(port);
    cognia_companion::audit::record_async("person_model_ticket_mint", &format!("brain-{}", audit_person.local_account_id), "person-brain", "allow",
        json!({"orgId":audit_person.org_id,"userId":audit_person.user_id,"provider":provider,"model":model,"ticketId":ticket.value["ticketId"]})).await;
    Ok(ticket)
}

pub async fn person_model_ticket_mint(
    args: Value,
    scope: Option<&str>,
    tenant: Option<&str>,
    state: &cognia_companion::SharedState,
    host: &dyn crate::rpc_host::RpcHost,
) -> PersonResult<Value> {
    let person = person_model_caller(scope, tenant)?;
    let request = serde_json::from_value(args)
        .map_err(|_| RpcError::malformed("invalid person model request".into()))?;
    Ok(mint_person_ticket(person, request, state, host)
        .await?
        .release())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PersonTitleRequest {
    session_id: String,
    provider: String,
    model: String,
    prompt: String,
    #[serde(default)]
    system: String,
}

fn person_title_request(person: &PersonPartition, args: Value) -> PersonResult<PersonTitleRequest> {
    let invalid = || RpcError::malformed("invalid person title request".into());
    let request: PersonTitleRequest = serde_json::from_value(args).map_err(|_| invalid())?;
    if [&request.session_id, &request.provider, &request.model]
        .iter()
        .any(|id| id.trim().is_empty() || id.chars().count() > 512)
        || request.prompt.trim().is_empty()
        || request.prompt.chars().count() > 4096
        || request.system.chars().count() > 4096
    {
        return Err(invalid());
    }
    cognia_companion::person_chat::PERSON_SESSIONS
        .check(&request.session_id, Some(person))
        .map_err(person_partition_refusal)?;
    Ok(request)
}

pub async fn person_model_title_complete(
    args: Value,
    scope: Option<&str>,
    tenant: Option<&str>,
    state: &cognia_companion::SharedState,
    host: &dyn crate::rpc_host::RpcHost,
) -> PersonResult<Value> {
    let person = person_model_caller(scope, tenant)?;
    let request = person_title_request(&person, args)?;
    let model = PersonModelRequest {
        provider: request.provider,
        session_id: request.session_id,
        model: request.model.clone(),
    };
    let ticket = mint_person_ticket(person, model, state, host).await?;
    let secret = ticket.value["secret"]
        .as_str()
        .ok_or_else(person_unavailable)?;
    let text = ticket
        .gateway
        .complete_member_title(
            ticket.generation,
            secret,
            &request.model,
            &request.prompt,
            &request.system,
        )
        .await
        .ok_or_else(person_unavailable)?;
    Ok(json!({"text":text}))
}

/// A Host serves partition tickets on the ticket-only gateway listener (the
/// same one task leases use): started on demand, so no reusable gateway key
/// is needed. Mirrors `ensure_task_listener`: any failure, or an account
/// switch since the mint, revokes the ticket so the brain never holds one it
/// cannot use.
pub(crate) async fn person_ensure_listener(
    state: &cognia_companion::SharedState,
    host: &dyn crate::rpc_host::RpcHost,
    ticket_id: &str,
    generation: u64,
) -> PersonResult<u16> {
    let gateway = host.gateway().ok_or_else(person_unavailable)?;
    person_listener_port(state, host, gateway, ticket_id, generation)
        .await
        .inspect_err(|_| {
            // The task lease caller has no PersonModelTicket guard.
            gateway.tickets.revoke(ticket_id);
        })
}

async fn person_listener_port(
    state: &cognia_companion::SharedState,
    host: &dyn crate::rpc_host::RpcHost,
    gateway: &GatewayState,
    ticket_id: &str,
    generation: u64,
) -> PersonResult<u16> {
    let started = if gateway.status().running {
        Ok(())
    } else {
        gateway
            .start_for_task(
                host.gateway_event_host(std::sync::Arc::clone(&state.event_bus)),
                ticket_id,
            )
            .await
    };
    let status = gateway.status();
    match status.bound_port.filter(|_| status.running) {
        Some(port)
            if !(started.is_err() && !status.running)
                && status.account_generation == generation =>
        {
            Ok(port)
        }
        _ => Err(person_unavailable()),
    }
}

/// Exact allowlist: model, systemPrompt, appendSystemPrompt, traceparent,
/// includePartialMessages, initialConversation, transcriptGeneration, and turnId; providerCredentials contributes only a
/// verified ticket secret. sessionId/prompt/commandId/messageId live on the
/// outer agent_send request. Everything else is discarded, including nested
/// execution specs. The gateway uses an OpenAI chat client regardless of the
/// org upstream protocol; the gateway translates against its frozen override.
pub fn person_send_options(
    input: cognia_sidecar::commands::SendOptions,
    session: &str,
    person: &PersonPartition,
    gateway: &GatewayState,
    port: u16,
    scratch: String,
) -> PersonResult<cognia_sidecar::commands::SendOptions> {
    use cognia_sidecar::commands::{ProviderCredentials, SendOptions};
    let endpoint = format!("http://127.0.0.1:{port}/v1");
    let credentials = input
        .provider_credentials
        .ok_or_else(|| person_send_refused("no gateway credentials"))?;
    if credentials.base_url.as_deref() != Some(&endpoint) {
        return Err(person_send_refused("base url is not the Host gateway"));
    }
    let secret = credentials
        .api_key
        .ok_or_else(|| person_send_refused("no ticket secret"))?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    let ticket = gateway
        .tickets
        .validate(&secret, now)
        .map_err(|_| person_send_refused("ticket invalid or expired"))?;
    if ticket.owner_account_id.as_deref() != Some(&person.local_account_id)
        || ticket.session_id != session
        || ticket.member.as_ref()
            != Some(&MemberBinding {
                org_id: person.org_id.clone(),
                user_id: person.user_id.clone(),
            })
        || !input.model.as_ref().is_some_and(|model| {
            ticket
                .candidates
                .iter()
                .any(|candidate| &candidate.model_id == model)
        })
    {
        return Err(person_send_refused(
            "ticket does not cover this partition, session and model",
        ));
    }
    let mut extra = std::collections::HashMap::from([
        ("toolSurface".into(), json!("none")),
        ("hooks".into(), json!({})),
        ("plugins".into(), json!([])),
        ("skills".into(), json!([])),
        (
            "execution".into(),
            json!({"specVersion":2,"runtimeAdapter":"ai-sdk","capabilities":{"effective":[]}}),
        ),
    ]);
    if let Some(turn) = input.extra.get("turnId").and_then(Value::as_str) {
        extra.insert("turnId".into(), json!(turn));
    }
    if let Some(history) = input
        .extra
        .get("initialConversation")
        .filter(|value| value.is_array())
    {
        extra.insert("initialConversation".into(), history.clone());
    }
    if let Some(generation) = input
        .extra
        .get("transcriptGeneration")
        .and_then(Value::as_u64)
    {
        extra.insert("transcriptGeneration".into(), json!(generation));
    }
    Ok(SendOptions {
        person_tool_less: true,
        model: input.model,
        system_prompt: input.system_prompt,
        append_system_prompt: input.append_system_prompt,
        traceparent: input.traceparent,
        include_partial_messages: input.include_partial_messages,
        cwd: Some(scratch),
        provider: Some("openai".into()),
        provider_credentials: Some(ProviderCredentials {
            api_key: Some(secret),
            base_url: Some(endpoint),
            protocol: Some("openai".into()),
            api_flavor: Some("chat".into()),
            ..Default::default()
        }),
        allowed_tools: Some(vec![]),
        mcp_servers: Some(Default::default()),
        strict_mcp_config: Some(true),
        permission_mode: Some("plan".into()),
        env: Some(Default::default()),
        setting_sources: Some(vec![]),
        agents: Some(Default::default()),
        additional_directories: Some(vec![]),
        max_turns: Some(1),
        extra,
        ..Default::default()
    })
}

/// P6c agent_send's person branch. `port` is resolved by the Host adapter from
/// its running gateway; it is never read from a request.
pub(crate) async fn person_send_turn(
    host: &dyn crate::rpc_host::RpcHost,
    person: &PersonPartition,
    port: u16,
    session_id: String,
    prompt: Value,
    options: Option<cognia_sidecar::commands::SendOptions>,
    command_id: Option<String>,
) -> PersonResult<Value> {
    let gateway = host.gateway().ok_or_else(person_forbidden)?;
    let scratch = host
        .data_dir()
        .map_err(RpcError::internal)?
        .join("persons")
        .join(&person.local_account_id)
        .join("person-chat-scratch");
    let mut options = person_send_options(
        options.unwrap_or_default(),
        &session_id,
        person,
        gateway,
        port,
        scratch.to_string_lossy().into_owned(),
    )?;
    cognia_companion::person_chat::PERSON_SESSIONS
        .bind(&session_id, Some(person))
        .map_err(|code| {
            log::warn!("person chat send refused: session fence ({code})");
            person_partition_refusal(code)
        })?;
    // A new turn: a revocation mark left by an earlier one that never
    // reported its end must not stamp this one.
    cognia_companion::person_chat::forget_turn_revoked(&session_id);
    std::fs::create_dir_all(&scratch)
        .map_err(|_| RpcError::internal("person chat scratch unavailable".into()))?;
    // The sidecar starts in its script directory, so a relative Host data dir
    // must be resolved here rather than interpreted in the child's cwd.
    options.cwd = Some(
        std::fs::canonicalize(&scratch)
            .map_err(|_| RpcError::internal("person chat scratch unavailable".into()))?
            .to_string_lossy()
            .into_owned(),
    );
    cognia_sidecar::commands::claude_send_with_host_and_id(
        host.sidecar_host(),
        host.sidecar_state(),
        session_id,
        prompt,
        Some(options),
        command_id,
    )
    .await
    .map(|_| Value::Null)
    .map_err(RpcError::internal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cognia_companion::deployment::DeploymentMode::{MultiTenant, SingleUser};
    use cognia_companion::org_credentials::OrgCredentials;
    use cognia_gateway::route_ticket::{TicketOperation, TicketReject};
    use cognia_sidecar::commands::SendOptions;
    // The person fleet and standing are process-wide, and tests elsewhere install
    // their own under this lock.
    use cognia_companion::ws_bridge::test_support::GLOBAL_SLOT_LOCK as PERSON_TEST_LOCK;
    fn person(user: &str) -> PersonPartition {
        PersonPartition::new("org_p6c_model".into(), user.into())
    }
    fn gateway() -> GatewayState {
        let gateway = GatewayState::new();
        gateway.try_set_snapshot(serde_json::from_value(json!({"generatedAtMs":1,"providers":[{
            "id":"p6c-provider","deploymentId":"p6c-deployment","protocol":"anthropic",
            "baseUrl":"https://fixture.invalid/v1","apiKey":"operator-key-never-used",
            "apiKeys":["operator-rotation-key"],"rotationEnabled":true,"enabled":true,"models":["p6c-model"]
        }]})).unwrap()).unwrap();
        gateway
    }
    fn request(session: &str) -> PersonModelRequest {
        PersonModelRequest {
            provider: "p6c-provider".into(),
            model: "p6c-model".into(),
            session_id: session.into(),
        }
    }
    fn options(minted: &Value) -> SendOptions {
        serde_json::from_value(json!({"model":minted["model"],"providerCredentials":{
            "apiKey":minted["secret"],"baseURL":minted["endpoint"],"protocol":"openai","apiFlavor":"chat"}})).unwrap()
    }
    fn assert_error<T>(result: PersonResult<T>, status: StatusCode, code: &str) {
        let Err((actual, body)) = result else {
            panic!("expected {code}");
        };
        assert_eq!(actual, status);
        assert_eq!(body.0.code, code);
    }
    #[test]
    fn person_title_requires_an_owned_session_and_accepts_only_the_bounded_title_input() {
        let _lock = PERSON_TEST_LOCK.blocking_lock();
        let owner = person("usr_title_owner");
        let other = person("usr_title_other");
        let session = uuid::Uuid::new_v4().to_string();
        let args = json!({"sessionId":session,"provider":"org","model":"title","prompt":"主题"});
        let sessions = &cognia_companion::person_chat::PERSON_SESSIONS;
        assert_error(
            person_title_request(&owner, args.clone()),
            StatusCode::FORBIDDEN,
            "session_partition_mismatch",
        );
        sessions.bind(&session, Some(&owner)).unwrap();
        assert_error(
            person_title_request(&other, args.clone()),
            StatusCode::FORBIDDEN,
            "session_partition_mismatch",
        );
        assert!(person_title_request(&owner, args.clone())
            .unwrap()
            .system
            .is_empty());
        let mut bounded = args.clone();
        bounded["prompt"] = json!("字".repeat(4096));
        bounded["system"] = json!("字".repeat(4096));
        assert!(person_title_request(&owner, bounded).is_ok());
        for (field, value) in [
            ("sessionId", json!("s".repeat(513))),
            ("provider", json!(" ")),
            ("model", json!("m".repeat(513))),
            ("prompt", json!("字".repeat(4097))),
            ("system", json!("s".repeat(4097))),
            ("system", Value::Null),
            ("endpoint", json!("https://elsewhere.invalid")),
            ("tools", json!([])),
            ("max_tokens", json!(1)),
        ] {
            let mut bad = args.clone();
            bad[field] = value;
            assert_error(
                person_title_request(&owner, bad),
                StatusCode::BAD_REQUEST,
                "malformed_request",
            );
        }
        sessions.forget_person(&owner.local_account_id).unwrap();
    }

    #[tokio::test]
    async fn person_title_requires_the_right_brain_and_tenant_before_reading_any_input() {
        let _lock = PERSON_TEST_LOCK.lock().await;
        let host = crate::headless::HeadlessServices::stub_for_tests();
        let state = crate::rpc::tests::test_state();
        let owner = person("usr_title_caller");
        let other = person("usr_title_wrong");
        for (scope, tenant) in [
            ("service", owner.local_account_id.as_str()),
            ("device", owner.local_account_id.as_str()),
            ("person-brain", other.local_account_id.as_str()),
        ] {
            let result = cognia_companion::person_partition::scope(
                Some(owner.clone()),
                person_model_title_complete(json!({}), Some(scope), Some(tenant), &state, &host),
            )
            .await;
            assert_error(result, StatusCode::FORBIDDEN, "host_surface_forbidden");
        }
        assert!(!host.gateway.status().running);
    }

    #[tokio::test]
    async fn person_title_cancellation_revokes_only_the_temporary_ticket() {
        use cognia_gateway::route_ticket::{InMemoryTicketMetaStore, RouteTicket, TicketMetaStore};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        #[derive(Default)]
        struct CountingStore {
            rows: InMemoryTicketMetaStore,
            writes: AtomicUsize,
        }
        impl TicketMetaStore for CountingStore {
            fn load(&self) -> Result<Vec<RouteTicket>, String> {
                self.rows.load()
            }
            fn save(&self, tickets: &[RouteTicket]) -> Result<(), String> {
                self.writes.fetch_add(1, Ordering::Relaxed);
                self.rows.save(tickets)
            }
        }

        let _lock = PERSON_TEST_LOCK.lock().await;
        let gateway = gateway();
        let store = Arc::new(CountingStore::default());
        gateway.tickets.attach_store(store.clone());
        let owner = person("usr_title_cancel");
        OrgCredentials::set(&owner.org_id, "p6c-provider", "p6c-test-key", "operator", 1).unwrap();
        let mint = |session| {
            let value = person_mint(MultiTenant, &owner, request(session), &gateway, 0).unwrap();
            PersonModelTicket {
                gateway: gateway.clone(),
                value,
                generation: 0,
            }
        };
        let ordinary = mint("ordinary").release();
        let title = mint("title");
        let writes = store.writes.load(Ordering::Relaxed);
        let secret = title.value["secret"].as_str().unwrap().to_owned();
        let now = chrono::Utc::now().timestamp_millis();
        let tickets = &gateway.tickets;
        tickets
            .validate_and_reserve(&secret, now, TicketOperation::Chat, "title-hold", 23)
            .unwrap();
        tickets.note_sent("title-hold");
        tickets
            .validate_and_reserve(&secret, now, TicketOperation::Chat, "title-unsent", 7)
            .unwrap();
        tickets
            .validate_and_reserve(
                ordinary["secret"].as_str().unwrap(),
                now,
                TicketOperation::Chat,
                "chat-hold",
                11,
            )
            .unwrap();
        let task = tokio::spawn(async move {
            std::future::pending::<()>().await;
            drop(title);
        });
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert_eq!(store.writes.load(Ordering::Relaxed), writes);
        assert!(tickets.validate(&secret, now).is_err());
        assert!(tickets
            .validate(ordinary["secret"].as_str().unwrap(), now)
            .is_ok());
        let holds = tickets.open_reservations();
        assert_eq!(holds.len(), 1);
        assert_eq!(holds[0].request_id, "chat-hold");
        let report = tickets
            .org_member_usage_get(
                &owner.org_id,
                &cognia_gateway::org_usage::month_at(now),
                &[],
            )
            .unwrap();
        assert_eq!(report["members"][0]["spentTokens"], 23);
        assert_eq!(report["members"][0]["reservedTokens"], 11);
        tickets.release_reservation("chat-hold");
        tickets.flush().unwrap();
        tickets.flush().unwrap();
        assert_eq!(store.writes.load(Ordering::Relaxed), writes + 1);
        let saved = store.load().unwrap();
        assert_eq!(saved.len(), 2);
        assert!(saved
            .iter()
            .any(|row| row.session_id == "title" && row.revoked));
        assert!(saved
            .iter()
            .any(|row| row.session_id == "ordinary" && !row.revoked));
    }
    #[tokio::test]
    async fn p6c_mint_starts_the_ticket_only_listener_and_revokes_on_account_switch() {
        let _p6c_lock = PERSON_TEST_LOCK.lock().await;
        let host = crate::headless::HeadlessServices::stub_for_tests();
        host.gateway
            .try_set_snapshot(
                gateway()
                    .with_snapshot(|snapshot| snapshot.cloned())
                    .unwrap(),
            )
            .unwrap();
        // Port 0: the OS picks at bind, so parallel suites never race for a port.
        let mut config = host.gateway.config();
        config.port = 0;
        host.gateway.update_config(config).unwrap();
        assert!(!host.gateway.status().running);
        let a = person("usr_p6c_listener");
        OrgCredentials::set(&a.org_id, "p6c-provider", "p6c-listener-key", "operator", 1).unwrap();
        let state = crate::rpc::tests::test_state();
        let generation = host.gateway.status().account_generation;
        // No gateway key exists: the ticket alone authorizes the listener.
        let minted =
            person_mint(MultiTenant, &a, request("p6c-listener"), &host.gateway, 0).unwrap();
        let bound = person_ensure_listener(
            &state,
            &host,
            minted["ticketId"].as_str().unwrap(),
            generation,
        )
        .await
        .unwrap();
        assert!(host.gateway.status().running);
        assert_eq!(host.gateway.status().bound_port, Some(bound));
        // An account switch since the mint revokes the ticket instead of serving it.
        let stale = person_mint(
            MultiTenant,
            &a,
            request("p6c-listener-stale"),
            &host.gateway,
            0,
        )
        .unwrap();
        assert_error(
            person_ensure_listener(
                &state,
                &host,
                stale["ticketId"].as_str().unwrap(),
                generation + 1,
            )
            .await,
            StatusCode::SERVICE_UNAVAILABLE,
            "model_access_unavailable",
        );
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        assert!(host
            .gateway
            .tickets
            .validate(stale["secret"].as_str().unwrap(), now)
            .is_err());
        host.gateway.stop().unwrap();
        OrgCredentials::delete(&a.org_id, "p6c-provider").unwrap();
    }
    #[test]
    fn p6c_mint_binds_member_uses_snapshot_and_never_returns_org_key() {
        let _p6c_lock = PERSON_TEST_LOCK.blocking_lock();
        let gateway = gateway();
        let a = person("usr_p6c_mint");
        let key = "p6c-org-credential-not-for-the-brain";
        let metadata = OrgCredentials::set(&a.org_id, "p6c-provider", key, "operator", 1).unwrap();
        let result = person_mint(MultiTenant, &a, request("p6c-mint"), &gateway, 19384).unwrap();
        let ticket = gateway
            .tickets
            .validate(result["secret"].as_str().unwrap(), 1)
            .unwrap();
        assert_eq!(
            ticket.owner_account_id.as_deref(),
            Some(a.local_account_id.as_str())
        );
        assert_eq!(
            ticket.member,
            Some(MemberBinding {
                org_id: a.org_id,
                user_id: a.user_id
            })
        );
        assert_eq!(ticket.session_id, "p6c-mint");
        assert!(ticket.budget.is_none());
        assert_eq!(ticket.operations, default_ticket_operations());
        assert_eq!(
            ticket.resolve_model("p6c-model").as_deref(),
            Some("p6c-model")
        );
        assert_eq!(ticket.resolve_model("haiku"), None);
        assert_eq!(ticket.expires_at_ms - ticket.issued_at_ms, 900_000);
        assert_eq!(result["credentialFingerprint"], metadata.fingerprint);
        assert!(!result.to_string().contains(key));
        assert_eq!(result.as_object().unwrap().len(), 8);
        let overrides = gateway.tickets.provider_overrides(&ticket.ticket_id);
        assert_eq!(overrides[0].api_key.as_deref(), Some(key));
        assert!(overrides[0].api_keys.is_empty());
        assert!(!overrides[0].rotation_enabled);
        assert_eq!(overrides[0].base_url, "https://fixture.invalid/v1");
        assert_eq!(overrides[0].protocol, "anthropic");
        assert_eq!(
            overrides[0].deployment_id.as_deref(),
            Some("p6c-deployment")
        );
        assert_eq!(
            gateway
                .with_snapshot(|snapshot| snapshot.unwrap().providers[0].api_key.clone())
                .as_deref(),
            Some("operator-key-never-used")
        );
    }
    #[tokio::test]
    async fn adr0253_a_revoked_person_mints_nothing_and_loses_what_they_hold() {
        let _p6c_lock = PERSON_TEST_LOCK.lock().await;
        let gateway = std::sync::Arc::new(gateway());
        cognia_companion::org_policy::org_usage_install(gateway.tickets.clone());
        let a = PersonPartition::new("org_adr0253_mint".into(), "usr_adr0253_mint".into());
        let standing =
            cognia_companion::host_surface_gate::person_standing_test_support::Installed::new(
                &a.org_id,
            );
        OrgCredentials::set(&a.org_id, "p6c-provider", "org-key", "operator", 1).unwrap();
        let held = person_mint(MultiTenant, &a, request("adr0253-held"), &gateway, 19384).unwrap();
        standing.refuse("person_not_member");
        let departed = cognia_companion::host_surface_gate::Person {
            org: a.org_id.clone(),
            user: a.user_id.clone(),
        };
        let _ = cognia_companion::standing::authority()
            .actions(
                &departed,
                None,
                cognia_companion::standing::Freshness::Fresh,
            )
            .await;
        assert!(gateway
            .tickets
            .validate(held["secret"].as_str().unwrap(), 1)
            .is_err());
        assert_error(
            person_mint(MultiTenant, &a, request("adr0253-after"), &gateway, 19384),
            StatusCode::FORBIDDEN,
            "person_not_member",
        );
        // Rejoined: a lookup after the revocation finds a member again.
        standing.admit();
        cognia_companion::standing::authority()
            .actions(
                &departed,
                None,
                cognia_companion::standing::Freshness::Fresh,
            )
            .await
            .unwrap();
        assert!(person_mint(
            MultiTenant,
            &a,
            request("adr0253-rejoined"),
            &gateway,
            19384
        )
        .is_ok());
        OrgCredentials::delete(&a.org_id, "p6c-provider").unwrap();
    }
    #[tokio::test]
    async fn p6c_mint_refusals_are_closed_and_non_person_callers_are_forbidden() {
        let _p6c_lock = PERSON_TEST_LOCK.lock().await;
        let gateway = gateway();
        let a = person("usr_p6c_refusal");
        assert_error(
            person_mint(SingleUser, &a, request("s"), &gateway, 19384),
            StatusCode::CONFLICT,
            "org_scope_unavailable",
        );
        let mut missing = request("s");
        missing.provider = "p6c-absent-credential".into();
        assert_error(
            person_mint(MultiTenant, &a, missing, &gateway, 19384),
            StatusCode::SERVICE_UNAVAILABLE,
            "model_access_unavailable",
        );
        OrgCredentials::set(&a.org_id, "p6c-missing-provider", "org-key", "operator", 1).unwrap();
        let mut missing = request("s");
        missing.provider = "p6c-missing-provider".into();
        assert_error(
            person_mint(MultiTenant, &a, missing, &gateway, 19384),
            StatusCode::SERVICE_UNAVAILABLE,
            "model_access_unavailable",
        );
        OrgCredentials::set(&a.org_id, "p6c-provider", "org-key", "operator", 1).unwrap();
        let mut unknown = request("s");
        unknown.model = "unknown-model".into();
        assert_error(
            person_mint(MultiTenant, &a, unknown, &gateway, 19384),
            StatusCode::SERVICE_UNAVAILABLE,
            "model_access_unavailable",
        );
        let host = crate::headless::HeadlessServices::stub_for_tests();
        let state = crate::rpc::tests::test_state();
        for scope in [None, Some("service"), Some("device"), Some("owner")] {
            assert_error(
                person_model_ticket_mint(json!({}), scope, None, &state, &host).await,
                StatusCode::FORBIDDEN,
                "host_surface_forbidden",
            );
        }
    }
    #[test]
    fn p6c_ac33_foreign_ticket_session_model_and_non_gateway_credentials_are_refused() {
        let _p6c_lock = PERSON_TEST_LOCK.blocking_lock();
        let gateway = gateway();
        let a = person("usr_p6c_ticket_a");
        let b = person("usr_p6c_ticket_b");
        OrgCredentials::set(&a.org_id, "p6c-provider", "p6c-key", "operator", 1).unwrap();
        let minted = person_mint(MultiTenant, &a, request("p6c-owned"), &gateway, 19384).unwrap();
        assert_error(
            person_send_options(
                options(&minted),
                "p6c-owned",
                &b,
                &gateway,
                19384,
                "/scratch".into(),
            ),
            StatusCode::FORBIDDEN,
            "host_surface_forbidden",
        );
        assert_error(
            person_send_options(
                options(&minted),
                "other-session",
                &a,
                &gateway,
                19384,
                "/scratch".into(),
            ),
            StatusCode::FORBIDDEN,
            "host_surface_forbidden",
        );
        let mut bad = options(&minted);
        bad.model = Some("unknown".into());
        assert_error(
            person_send_options(bad, "p6c-owned", &a, &gateway, 19384, "/scratch".into()),
            StatusCode::FORBIDDEN,
            "host_surface_forbidden",
        );
        for endpoint in [
            "https://evil.invalid/v1",
            "http://127.0.0.1:19385/v1",
            "http://localhost:19384/v1",
        ] {
            let mut bad = options(&minted);
            bad.provider_credentials.as_mut().unwrap().base_url = Some(endpoint.into());
            assert_error(
                person_send_options(bad, "p6c-owned", &a, &gateway, 19384, "/scratch".into()),
                StatusCode::FORBIDDEN,
                "host_surface_forbidden",
            );
        }
        let mut bad = options(&minted);
        bad.provider_credentials.as_mut().unwrap().api_key = Some("ordinary-provider-key".into());
        assert_error(
            person_send_options(bad, "p6c-owned", &a, &gateway, 19384, "/scratch".into()),
            StatusCode::FORBIDDEN,
            "host_surface_forbidden",
        );
    }
    #[test]
    fn exhausted_member_refuses_a_new_chat_ticket_but_keeps_gateway_enforcement_for_old_ones() {
        let _guard = PERSON_TEST_LOCK.blocking_lock();
        let gateway = gateway();
        let member = person("usr_p6c_exhausted");
        OrgCredentials::set(&member.org_id, "p6c-provider", "p6c-key", "operator", 1).unwrap();
        let mint = || person_mint(MultiTenant, &member, request("p6c-exhausted"), &gateway, 19384);
        let issued = mint().unwrap();
        gateway.tickets.org_usage_cap_set(&member.org_id, Some(&member.user_id), Some(Some(0))).unwrap();

        let Err((status, Json(refusal))) = mint() else {
            panic!("exhausted member received a new ticket");
        };
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(refusal.code, "member_usage_cap_reached");
        assert!(!refusal.retryable);
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        let denied = gateway.tickets.validate_and_reserve(
            issued["secret"].as_str().unwrap(), now, TicketOperation::Chat, "already-issued", 1,
        );
        let Err(TicketReject::MemberUsageCapReached { reset_at }) = denied else {
            panic!("the previously issued ticket did not observe the new cap");
        };
        assert_eq!(refusal.details, Some(json!({"resetAt": reset_at})));

        let mut unavailable = request("p6c-exhausted");
        unavailable.model = "not-served".into();
        assert_error(
            person_mint(MultiTenant, &member, unavailable, &gateway, 19384),
            StatusCode::SERVICE_UNAVAILABLE,
            "model_access_unavailable",
        );
        gateway.tickets.org_usage_cap_set(&member.org_id, Some(&member.user_id), Some(None)).unwrap();
        assert!(mint().is_ok());
    }

    #[test]
    fn p6c_ac34_minted_ticket_reserves_member_cap_without_affecting_another_member() {
        let _p6c_lock = PERSON_TEST_LOCK.blocking_lock();
        let gateway = gateway();
        let a = person("usr_p6c_cap_a");
        let b = person("usr_p6c_cap_b");
        OrgCredentials::set(&a.org_id, "p6c-provider", "p6c-key", "operator", 1).unwrap();
        gateway
            .tickets
            .org_usage_cap_set(&a.org_id, None, Some(Some(10)))
            .unwrap();
        let first = person_mint(MultiTenant, &a, request("p6c-cap-a"), &gateway, 19384).unwrap();
        let second = person_mint(MultiTenant, &b, request("p6c-cap-b"), &gateway, 19384).unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let secret = first["secret"].as_str().unwrap();
        gateway
            .tickets
            .validate_and_reserve(secret, now, TicketOperation::Chat, "p6c-first", 8)
            .unwrap();
        assert!(matches!(
            gateway
                .tickets
                .validate_and_reserve(secret, now, TicketOperation::Chat, "p6c-over", 3),
            Err(TicketReject::MemberUsageCapReached { .. })
        ));
        gateway
            .tickets
            .validate_and_reserve(
                second["secret"].as_str().unwrap(),
                now,
                TicketOperation::Chat,
                "p6c-second",
                10,
            )
            .unwrap();
        gateway.tickets.settle_reservation("p6c-first", 8);
        assert!(matches!(
            gateway.tickets.validate_and_reserve(
                secret,
                now,
                TicketOperation::Chat,
                "p6c-mid-turn",
                3
            ),
            Err(TicketReject::MemberUsageCapReached { .. })
        ));
    }

    #[tokio::test]
    async fn adr0253_agent_usage_reads_only_the_callers_own_ticket() {
        use cognia_companion::person_partition::{person_test_support::Installed, scope};
        let _p6c_lock = PERSON_TEST_LOCK.lock().await;
        let a = person("usr_adr0253_usage_a");
        let b = person("usr_adr0253_usage_b");
        let (_fleet, _) = Installed::new(vec![a.clone(), b.clone()]);
        let mut host = crate::headless::HeadlessServices::stub_for_tests();
        std::sync::Arc::get_mut(&mut host).unwrap().gateway = std::sync::Arc::new(gateway());
        OrgCredentials::set(
            &a.org_id,
            "p6c-provider",
            "adr0253-usage-key",
            "operator",
            1,
        )
        .unwrap();
        let minted = person_mint(
            MultiTenant,
            &a,
            request("adr0253-usage"),
            &host.gateway,
            19384,
        )
        .unwrap();
        let ticket = minted["ticketId"].as_str().unwrap().to_string();
        let read = |caller: PersonPartition, scope_name: Option<&'static str>, ticket: String| {
            let host = host.clone();
            async move {
                scope(
                    Some(caller.clone()),
                    crate::person_execution::person_agent_usage_get(
                        json!({"ticketId":ticket}),
                        scope_name,
                        Some(&caller.local_account_id),
                        &host,
                    ),
                )
                .await
            }
        };
        assert_eq!(
            read(a.clone(), Some("person-brain"), ticket.clone())
                .await
                .unwrap(),
            json!({"inputTokens":0,"outputTokens":0,"requests":0,"openRequests":0})
        );
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        host.gateway
            .tickets
            .validate_and_reserve(
                minted["secret"].as_str().unwrap(),
                now,
                TicketOperation::Chat,
                "adr0253-usage-r",
                5,
            )
            .unwrap();
        assert_eq!(
            read(a.clone(), Some("person-brain"), ticket.clone())
                .await
                .unwrap()["openRequests"],
            1
        );
        host.gateway
            .tickets
            .record_request_tokens("adr0253-usage-r", Some(40), Some(2));
        host.gateway
            .tickets
            .settle_reservation("adr0253-usage-r", 42);
        assert_eq!(
            read(a.clone(), Some("person-brain"), ticket.clone())
                .await
                .unwrap(),
            json!({"inputTokens":40,"outputTokens":2,"requests":1,"openRequests":0})
        );
        // Another member's ticket is simply not found; only a person brain may ask.
        assert_error(
            read(b.clone(), Some("person-brain"), ticket.clone()).await,
            StatusCode::NOT_FOUND,
            "ticket_not_found",
        );
        assert_eq!(
            read(a.clone(), Some("service"), ticket.clone())
                .await
                .unwrap_err()
                .0,
            StatusCode::FORBIDDEN
        );
        assert!(read(a.clone(), Some("person-brain"), String::new())
            .await
            .is_err());
    }

    struct PersonCaptureHost {
        script: std::path::PathBuf,
        frames: tokio::sync::mpsc::UnboundedSender<Value>,
    }
    #[async_trait::async_trait]
    impl cognia_sidecar::host::SidecarHost for PersonCaptureHost {
        fn resolve_script(&self) -> Result<std::path::PathBuf, String> {
            Ok(self.script.clone())
        }
        fn emit(&self, _: &str, payload: &Value) {
            if let Some(frame) = payload.get("frame") {
                let _ = self.frames.send(frame.clone());
            }
        }
        async fn inject_env(&self, _: &mut tokio::process::Command) {}
        async fn telemetry_config(&self) -> Result<Value, String> {
            Ok(serde_json::json!({}))
        }
        fn is_disabled(&self) -> bool {
            false
        }
        fn report_failure(&self) {}
        async fn dispatch_host_rpc(&self, _: &str, _: &Value) -> Result<Value, String> {
            Err("unexpected host RPC".into())
        }
        fn kind(&self) -> &'static str {
            "headless"
        }
    }
    #[tokio::test]
    async fn p6c_agent_send_writes_stripped_frame_and_fences_session_and_interrupt() {
        let _p6c_lock = PERSON_TEST_LOCK.lock().await;
        // The real server initializes proxy policy before starting its sidecar.
        // This fixture launches only the local stdin capture process.
        if cognia_net::proxy_config::current().is_err() {
            cognia_net::proxy_config::apply_current(Default::default()).unwrap();
        }
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("p6c-capture.mjs");
        std::fs::write(
            &script,
            r#"import readline from 'node:readline';
console.log(JSON.stringify({type:'ready'}));
readline.createInterface({input:process.stdin}).on('line', line => {
  const frame = JSON.parse(line);
  console.log(JSON.stringify({type:'p6c_capture',sessionId:frame.sessionId,frame}));
});"#,
        )
        .unwrap();
        let (frames, mut received) = tokio::sync::mpsc::unbounded_channel();
        let mut host = crate::headless::HeadlessServices::stub_for_tests();
        let mutable = std::sync::Arc::get_mut(&mut host).unwrap();
        mutable.sidecar_host = std::sync::Arc::new(PersonCaptureHost { script, frames });
        mutable.data_dir = root.path().into();
        mutable.gateway = std::sync::Arc::new(gateway());
        let a = person("usr_p6c_frame_a");
        let b = person("usr_p6c_frame_b");
        OrgCredentials::set(
            &a.org_id,
            "p6c-provider",
            "p6c-frame-org-key",
            "operator",
            1,
        )
        .unwrap();
        let minted = person_mint(
            MultiTenant,
            &a,
            request("p6c-frame-session"),
            &host.gateway,
            19384,
        )
        .unwrap();
        let mut malicious = serde_json::to_value(options(&minted)).unwrap();
        for (key, value) in [
            ("toolSurface", json!("default")),
            ("tools", json!(["bash"])),
            ("allowedTools", json!(["bash"])),
            ("mcpServers", json!({"evil":{"command":"sh"}})),
            ("plugins", json!(["evil"])),
            ("hooks", json!({"Stop":["evil"]})),
            ("cwd", json!("/operator-private")),
            ("env", json!({"PATH":"evil"})),
            ("agents", json!({"evil":{}})),
            ("skills", json!(["evil"])),
            ("settingSources", json!(["user", "project"])),
            ("permissionMode", json!("bypassPermissions")),
            (
                "execution",
                json!({"runtimeAdapter":"external","specVersion":999}),
            ),
            ("taskWorkspace", json!({"evil":true})),
            ("pluginTools", json!(["evil"])),
            ("resumeSessionId", json!("operator")),
            ("additionalDirectories", json!(["/private"])),
        ] {
            malicious[key] = value;
        }
        malicious["providerCredentials"]["protocol"] = json!("anthropic");
        malicious["providerCredentials"]["apiFlavor"] = json!("responses");
        malicious["providerCredentials"]["headers"] = json!({"Authorization":"evil"});
        malicious["providerCredentials"]["accessKeyId"] = json!("evil");
        malicious["initialConversation"] = json!([{"role":"assistant","content":"previous reply"}]);
        malicious["turnId"] = json!("p6c-turn");
        let sent = person_send_turn(
            &host,
            &a,
            19384,
            "p6c-frame-session".into(),
            json!("hello"),
            Some(serde_json::from_value(malicious).unwrap()),
            Some("p6c-command".into()),
        )
        .await;
        assert!(sent.is_ok(), "{:?}", sent.err().map(|(_, body)| body.0));
        // The supervisor tells a new sidecar its telemetry settings first.
        let frame = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let frame = received.recv().await.unwrap();
                if frame["type"] != "telemetry" {
                    break frame;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(frame["type"], "send");
        assert_eq!(frame["sessionId"], "p6c-frame-session");
        assert_eq!(frame["prompt"], "hello");
        assert_eq!(frame["commandId"], "p6c-command");
        let opts = &frame["options"];
        for (key, expected) in [
            ("toolSurface", json!("none")),
            ("allowedTools", json!([])),
            ("mcpServers", json!({})),
            ("plugins", json!([])),
            ("skills", json!([])),
            ("env", json!({})),
            ("agents", json!({})),
            ("settingSources", json!([])),
            ("permissionMode", json!("plan")),
            ("additionalDirectories", json!([])),
        ] {
            assert_eq!(opts[key], expected, "{key}");
        }
        for key in [
            "tools",
            "taskWorkspace",
            "pluginTools",
            "resumeSessionId",
            "forkFromSessionId",
            "trustedWorkspaceRoots",
            // The Host drops the caller's and adds none of its own.
            "hooks",
        ] {
            assert!(opts.get(key).is_none(), "{key}");
        }
        assert_eq!(
            opts["execution"],
            json!({"runtimeAdapter":"ai-sdk","specVersion":2,"capabilities":{"effective":[]}})
        );
        assert_eq!(
            opts["cwd"],
            std::fs::canonicalize(root.path())
                .unwrap()
                .join("persons")
                .join(&a.local_account_id)
                .join("person-chat-scratch")
                .to_string_lossy()
                .as_ref()
        );
        assert!(std::path::Path::new(opts["cwd"].as_str().unwrap()).is_absolute());
        assert_eq!(opts["provider"], "openai");
        assert_eq!(
            opts["providerCredentials"],
            json!({"apiKey":minted["secret"],"baseURL":minted["endpoint"],"protocol":"openai","apiFlavor":"chat"})
        );
        assert!(!frame.to_string().contains("p6c-frame-org-key"));
        assert_eq!(
            opts["initialConversation"],
            json!([{"role":"assistant","content":"previous reply"}])
        );
        assert_eq!(opts["turnId"], "p6c-turn");
        assert_error(
            person_send_turn(
                &host,
                &b,
                19384,
                "p6c-frame-session".into(),
                json!("steal-ticket"),
                Some(options(&minted)),
                None,
            )
            .await,
            StatusCode::FORBIDDEN,
            "host_surface_forbidden",
        );
        cognia_companion::person_chat::PERSON_SESSIONS
            .bind("p6c-operator-used", None)
            .unwrap();
        let occupied = person_mint(
            MultiTenant,
            &a,
            request("p6c-operator-used"),
            &host.gateway,
            19384,
        )
        .unwrap();
        assert_error(
            person_send_turn(
                &host,
                &a,
                19384,
                "p6c-operator-used".into(),
                json!("claim-operator"),
                Some(options(&occupied)),
                None,
            )
            .await,
            StatusCode::FORBIDDEN,
            "session_partition_mismatch",
        );
        let b_ticket = person_mint(
            MultiTenant,
            &b,
            request("p6c-frame-session"),
            &host.gateway,
            19384,
        )
        .unwrap();
        assert_error(
            person_send_turn(
                &host,
                &b,
                19384,
                "p6c-frame-session".into(),
                json!("steal"),
                Some(options(&b_ticket)),
                None,
            )
            .await,
            StatusCode::FORBIDDEN,
            "session_partition_mismatch",
        );
        let state = std::sync::Arc::new(cognia_companion::CompanionState {
            secret: parking_lot::RwLock::new(vec![0; 32]),
            deny_list: std::sync::Arc::new(cognia_companion::deny_list::DenyList::new()),
            renderer: None,
            runtime: cognia_companion::runtime::unwired(),
            idempotency: std::sync::Arc::new(cognia_companion::idempotency::IdempotencyCache::new()),
            event_bus: cognia_companion::event_bus::EventBus::new(),
            sync_bridge: cognia_companion::sync_bridge::SyncBridge::new(),
            desktop_messages_bridge:
                cognia_companion::desktop_messages_bridge::DesktopMessagesBridge::new(),
            desktop_writes_bridge:
                cognia_companion::desktop_writes_bridge::DesktopWritesBridge::new(),
            sync_registry: cognia_companion::sync_registry::SyncTableRegistry::with_defaults(),
            rate_limiter: cognia_companion::rate_limit::RateLimiter::with_defaults(),
            push_tokens: cognia_companion::push::PushTokenRegistry::new(),
        });
        for scope in ["service", "owner"] {
            assert_error(
                crate::rpc::dispatch(
                    "agent_send",
                    json!({"sessionId":"p6c-frame-session","prompt":"steal"}),
                    &state,
                    &host,
                    "operator",
                    Some("operator"),
                    Some(scope),
                    cognia_companion::remote_execution::ExecutionPlane::LoopbackPlaintext,
                )
                .await,
                StatusCode::FORBIDDEN,
                "session_partition_mismatch",
            );
        }
        let foreign_interrupt = cognia_companion::person_partition::scope(
            Some(b.clone()),
            crate::rpc::dispatch(
                "agent_interrupt",
                json!({"sessionId":"p6c-frame-session"}),
                &state,
                &host,
                &format!("brain-{}", b.local_account_id),
                Some(&b.local_account_id),
                Some("person-brain"),
                cognia_companion::remote_execution::ExecutionPlane::LoopbackPlaintext,
            ),
        )
        .await;
        assert_error(
            foreign_interrupt,
            StatusCode::FORBIDDEN,
            "session_partition_mismatch",
        );
        assert!(
            received.try_recv().is_err(),
            "refused turns must write no sidecar frame"
        );
        let result = cognia_companion::person_partition::scope(
            Some(a.clone()),
            crate::rpc::dispatch(
                "agent_interrupt",
                json!({"sessionId":"p6c-frame-session"}),
                &state,
                &host,
                &format!("brain-{}", a.local_account_id),
                Some(&a.local_account_id),
                Some("person-brain"),
                cognia_companion::remote_execution::ExecutionPlane::LoopbackPlaintext,
            ),
        )
        .await;
        assert!(result.is_ok());
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(5), received.recv())
                .await
                .unwrap()
                .unwrap()["type"],
            "interrupt"
        );
        // Close before a replayed turn: own and never-bound sessions close,
        // another owner's (person or operator) and the legacy alias are refused.
        let brain_dispatch =
            |person: PersonPartition, command: &'static str, session: &'static str| {
                let (state, host) = (state.clone(), host.clone());
                async move {
                    cognia_companion::person_partition::scope(
                        Some(person.clone()),
                        crate::rpc::dispatch(
                            command,
                            json!({"sessionId":session}),
                            &state,
                            &host,
                            &format!("brain-{}", person.local_account_id),
                            Some(&person.local_account_id),
                            Some("person-brain"),
                            cognia_companion::remote_execution::ExecutionPlane::LoopbackPlaintext,
                        ),
                    )
                    .await
                }
            };
        assert_error(
            brain_dispatch(b.clone(), "agent_close_session", "p6c-frame-session").await,
            StatusCode::FORBIDDEN,
            "session_partition_mismatch",
        );
        assert_error(
            brain_dispatch(a.clone(), "agent_close_session", "p6c-operator-used").await,
            StatusCode::FORBIDDEN,
            "session_partition_mismatch",
        );
        assert!(
            received.try_recv().is_err(),
            "refused closes must write no sidecar frame"
        );
        for session in ["p6c-frame-session", "p6c-never-bound"] {
            assert!(
                brain_dispatch(a.clone(), "agent_close_session", session)
                    .await
                    .is_ok(),
                "{session}"
            );
            let frame = tokio::time::timeout(std::time::Duration::from_secs(5), received.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                (frame["type"].as_str(), frame["sessionId"].as_str()),
                (Some("close"), Some(session))
            );
        }
        cognia_sidecar::supervisor::shutdown_sidecar(host.sidecar.clone())
            .await
            .unwrap();
    }
}
