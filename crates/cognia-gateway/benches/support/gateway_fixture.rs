//! An in-process gateway over one loopback upstream, shared by the
//! closed-loop bench (`gateway_e2e`), the arrival-rate bench
//! (`gateway_arrival`) and `tests/arrival_contract.rs`.

use std::sync::Arc;

use axum::http::StatusCode;
use cognia_gateway::api_keys::GatewayApiKey;
use cognia_gateway::concurrency::ConcurrencyLimiter;
use cognia_gateway::cooldown::KeyCooldownMap;
use cognia_gateway::execute::KeyRotationMap;
use cognia_gateway::host::NoopGatewayHost;
use cognia_gateway::lease::CredentialLeaseMap;
use cognia_gateway::route_planner::RoutePlannerState;
use cognia_gateway::route_ticket::{InMemoryTicketMetaStore, RouteTicketRegistry};
use cognia_gateway::server::{spawn_server, RequestObserver, ServerHandle};
use cognia_gateway::snapshot::RoutingSnapshot;
use cognia_gateway::types::GatewayConfig;
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use serde_json::{json, Value};

use super::load_contract::{GatewayLimits, GatewayPath};
use super::responses::Protocol;

pub const GATEWAY_SECRET: &str = "sk-cognia-benchmark-benchmark-benchmark-benchmark-benchmark";

