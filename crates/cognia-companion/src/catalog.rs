//! Runtime discovery of the command contract (ADR-0175).
//!
//! `GET /api/catalog` (device plane) and `GET /internal/catalog` (service
//! plane) list the commands the caller may dispatch, as the contract describes
//! them. Devices used to ship all 1,325 descriptors and guess. The device list
//! is filtered with the same predicate dispatch uses
//! (`remote_execution::CommandAdmission`), so the catalog can never advertise
//! what dispatch would refuse, and a command a device cannot find here is one
//! it would be refused.
//!
//! The strong ETag is the catalog hash and a fingerprint of what this answer
//! lists: every admitted command's descriptor and the schemas of its plane. The
//! catalog hash alone covers neither the descriptors nor the device-plane
//! schemas, and two devices with different grants see different lists, so none
//! of these changes may answer 304 with a stale document.
//!
//! The embedded contract is a few megabytes of JSON that cannot change while
//! the process runs, so it is cut into ready-to-send pieces once ([`index`]).
//! A request reads the caller's grants and sends the pieces it may see.
//!
//! A device reached only through its relay room reads the same document as
//! `catalog-get` control frames (`signaling::dispatch`), filtered for the
//! WebRTC transport and cut into pages ([`relay_catalog_page`]): the relay
//! carries at most one MiB per message, and the whole document is larger.

// Handlers here answer failures as `cognia_problem::Problem`, the one RFC 9457
// document every companion plane returns (ADR-0175), by value, the way
// `remote_execution` does. Boxing it would change every signature on the
// plane for an allocation on the error path only.
#![allow(clippy::result_large_err)]

use axum::{
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use cognia_problem::Problem;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{value::RawValue, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

use super::command_manifest::{self, CommandDescriptor, CATALOG_HASH, CONTRACT_VERSION};
use super::middleware::DeviceContext;
use super::remote_execution::{CommandAdmission, ExecutionTransport};

/// Who a catalog describes the commands for. The planes accept different
/// arguments for some commands (ADR-0175), so they list different schemas.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Plane {
    Device,
    Service,
}

/// The document both planes answer with. Mirrors `CommandCatalog` in the
/// generated specifications.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CommandCatalog<'a> {
    contract_version: u32,
    catalog_hash: &'static str,
    plane: Plane,
    commands: Vec<&'static CommandDescriptor>,
    schemas: Schemas<'a>,
}

impl<'a> CommandCatalog<'a> {
    fn new(plane: Plane, entries: &'a [&'a Entry]) -> Self {
        Self {
            contract_version: CONTRACT_VERSION,
            catalog_hash: CATALOG_HASH,
            plane,
            commands: entries.iter().map(|entry| entry.descriptor).collect(),
            schemas: Schemas { plane, entries },
        }
    }
}

/// `{ "<command>": { "input": …, "output": … } }`.
struct Schemas<'a> {
    plane: Plane,
    entries: &'a [&'a Entry],
}

impl Serialize for Schemas<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(
            self.entries
                .iter()
                .map(|entry| (&entry.descriptor.name, &entry.on(self.plane).schemas)),
        )
    }
}

/// One remote command as discovery describes it.
struct Entry {
    descriptor: &'static CommandDescriptor,
    service: Described,
    /// Only for a command whose device-plane arguments differ.
    device: Option<Described>,
}

/// What one plane is told about a command, and its identity.
struct Described {
    schemas: Box<RawValue>,
    /// Of the descriptor and the schemas: every byte the answer says about
    /// this command.
    digest: [u8; 32],
    /// Serialized size of the descriptor and the schemas together.
    bytes: usize,
}

impl Entry {
    fn on(&self, plane: Plane) -> &Described {
        match plane {
            Plane::Device => self.device.as_ref().unwrap_or(&self.service),
            Plane::Service => &self.service,
        }
    }
}

/// Every remote command, in contract order.
fn index() -> &'static [Entry] {
    static INDEX: Lazy<Vec<Entry>> = Lazy::new(|| {
        build_index(
            command_manifest::remote_command_names().iter().map(|name| {
                command_manifest::descriptor(name)
                    .expect("remote command names resolve to descriptors")
            }),
            cognia_headless_contract::EMBEDDED_CATALOG_BYTES,
            cognia_headless_contract::EMBEDDED_DEVICE_PLANE_OVERRIDES_BYTES,
        )
        .expect("the embedded contract describes every remote command")
    });
    &INDEX
}

fn build_index(
    descriptors: impl Iterator<Item = &'static CommandDescriptor>,
    catalog: &[u8],
    device_overrides: &[u8],
) -> Result<Vec<Entry>, serde_json::Error> {
    #[derive(Deserialize)]
    struct Catalog {
        commands: Vec<Schema>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Schema {
        name: String,
        input_schema: Value,
        output_schema: Value,
    }
    #[derive(Deserialize)]
    struct Overrides {
        commands: HashMap<String, Override>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Override {
        input_schema: Value,
    }
    fn describe(
        descriptor: &CommandDescriptor,
        input: &Value,
        output: &Value,
    ) -> Result<Described, serde_json::Error> {
        let described = serde_json::to_vec(descriptor)?;
        let schemas =
            serde_json::value::to_raw_value(&serde_json::json!({ "input": input, "output": output }))?;
        let mut digest = Sha256::new();
        digest.update(&described);
        digest.update(schemas.get());
        Ok(Described {
            bytes: described.len() + schemas.get().len(),
            digest: digest.finalize().into(),
            schemas,
        })
    }
    let catalog: Catalog = serde_json::from_slice(catalog)?;
    let overrides: Overrides = serde_json::from_slice(device_overrides)?;
    let schemas: HashMap<&str, &Schema> = catalog
        .commands
        .iter()
        .map(|schema| (schema.name.as_str(), schema))
        .collect();
    descriptors
        .map(|descriptor| -> Result<Entry, serde_json::Error> {
            let schema = schemas.get(descriptor.name.as_str()).ok_or_else(|| {
                <serde_json::Error as serde::de::Error>::custom(format!(
                    "no schemas for {}",
                    descriptor.name
                ))
            })?;
            Ok(Entry {
                descriptor,
                service: describe(descriptor, &schema.input_schema, &schema.output_schema)?,
                device: overrides
                    .commands
                    .get(&descriptor.name)
                    .map(|change| describe(descriptor, &change.input_schema, &schema.output_schema))
                    .transpose()?,
            })
        })
        .collect()
}

/// `GET /api/catalog`. Authenticated by `require_device_access`, like `whoami`.
pub(crate) async fn device_catalog_handler(
    Extension(context): Extension<DeviceContext>,
    headers: HeaderMap,
) -> Response {
    respond(
        &headers,
        Plane::Device,
        admitted(index(), &context, ExecutionTransport::Http),
    )
}

/// `GET /internal/catalog`. Authenticated by `require_service_jwt`.
pub(crate) async fn internal_catalog_handler(
    Extension(context): Extension<DeviceContext>,
    headers: HeaderMap,
) -> Response {
    respond(
        &headers,
        Plane::Service,
        admitted(index(), &context, ExecutionTransport::Internal),
    )
}

/// The remote commands this principal may dispatch over `transport`, in
/// contract order.
fn admitted<'a>(
    index: &'a [Entry],
    principal: &DeviceContext,
    transport: ExecutionTransport,
) -> Result<Vec<&'a Entry>, Problem> {
    let admission =
        CommandAdmission::load(principal, transport, &uuid::Uuid::new_v4().to_string())?;
    Ok(index
        .iter()
        .filter(|entry| admission.admits(entry.descriptor))
        .collect())
}

/// The strong validator for one answer.
fn etag(plane: Plane, entries: &[&Entry]) -> String {
    let mut digest = Sha256::new();
    for entry in entries {
        digest.update(entry.on(plane).digest);
    }
    let fingerprint = hex::encode(digest.finalize());
    format!("\"{CATALOG_HASH}.{}\"", &fingerprint[..16])
}

/// The validators an `If-None-Match` header presents. Weak markers are
/// stripped: the catalog is byte-for-byte a function of the tag, so a weak
/// match is as good as a strong one here.
fn presented_etags(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .filter(|tag| !tag.is_empty())
        .map(|tag| tag.strip_prefix("W/").unwrap_or(tag).to_string())
        .collect()
}