impl GatewayPath {
    pub fn name(self) -> &'static str {
        match self {
            Self::BufferedOpenai => "buffered-openai",
            Self::StreamingOpenai => "streaming-openai",
            Self::StreamingTranslatedAnthropic => "streaming-translated-anthropic",
        }
    }

    pub fn gateway_path(self) -> &'static str {
        match self {
            Self::StreamingTranslatedAnthropic => "/v1/messages",
            Self::BufferedOpenai | Self::StreamingOpenai => "/v1/chat/completions",
        }
    }

    pub fn direct_path(self) -> &'static str {
        "/v1/chat/completions"
    }

    pub fn streams(self) -> bool {
        !matches!(self, Self::BufferedOpenai)
    }

    /// What the upstream answers this path's request with.
    pub fn direct_protocol(self) -> Protocol {
        match self {
            Self::BufferedOpenai => Protocol::OpenAiBuffered,
            Self::StreamingOpenai | Self::StreamingTranslatedAnthropic => Protocol::OpenAiStream,
        }
    }

    /// What the gateway answers it with: `/v1/messages` translates to Anthropic.
    pub fn gateway_protocol(self) -> Protocol {
        match self {
            Self::StreamingTranslatedAnthropic => Protocol::AnthropicStream,
            Self::BufferedOpenai | Self::StreamingOpenai => self.direct_protocol(),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SnapshotScale {
    Small,
    Large,
}

impl SnapshotScale {
    pub fn dimensions(self) -> (usize, usize, usize) {
        match self {
            Self::Small => (1, 1, 1),
            Self::Large => (32, 128, 4),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Small => "small",
            Self::Large => "large",
        }
    }
}

/// Limits wide enough that the gateway never refuses: the closed-loop bench
/// measures proxy overhead, not admission.
pub fn unlimited() -> GatewayLimits {
    GatewayLimits {
        rate_limit_per_min: 1_000_000,
        max_concurrent_per_key: 0,
        max_concurrent_per_upstream_key: 0,
        concurrency_wait_ms: GatewayConfig::default().concurrency_wait_ms,
    }
}

struct NoopObserver;

impl RequestObserver for NoopObserver {
    fn on_call(&self, _route: &str, _status: StatusCode, _remote_ip: std::net::IpAddr) {}
}

pub struct GatewayFixture {
    pub port: u16,
    _handle: ServerHandle,
}

pub async fn start_gateway(
    upstream: std::net::SocketAddr,
    scale: SnapshotScale,
    limits: &GatewayLimits,
) -> GatewayFixture {
    let config = Arc::new(RwLock::new(GatewayConfig {
        port: 0,
        rate_limit_per_min: limits.rate_limit_per_min,
        max_concurrent_per_key: limits.max_concurrent_per_key,
        max_concurrent_per_upstream_key: limits.max_concurrent_per_upstream_key,
        concurrency_wait_ms: limits.concurrency_wait_ms,
        ..GatewayConfig::default()
    }));
    let keys = Arc::new(RwLock::new(vec![GatewayApiKey {
        owner_account_id: None,
        id: "benchmark-key".into(),
        name: "Benchmark".into(),
        secret: GATEWAY_SECRET.into(),
        model_allowlist: Vec::new(),
        scopes: Vec::new(),
        expires_at_ms: None,
        enabled: true,
        rate_limit_per_min: None,
        quota_tokens: None,
        quota_used_tokens: 0,
        created_at_ms: 0,
        last_used_at_ms: None,
    }]));
    let snapshot = Arc::new(RwLock::new(Some(snapshot(upstream, scale))));
    let handle = spawn_server(
        Arc::new(NoopGatewayHost),
        config,
        keys,
        snapshot,
        Arc::new(Mutex::new(std::collections::HashMap::new())),
        Arc::new(KeyRotationMap::default()),
        Arc::new(RoutePlannerState::default()),
        Arc::new(KeyCooldownMap::default()),
        Arc::new(ConcurrencyLimiter::default()),
        Arc::new(NoopObserver),
        Arc::new(RouteTicketRegistry::new(Arc::new(
            InMemoryTicketMetaStore::default(),
        ))),
        Arc::new(CredentialLeaseMap::default()),
    )
    .await
    .expect("start benchmark gateway");
    GatewayFixture {
        port: handle.bound_port,
        _handle: handle,
    }
}

fn snapshot(upstream: std::net::SocketAddr, scale: SnapshotScale) -> RoutingSnapshot {
    let (provider_count, alias_count, candidates_per_alias) = scale.dimensions();
    let providers: Vec<Value> = (0..provider_count)
        .map(|index| {
            json!({
                "id": format!("provider-{index}"),
                "protocol": "openai",
                "baseUrl": format!("http://{upstream}/v1"),
                "apiKey": format!("upstream-key-{index}"),
                "enabled": true,
                "models": [format!("model-{index}")],
                "deploymentId": format!("provider-{index}")
            })
        })
        .collect();
    let aliases: Vec<Value> = (0..alias_count)
        .map(|alias| {
            let entries: Vec<Value> = (0..candidates_per_alias)
                .map(|offset| {
                    let provider = (alias + offset) % provider_count;
                    json!({
                        "providerId": format!("provider-{provider}"),
                        "modelId": format!("model-{provider}"),
                        "weight": candidates_per_alias - offset
                    })
                })
                .collect();
            json!({
                "alias": format!("route-{alias}"),
                "distribution": "weighted",
                "entries": entries
            })
        })
        .collect();
    let candidate_aliases: Vec<String> = (0..alias_count)
        .map(|index| format!("route-{index}"))
        .collect();
    let snapshot: RoutingSnapshot = serde_json::from_value(json!({
        "aliases": aliases,
        "providers": providers,
        "generatedAtMs": 1,
        "profileVersion": 1,
        "authority": "renderer",
        "routingPolicy": {
            "schemaVersion": 2,
            "policyRevision": format!("benchmark-{}", scale.name()),
            "auto": {
                "modelId": "auto",
                "strategy": "balanced",
                "candidateAliases": candidate_aliases
            },
            "maxFallbackAttempts": candidates_per_alias
        }
    }))
    .expect("valid benchmark snapshot shape");
    snapshot.validate().expect("valid benchmark routing policy");
    snapshot
}

pub fn request_body(path: GatewayPath, bytes: usize, max_tokens: u32) -> Value {
    let content = "x".repeat(bytes.saturating_sub(256));
    match path {
        GatewayPath::StreamingTranslatedAnthropic => json!({
            "model": "route-0",
            "max_tokens": max_tokens,
            "stream": true,
            "messages": [{ "role": "user", "content": content }]
        }),
        GatewayPath::BufferedOpenai | GatewayPath::StreamingOpenai => json!({
            "model": "route-0",
            "max_tokens": max_tokens,
            "stream": path.streams(),
            "messages": [{ "role": "user", "content": content }]
        }),
    }
}