/// The control method a `catalog-get` frame names. Not a command: an older
/// Host dispatches it as one and answers `unknown_command`, which is how a
/// client tells that Host apart.
pub const RELAY_CATALOG_METHOD: &str = "host.catalog.get";

/// Bytes one relay catalog page may carry. Well under the framing's one MiB
/// message limit, so a page never fails to send for its size.
pub const RELAY_CATALOG_PAGE_BYTES: usize = 384 * 1024;

/// One page of the catalog read over the relay. The pages together are the
/// `GET /api/catalog` document for the WebRTC transport: same commands in the
/// same order, same schemas. `etag` is the tag of the whole list; a client that
/// sees it change between pages started reading a different list.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RelayCatalogPage<'a> {
    #[serde(flatten)]
    catalog: CommandCatalog<'a>,
    etag: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<usize>,
}

/// Answer one `catalog-get` frame: `params.cursor` (default 0) is the index
/// of the first command, and the page ends before the command that would
/// take it past [`RELAY_CATALOG_PAGE_BYTES`] (one command at least).
pub(crate) fn relay_catalog_page(
    principal: &DeviceContext,
    method: &str,
    params: &Value,
) -> Result<Value, Problem> {
    if method != RELAY_CATALOG_METHOD {
        return Err(Problem::new(
            400,
            "invalid_catalog_request",
            "catalog-get names the host.catalog.get method",
        ));
    }
    let cursor = match params.get("cursor") {
        None | Some(Value::Null) => 0,
        Some(value) => value
            .as_u64()
            .and_then(|cursor| usize::try_from(cursor).ok())
            .ok_or_else(|| {
                Problem::new(400, "invalid_catalog_request", "cursor is a command index")
            })?,
    };
    relay_page(
        &admitted(index(), principal, ExecutionTransport::WebRtc)?,
        cursor,
    )
}

fn relay_page(entries: &[&Entry], cursor: usize) -> Result<Value, Problem> {
    let Some(rest) = entries.get(cursor..) else {
        return Err(Problem::new(
            400,
            "invalid_catalog_request",
            "cursor is past the end of the catalog",
        ));
    };
    let mut bytes = 0;
    let fitting = rest
        .iter()
        .take_while(|entry| {
            // The name is the schema's key; the rest is `"":,` and the comma
            // between two commands.
            bytes += entry.on(Plane::Device).bytes + entry.descriptor.name.len() + 5;
            bytes <= RELAY_CATALOG_PAGE_BYTES
        })
        .count();
    let end = cursor + fitting.max(1).min(rest.len());
    serde_json::to_value(RelayCatalogPage {
        catalog: CommandCatalog::new(Plane::Device, &entries[cursor..end]),
        etag: etag(Plane::Device, entries),
        next_cursor: (end < entries.len()).then_some(end),
    })
    .map_err(|_| Problem::new(500, "catalog_unavailable", "catalog page did not serialize"))
}

fn respond(
    headers: &HeaderMap,
    plane: Plane,
    entries: Result<Vec<&Entry>, Problem>,
) -> Response {
    let entries = match entries {
        Ok(entries) => entries,
        Err(problem) => return problem.into_response(),
    };
    let tag = etag(plane, &entries);
    let cache_headers = [
        (header::ETAG, tag.clone()),
        (header::CACHE_CONTROL, "private, no-cache".to_string()),
        (
            header::VARY,
            format!("authorization, {}", header::IF_NONE_MATCH),
        ),
    ];
    if presented_etags(headers)
        .iter()
        .any(|presented| presented == &tag || presented == "*")
    {
        return (StatusCode::NOT_MODIFIED, cache_headers).into_response();
    }
    (
        StatusCode::OK,
        cache_headers,
        Json(CommandCatalog::new(plane, &entries)),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::command_manifest::{CommandTarget, CommandTransport};
    use axum::http::HeaderValue;
    use tower::ServiceExt as _;

    const SECRET: &[u8] = b"test-secret-32-bytes-exactly____";
    const ACCOUNT_ID: &str = "local_acct_a";

    fn principal(scope: &str, capabilities: Option<Vec<&str>>) -> DeviceContext {
        DeviceContext {
            device_id: "device-a".to_string(),
            tenant_id: ACCOUNT_ID.to_string(),
            scope: scope.to_string(),
            granted_scopes: Vec::new(),
            authorization_capabilities: capabilities
                .map(|list| list.into_iter().map(str::to_owned).collect()),
        }
    }

    fn test_state() -> crate::SharedState {
        use crate::{
            deny_list::DenyList, event_bus::EventBus, idempotency::IdempotencyCache, CompanionState,
        };
        std::sync::Arc::new(CompanionState {
            secret: parking_lot::RwLock::new(SECRET.to_vec()),
            deny_list: std::sync::Arc::new(DenyList::new()),
            renderer: None,
            runtime: crate::runtime::unwired(),
            idempotency: std::sync::Arc::new(IdempotencyCache::new()),
            event_bus: EventBus::new(),
            sync_bridge: crate::sync_bridge::SyncBridge::new(),
            desktop_messages_bridge: crate::desktop_messages_bridge::DesktopMessagesBridge::new(),
            desktop_writes_bridge: crate::desktop_writes_bridge::DesktopWritesBridge::new(),
            sync_registry: crate::sync_registry::SyncTableRegistry::with_defaults(),
            rate_limiter: crate::rate_limit::RateLimiter::with_defaults(),
            push_tokens: crate::push::PushTokenRegistry::new(),
        })
    }

    async fn get(
        router: &axum::Router,
        path: &str,
        bearer: Option<&str>,
        if_none_match: Option<&str>,
    ) -> axum::response::Response {
        let mut builder = axum::http::Request::builder().method("GET").uri(path);
        if let Some(bearer) = bearer {
            builder = builder.header("authorization", format!("Bearer {bearer}"));
        }
        if let Some(tag) = if_none_match {
            builder = builder.header("if-none-match", tag);
        }
        let mut request = builder.body(axum::body::Body::empty()).unwrap();
        request
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                [127, 0, 0, 1],
                34567,
            ))));
        router.clone().oneshot(request).await.unwrap()
    }

    async fn body_json(response: axum::response::Response) -> Value {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    /// The service principal on the internal transport is the whole remote
    /// set, in contract order. This is the list the Brain validates against.
    #[test]
    fn service_principal_sees_every_remote_command_in_contract_order() {
        let commands = admitted(index(), &principal("service", None), ExecutionTransport::Internal)
            .expect("no store is consulted for the service principal");
        let names: Vec<&str> = commands
            .iter()
            .map(|entry| entry.descriptor.name.as_str())
            .collect();
        assert_eq!(names, command_manifest::remote_command_names());
    }

    /// A device sees only what dispatch would admit for it: execution and
    /// host-admin targets with the HTTP transport, and only those whose
    /// capability its authorization snapshot grants. Service-target commands
    /// never appear, and neither does a granted command on a transport the
    /// contract does not list.
    #[test]
    fn device_catalog_equals_what_dispatch_admits() {
        let granted = ["sessions.read", "host.observe"];
        let device = principal("device", Some(granted.to_vec()));
        let commands = admitted(index(), &device, ExecutionTransport::Http)
            .expect("an authorization snapshot needs no store");
        assert!(!commands.is_empty());
        for command in commands.iter().map(|entry| entry.descriptor) {
            assert!(
                matches!(
                    command.target,
                    CommandTarget::Execution | CommandTarget::HostAdmin
                ),
                "{} target",
                command.name
            );
            assert!(
                command.transports.contains(&CommandTransport::Http),
                "{} transport",
                command.name
            );
            assert!(
                granted.contains(&command.capability.as_str()),
                "{} capability {}",
                command.name,
                command.capability
            );
        }
        let expected = command_manifest::commands()
            .iter()
            .filter(|c| {
                matches!(
                    c.target,
                    CommandTarget::Execution | CommandTarget::HostAdmin
                )
            })
            .filter(|c| c.transports.contains(&CommandTransport::Http))
            .filter(|c| granted.contains(&c.capability.as_str()))
            .count();
        assert_eq!(commands.len(), expected);

        // No grants, no commands. The predicate is the dispatch predicate, so
        // an empty snapshot is authoritative rather than a fallback to the store.
        let none = admitted(
            index(),
            &principal("device", Some(Vec::new())),
            ExecutionTransport::Http,
        )
        .unwrap();
        assert!(none.is_empty());
    }

    #[test]
    fn etag_names_the_catalog_and_tracks_the_admitted_set() {
        let all = admitted(index(), &principal("service", None), ExecutionTransport::Internal)
            .unwrap();
        for plane in [Plane::Device, Plane::Service] {
            let full = etag(plane, &all);
            assert!(full.starts_with(&format!("\"{CATALOG_HASH}.")));
            assert_ne!(full, etag(plane, &all[..all.len() / 2]));
            assert_eq!(etag(plane, &all), full, "deterministic");
        }
        assert_ne!(
            etag(Plane::Device, &all),
            etag(Plane::Service, &all),
            "the planes describe some commands differently"
        );
    }

    /// The tag covers every byte of the answer, also the parts the catalog hash
    /// does not: a device that stored the old document must not be told
    /// "unchanged" after a release changes only its own argument shape or only
    /// a descriptor.
    #[tokio::test]
    async fn a_change_outside_the_catalog_hash_still_changes_the_device_tag() {
        let descriptors = || {
            ["git_status", "host_feature_manifest"]
                .map(|name| command_manifest::descriptor(name).unwrap())
        };
        let build = |descriptors: [&'static CommandDescriptor; 2], overrides: &Value| {
            build_index(
                descriptors.into_iter(),
                cognia_headless_contract::EMBEDDED_CATALOG_BYTES,
                &serde_json::to_vec(overrides).unwrap(),
            )
            .unwrap()
        };
        let overrides: Value =
            serde_json::from_slice(cognia_headless_contract::EMBEDDED_DEVICE_PLANE_OVERRIDES_BYTES)
                .unwrap();
        let before = build(descriptors(), &overrides);
        let before: Vec<&Entry> = before.iter().collect();

        let mut changed = overrides.clone();
        changed["commands"]["git_status"]["inputSchema"]["properties"]["workspaceId"]
            ["maxLength"] = 1234.into();
        let override_changed = build(descriptors(), &changed);
        let override_changed: Vec<&Entry> = override_changed.iter().collect();

        let mut widened = descriptors();
        let mut descriptor = widened[0].clone();
        descriptor.long_running = !descriptor.long_running;
        widened[0] = Box::leak(Box::new(descriptor));
        let descriptor_changed = build(widened, &overrides);
        let descriptor_changed: Vec<&Entry> = descriptor_changed.iter().collect();

        let mut headers = HeaderMap::new();
        headers.insert(
            header::IF_NONE_MATCH,
            etag(Plane::Device, &before).parse().unwrap(),
        );
        let status = |entries: &[&Entry]| {
            respond(&headers, Plane::Device, Ok(entries.to_vec())).status()
        };
        assert_eq!(status(&before), StatusCode::NOT_MODIFIED);
        assert_eq!(status(&override_changed), StatusCode::OK);
        assert_eq!(status(&descriptor_changed), StatusCode::OK);
        let page = relay_page(&override_changed, 0).unwrap();
        assert_eq!(page["etag"], etag(Plane::Device, &override_changed));
        assert_eq!(
            page["schemas"]["git_status"]["input"]["properties"]["workspaceId"]["maxLength"],
            1234
        );

        assert_eq!(
            etag(Plane::Service, &before),
            etag(Plane::Service, &override_changed),
            "the service plane never showed the device's arguments"
        );
        assert_ne!(
            etag(Plane::Service, &before),
            etag(Plane::Service, &descriptor_changed)
        );
    }

    /// Every page asks the store again: a grant that ends between two pages
    /// ends the list the first page began.
    #[test]
    fn a_grant_revoked_between_relay_pages_changes_the_list() {
        use crate::security_store::{install_security_store, test_guard, SecurityStore};
        let _guard = test_guard();
        let store = SecurityStore::in_memory().unwrap();
        let invitation = store
            .create_owner_invitation("tenant-a", "owner", 100, 300)
            .unwrap();
        let challenge = store.issue_challenge("tenant-a", 100, 120).unwrap();
        store
            .register_owner_device(
                "tenant-a",
                &invitation,
                &challenge.id,
                &challenge.nonce,
                "device-a",
                "Phone",
                "pem",
                "tp",
                105,
            )
            .unwrap();
        install_security_store(Some(store));
        let store = crate::security_store::security_store().unwrap();
        let device = DeviceContext {
            tenant_id: "tenant-a".into(),
            ..principal("device", None)
        };
        let read = |cursor: u64| {
            relay_catalog_page(
                &device,
                RELAY_CATALOG_METHOD,
                &serde_json::json!({ "cursor": cursor }),
            )
            .unwrap()
        };
        let first = read(0);
        let next = first["nextCursor"].as_u64().expect("an owner needs pages");
        assert_eq!(read(next)["etag"], first["etag"]);

        store
            .replace_device_capabilities(
                "tenant-a",
                "owner",
                "device-a",
                &["host.admin".into(), "workspace.read".into()],
                110,
            )
            .unwrap();
        let after = read(0);
        assert_ne!(after["etag"], first["etag"]);
        assert!(after.get("nextCursor").is_none());
        for command in after["commands"].as_array().unwrap() {
            let capability = command["capability"].as_str().unwrap();
            assert!(["host.admin", "workspace.read"].contains(&capability), "{capability}");
        }
        install_security_store(None);
    }

    /// The relay pages, read in turn, are the WebRTC catalog: every admitted
    /// command once, in order, with its schema, under one tag, and every page
    /// small enough for the relay's one MiB message limit.
    #[test]
    fn relay_catalog_pages_reassemble_the_webrtc_catalog() {
        let granted = ["sessions.read", "host.observe", "workspace.write", "sessions.write"];
        let device = principal("device", Some(granted.to_vec()));
        let expected = admitted(index(), &device, ExecutionTransport::WebRtc).unwrap();
        assert!(!expected.is_empty());
        let mut commands = Vec::new();
        let mut schemas = serde_json::Map::new();
        let mut tags = std::collections::HashSet::new();
        let mut cursor: Option<u64> = Some(0);
        let mut pages = 0;
        while let Some(at) = cursor {
            let page =
                relay_catalog_page(&device, RELAY_CATALOG_METHOD, &serde_json::json!({ "cursor": at }))
                    .unwrap();
            pages += 1;
            assert!(serde_json::to_vec(&page).unwrap().len() < 1024 * 1024);
            assert_eq!(page["contractVersion"], CONTRACT_VERSION);
            assert_eq!(page["catalogHash"], CATALOG_HASH);
            assert_eq!(page["plane"], "device");
            tags.insert(page["etag"].as_str().unwrap().to_string());
            commands.extend(page["commands"].as_array().unwrap().iter().cloned());
            schemas.extend(page["schemas"].as_object().unwrap().clone());
            cursor = page["nextCursor"].as_u64();
        }
        let whole =
            serde_json::to_value(CommandCatalog::new(Plane::Device, &expected)).unwrap();
        assert_eq!(Value::Array(commands), whole["commands"]);
        assert_eq!(Value::Object(schemas), whole["schemas"]);
        assert_eq!(whole["schemas"].as_object().unwrap().len(), expected.len());
        assert_eq!(tags.len(), 1);
        assert_eq!(
            tags.into_iter().next().unwrap(),
            etag(Plane::Device, &expected)
        );

        // A device with every capability needs several pages.
        let all = principal(
            "device",
            Some(
                command_manifest::commands()
                    .iter()
                    .map(|c| c.capability.as_str())
                    .collect(),
            ),
        );
        let first =
            relay_catalog_page(&all, RELAY_CATALOG_METHOD, &serde_json::json!({})).unwrap();
        assert!(first["nextCursor"].as_u64().is_some(), "the full catalog spans pages");
        assert!(pages >= 1);
    }

    #[test]
    fn relay_catalog_page_refuses_a_bad_method_or_cursor() {
        let device = principal("device", Some(vec!["host.observe"]));
        for (method, params) in [
            ("host.operation.get", serde_json::json!({})),
            (RELAY_CATALOG_METHOD, serde_json::json!({ "cursor": "one" })),
            (RELAY_CATALOG_METHOD, serde_json::json!({ "cursor": 1_000_000 })),
        ] {
            let problem = relay_catalog_page(&device, method, &params).unwrap_err();
            assert_eq!(problem.code, "invalid_catalog_request", "{method} {params}");
        }
        let empty = relay_catalog_page(
            &principal("device", Some(Vec::new())),
            RELAY_CATALOG_METHOD,
            &serde_json::json!({ "cursor": 0 }),
        )
        .unwrap();
        assert_eq!(empty["commands"], serde_json::json!([]));
        assert!(empty.get("nextCursor").is_none());
    }

    #[test]
    fn presented_etags_split_lists_and_strip_weak_markers() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::IF_NONE_MATCH,
            HeaderValue::from_static("W/\"a\", \"b\" ,, *"),
        );
        assert_eq!(presented_etags(&headers), vec!["\"a\"", "\"b\"", "*"]);
        assert!(presented_etags(&HeaderMap::new()).is_empty());
    }

    /// The assembled router: a service token gets the whole catalog with a
    /// strong ETag that names it, sending it back answers 304 with no body,
    /// a missing bearer is a problem document, and the device route is
    /// mounted behind device authentication.
    #[tokio::test]
    async fn internal_catalog_roundtrips_its_etag_and_refuses_without_a_token() {
        let _guard = crate::ws_bridge::test_support::lock_slot().await;
        crate::runtime::test_support::clear_headless();
        let router = crate::server::build_router(test_state());
        let (service, _) = crate::jwt::issue_service_jwt(SECRET, ACCOUNT_ID).expect("service jwt");

        let response = get(&router, "/internal/catalog", Some(&service), None).await;
        assert_eq!(response.status(), StatusCode::OK);
        let tag = response
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
            .expect("etag");
        assert!(tag.starts_with(&format!("\"{CATALOG_HASH}.")), "{tag}");
        let document = body_json(response).await;
        assert_eq!(document["contractVersion"], CONTRACT_VERSION);
        assert_eq!(document["catalogHash"], CATALOG_HASH);
        assert_eq!(document["plane"], "service");
        let commands = document["commands"].as_array().expect("commands");
        assert_eq!(
            commands.len(),
            command_manifest::remote_command_names().len()
        );
        assert_eq!(
            commands[0]["name"],
            command_manifest::remote_command_names()[0]
        );
        // The descriptor is serialized as the contract wrote it.
        for field in [
            "resource",
            "verb",
            "arm",
            "target",
            "operation",
            "capability",
            "risk",
            "approval",
            "idempotency",
            "transports",
            "pagination",
            "longRunning",
            "inputSchema",
            "outputSchema",
        ] {
            assert!(commands[0].get(field).is_some(), "descriptor field {field}");
        }

        let response = get(&router, "/internal/catalog", Some(&service), Some(&tag)).await;
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            response
                .headers()
                .get(header::ETAG)
                .unwrap()
                .to_str()
                .unwrap(),
            tag
        );
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(bytes.is_empty(), "304 carries no body");

        let response = get(&router, "/internal/catalog", None, None).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some(cognia_problem::CONTENT_TYPE)
        );

        let response = get(&router, "/api/catalog", None, None).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some(cognia_problem::CONTENT_TYPE)
        );
    }

    #[test]
    fn each_plane_lists_its_own_arguments() {
        let entries: Vec<&Entry> = index()
            .iter()
            .filter(|entry| entry.descriptor.name == "git_status")
            .collect();
        let input = |plane| {
            let value = serde_json::to_value(CommandCatalog::new(plane, &entries)).unwrap();
            assert_eq!(value["schemas"].as_object().unwrap().len(), 1);
            value["schemas"]["git_status"]["input"].clone()
        };
        assert_eq!(
            input(Plane::Device)["required"],
            serde_json::json!(["workspaceId"])
        );
        assert_ne!(input(Plane::Device), input(Plane::Service));
    }
}
