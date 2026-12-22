//! Organization-scoped SCIM 2.0 profile. The upstream IdP owns the subject;
//! the mapping keys are stable external IDs, never labels or email addresses.
//! One resource edit and its derived membership changes commit together.
use crate::{
    api::{self, AppState},
    store::{AuthorizationContext, StoreError},
};
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use cognia_tenant_auth::WorkspaceRole;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

type Seats = BTreeMap<String, WorkspaceRole>;
pub type Directories = BTreeMap<String, Config>;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub actor_user_id: String,
    token_sha256: String,
    groups: BTreeMap<String, Seats>,
}
pub fn configure(raw: Option<&str>) -> anyhow::Result<Directories> {
    let Some(raw) = raw else {
        return Ok(Directories::new());
    };
    let configs: Directories = serde_json::from_str(raw)?;
    for (org, c) in &configs {
        anyhow::ensure!(
            cognia_tenant_auth::OrgId::parse(org).is_ok()
                && c.actor_user_id.starts_with("usr_")
                && c.token_sha256.len() == 64
                && c.token_sha256
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "Invalid SCIM organization, actor or token digest"
        );
        anyhow::ensure!(
            c.groups
                .iter()
                .all(|(group, seats)| !group.trim().is_empty()
                    && seats.keys().all(|w| !w.trim().is_empty())),
            "Invalid SCIM group mapping"
        );
    }
    Ok(configs)
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct Directory {
    pub revision: i64,
    pub users: BTreeMap<String, User>,
    groups: BTreeMap<String, Group>,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct User {
    pub external: String,
    name: String,
    pub display: String,
    pub active: bool,
    pub seats: Seats,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Group {
    external: String,
    display: String,
    members: BTreeSet<String>,
    // Keep the reviewed mapping stable until reconciliation. Another user's
    // SCIM update must not silently apply a deployment configuration change.
    #[serde(default)]
    mapping: Seats,
}
impl Directory {
    fn map_groups(&mut self, review: Option<&Config>) {
        for u in self.users.values_mut() {
            u.seats.clear();
        }
        for g in self.groups.values_mut() {
            if let Some(config) = review {
                g.mapping = config.groups.get(&g.external).cloned().unwrap_or_default();
            }
            let seats = &g.mapping;
            for id in &g.members {
                if let Some(u) = self.users.get_mut(id) {
                    for (ws, role) in seats {
                        // WorkspaceRole is ordered from maintainer to viewer.
                        u.seats
                            .entry(ws.clone())
                            .and_modify(|r| *r = (*r).min(*role))
                            .or_insert(*role);
                    }
                }
            }
        }
    }
    fn resource(&self, kind: &str, id: &str) -> Option<Value> {
        if kind == "Users" {
            self.users.get(id).map(|u|json!({"schemas":["urn:ietf:params:scim:schemas:core:2.0:User"],"id":id,
                "externalId":u.external,"userName":u.name,"displayName":u.display,"active":u.active,"meta":{"resourceType":"User"}}))
        } else {
            self.groups.get(id).map(|g|json!({"schemas":["urn:ietf:params:scim:schemas:core:2.0:Group"],"id":id,
                "externalId":g.external,"displayName":g.display,"members":g.members.iter().map(|m| json!({"value":m})).collect::<Vec<_>>(),"meta":{"resourceType":"Group"}}))
        }
    }
    pub fn impacted(&self, next: &Self, all: bool) -> BTreeSet<String> {
        self.users
            .keys()
            .chain(next.users.keys())
            .filter(|id| all || self.users.get(*id) != next.users.get(*id))
            .cloned()
            .collect()
    }
}

const INVALID: Problem = Problem(400, "invalidValue");
const CONFLICT: Problem = Problem(409, "uniqueness");
const MISSING: Problem = Problem(404, "notFound");
#[derive(Clone, Copy)]
struct Problem(u16, &'static str);
fn answer(status: u16, value: Value) -> Response {
    (
        StatusCode::from_u16(status).unwrap(),
        [(header::CONTENT_TYPE, "application/scim+json")],
        Json(value),
    )
        .into_response()
}
impl IntoResponse for Problem {
    fn into_response(self) -> Response {
        answer(
            self.0,
            json!({"schemas":["urn:ietf:params:scim:api:messages:2.0:Error"],"status":self.0.to_string(),"detail":self.1}),
        )
    }
}
impl From<StoreError> for Problem {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::NotFound => Problem(409, "directory mapping target missing"),
            StoreError::Forbidden | StoreError::OrgSuspended => {
                Problem(403, "directory actor unavailable")
            }
            StoreError::Conflict(_) => Problem(409, "retry concurrent update"),
            StoreError::Refused(code) => Problem(409, code),
            _ => {
                tracing::warn!(error=%e,"directory reconciliation failed");
                Problem(503, "directory unavailable")
            }
        }
    }
}
fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str, Problem> {
    v[key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 512)
        .ok_or(INVALID)
}
fn equality(filter: &str) -> Result<(&str, String), Problem> {
    let filter = filter.trim();
    let i = filter
        .to_ascii_lowercase()
        .find(" eq ")
        .ok_or(Problem(400, "invalidFilter"))?;
    let attr = filter[..i].trim();
    let value: String =
        serde_json::from_str(&filter[i + 4..]).map_err(|_| Problem(400, "invalidFilter"))?;
    Ok((attr, value))
}
fn member_ids(value: &Value) -> Result<BTreeSet<String>, Problem> {
    value
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .map(|m| field(m, "value").map(String::from))
        .collect()
}
fn patch(mut resource: Value, body: &Value, group: bool) -> Result<Value, Problem> {
    let ops = body["Operations"]
        .as_array()
        .filter(|o| !o.is_empty())
        .ok_or(INVALID)?;
    for op in ops {
        let operation = field(op, "op")?.to_ascii_lowercase();
        if !matches!(operation.as_str(), "replace" | "add" | "remove") {
            return Err(INVALID);
        }
        let remove = operation == "remove";
        let path = op["path"].as_str().unwrap_or_default();
        let fields = if path.is_empty() {
            op["value"]
                .as_object()
                .ok_or(INVALID)?
                .iter()
                .map(|(k, v)| (k.as_str(), v))
                .collect::<Vec<_>>()
        } else {
            vec![(path, &op["value"])]
        };
        for (name, value) in fields {
            let lowered = name.to_ascii_lowercase();
            match lowered.as_str() {
                "active" if !group && !remove => {
                    resource["active"] = match value.as_str() {
                        Some(v) if v.eq_ignore_ascii_case("true") => json!(true),
                        Some(v) if v.eq_ignore_ascii_case("false") => json!(false),
                        _ => value.clone(),
                    }
                }
                "username" if !group && !remove => resource["userName"] = value.clone(),
                "displayname" if !remove => resource["displayName"] = value.clone(),
                "members" if group => {
                    let mut ids = member_ids(&resource["members"])?;
                    if remove && value.is_null() {
                        ids.clear()
                    } else {
                        let input = member_ids(value)?;
                        match operation.as_str() {
                            "replace" => ids = input,
                            "remove" => ids.retain(|id| !input.contains(id)),
                            _ => ids.extend(input),
                        }
                    }
                    resource["members"] = json!(ids
                        .into_iter()
                        .map(|id| json!({"value":id}))
                        .collect::<Vec<_>>());
                }
                _ if group && remove && lowered.starts_with("members[") && name.ends_with(']') => {
                    let (attr, id) = equality(&name[8..name.len() - 1])?;
                    if !attr.eq_ignore_ascii_case("value") {
                        return Err(INVALID);
                    }
                    resource["members"]
                        .as_array_mut()
                        .ok_or(INVALID)?
                        .retain(|m| m["value"] != id);
                }
                _ => return Err(Problem(400, "invalidPath")),
            }
        }
    }
    Ok(resource)
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Page {
    filter: Option<String>,
    start_index: usize,
    count: Option<usize>,
    excluded_attributes: Option<String>,
}
fn list(d: &Directory, kind: &str, q: Page) -> Result<Response, Problem> {
    let filter = q.filter.as_deref().map(equality).transpose()?;
    if filter
        .as_ref()
        .is_some_and(|(key, _)| !matches!(*key, "id" | "externalId" | "displayName" | "userName"))
    {
        return Err(Problem(400, "invalidFilter"));
    }
    let start = q.start_index.max(1);
    let limit = q.count.unwrap_or(100).min(200);
    let skip_members = q.excluded_attributes.as_deref() == Some("members");
    let keys: Box<dyn Iterator<Item = &String> + '_> = if kind == "Users" {
        Box::new(d.users.keys())
    } else {
        Box::new(d.groups.keys())
    };
    let mut rows = Vec::new();
    let mut total = 0;
    for id in keys {
        let mut item = d.resource(kind, id).ok_or(MISSING)?;
        if let Some((key, v)) = &filter {
            let Some(s) = item[*key].as_str() else {
                continue;
            };
            if if matches!(*key, "id" | "externalId") {
                s != v
            } else {
                !s.eq_ignore_ascii_case(v)
            } {
                continue;
            }
        }
        total += 1;
        if total >= start && rows.len() < limit {
            if skip_members {
                item.as_object_mut().unwrap().remove("members");
            }
            rows.push(item);
        }
    }
    Ok(answer(
        200,
        json!({"schemas":["urn:ietf:params:scim:api:messages:2.0:ListResponse"],"totalResults":total,"startIndex":start,"itemsPerPage":rows.len(),"Resources":rows}),
    ))
}

fn announce(state: &AppState, org: &str, changes: &[crate::store::directory::Change]) {
    for change in changes {
        if change.withdraw {
            api::revoke_org_standing_tickets(state, org, &change.user, change.sessions.clone());
        } else {
            for w in &change.removed {
                state
                    .canvas_hub
                    .revoke_user_tickets(org, Some(w), &change.user);
            }
            for session in &change.sessions {
                state.chat_hub.revoke_user_tickets(session, &change.user);
            }
        }
        api::publish_standing_change(state, org, &change.user, &change.workspaces);
    }
}

/// One workspace whose role a group's reviewed mapping changes. A group with
/// no members changes too, though nobody's seat follows from it yet.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MappingDetail {
    group_id: String,
    group_name: String,
    workspace_id: String,
    /// `None` when the mapping names a workspace that is not there.
    workspace_name: Option<String>,
    old_role: Option<WorkspaceRole>,
    new_role: Option<WorkspaceRole>,
}
fn mapping_details(before: &Directory, next: &Directory) -> Vec<MappingDetail> {
    let mut details = Vec::new();
    for (id, group) in &next.groups {
        let old = &before.groups[id].mapping;
        for workspace in old.keys().chain(group.mapping.keys()).collect::<BTreeSet<_>>() {
            let (old_role, new_role) = (old.get(workspace).copied(), group.mapping.get(workspace).copied());
            if old_role != new_role {
                details.push(MappingDetail {
                    group_id: id.clone(), group_name: group.display.clone(), workspace_id: workspace.clone(),
                    workspace_name: None, old_role, new_role,
                });
            }
        }
    }
    details
}

#[derive(Deserialize)]
struct Confirmation {
    plan: String,
}
async fn review(
    State(s): State<AppState>,
    Path(org): Path<String>,
    h: HeaderMap,
) -> Result<Json<Value>, api::Failure> {
    review_or_apply(s, org, h, None).await
}
async fn apply(
    State(s): State<AppState>,
    Path(org): Path<String>,
    h: HeaderMap,
    Json(body): Json<Confirmation>,
) -> Result<Json<Value>, api::Failure> {
    review_or_apply(s, org, h, Some(body.plan)).await
}
async fn review_or_apply(
    state: AppState,
    org: String,
    h: HeaderMap,
    plan: Option<String>,
) -> Result<Json<Value>, api::Failure> {
    let (claims, _) = api::authorize_org_management(&state, &org, &h).await?;
    let Some(config) = state.directories.get(&org) else {
        return Ok(Json(json!({"configured":false})));
    };
    let before = state.store.directory(&org).await?;
    let mut next = before.clone();
    next.map_groups(Some(config));
    let mapping_changes = next
        .groups
        .iter()
        .filter(|(id, group)| before.groups[*id].mapping != group.mapping)
        .count();
    let mut mapping_details = mapping_details(&before, &next);
    let named: Vec<String> = mapping_details.iter().map(|detail| detail.workspace_id.clone())
        .collect::<BTreeSet<_>>().into_iter().collect();
    if !named.is_empty() {
        let names: BTreeMap<String, String> = state.store.list_workspaces(&org, Some(&named)).await?
            .into_iter().map(|workspace| (workspace.id, workspace.name)).collect();
        for detail in &mut mapping_details {
            detail.workspace_name = names.get(&detail.workspace_id).cloned();
        }
    }
    let tenant = state
        .store
        .org_logto_id(&org)
        .await?
        .ok_or(StoreError::NotFound)?;
    let preview = plan.is_none();
    let ctx = AuthorizationContext {
        actor_user_id: claims.user_id.to_string(),
        request_id: Uuid::new_v4().to_string(),
        reason: "Directory reconciliation".into(),
        source: json!({"trigger":"directory-review","confirmedPlan":plan}),
        grant_id: None,
        now: (state.now)(),
    };
    let changes = state
        .store
        .apply_directory(&org, &tenant, &before, &next, &ctx, true, preview)
        .await?;
    if !preview {
        announce(&state, &org, &changes);
    }
    Ok(Json(
        json!({"configured":true,"users":next.users.len(),"groups":next.groups.len(),
        "unmapped":next.groups.values().filter(|g|!config.groups.contains_key(&g.external)).map(|g|&g.display).collect::<Vec<_>>(),
        "mappingChanges":mapping_changes,"mappingDetails":mapping_details,"changes":changes,"plan":crate::store::directory::fingerprint(&next,&changes)}),
    ))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/orgs/{org}/directory/reconciliation",
            get(review).post(apply),
        )
        .route(
            "/v1/orgs/{org}/scim/v2/{kind}",
            get(collection).post(collection),
        )
        .route(
            "/v1/orgs/{org}/scim/v2/{kind}/{id}",
            get(item).put(item).patch(item).delete(item),
        )
}
async fn collection(
    State(s): State<AppState>,
    Path((org, kind)): Path<(String, String)>,
    Query(q): Query<Page>,
    headers: HeaderMap,
    method: Method,
    body: bytes::Bytes,
) -> Result<Response, Problem> {
    handle(s, org, kind, None, q, headers, method, body).await
}
async fn item(
    State(s): State<AppState>,
    Path((org, kind, id)): Path<(String, String, String)>,
    headers: HeaderMap,
    method: Method,
    body: bytes::Bytes,
) -> Result<Response, Problem> {
    handle(
        s,
        org,
        kind,
        Some(id),
        Page::default(),
        headers,
        method,
        body,
    )
    .await
}
#[allow(clippy::too_many_arguments)]
async fn handle(
    state: AppState,
    org: String,
    kind: String,
    id: Option<String>,
    q: Page,
    headers: HeaderMap,
    method: Method,
    body: bytes::Bytes,
) -> Result<Response, Problem> {
    let config = state.directories.get(&org).ok_or(MISSING)?;
    let token = crate::auth::bearer_token(api::authorization(&headers))
        .map_err(|_| Problem(401, "unauthorized"))?;
    if !api::constant_time_eq(&config.token_sha256, &api::sha256_hex(token)) {
        return Err(Problem(401, "unauthorized"));
    }
    let actor = &config.actor_user_id;
    if !state
        .store
        .membership(&org, actor, None)
        .await?
        .org_role
        .is_some_and(|r| r.can_traverse_workspaces())
    {
        return Err(Problem(403, "inactive directory actor"));
    }
    if kind == "ServiceProviderConfig" && method == Method::GET && id.is_none() {
        return Ok(answer(
            200,
            json!({"schemas":["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
            "patch":{"supported":true},"bulk":{"supported":false,"maxOperations":0,"maxPayloadSize":0},
            "filter":{"supported":true,"maxResults":200},"changePassword":{"supported":false},
            "sort":{"supported":false},"etag":{"supported":false},"authenticationSchemes":[{"type":"oauthbearertoken","name":"Bearer","description":"Organization directory connector"}]}),
        ));
    }
    let reconcile = kind == "Reconcile" && id.is_none();
    if !reconcile && !matches!(kind.as_str(), "Users" | "Groups") {
        return Err(MISSING);
    }
    let mut doc = state.store.directory(&org).await?;
    let before = doc.clone();
    if !reconcile && method == Method::GET {
        return match id {
            Some(id) => Ok(answer(200, doc.resource(&kind, &id).ok_or(MISSING)?)),
            None => list(&doc, &kind, q),
        };
    }
    let tenant = state
        .store
        .org_logto_id(&org)
        .await?
        .ok_or(Problem(409, "missing org identity binding"))?;
    let mut status = 200;
    let mut key = id.clone().unwrap_or_default();
    if !reconcile {
        let current = if let Some(ref id) = id {
            Some(doc.resource(&kind, id).ok_or(MISSING)?)
        } else {
            None
        };
        if method == Method::DELETE {
            if kind == "Users" {
                doc.users.remove(&key);
                for group in doc.groups.values_mut() {
                    group.members.remove(&key);
                }
            } else {
                doc.groups.remove(&key);
            }
            status = 204;
        } else {
            let input: Value = serde_json::from_slice(&body).map_err(|_| INVALID)?;
            let mut data = if method == Method::PATCH {
                patch(current.clone().ok_or(MISSING)?, &input, kind == "Groups")?
            } else {
                input
            };
            if let Some(prev) = current {
                if !data.is_object() {
                    return Err(INVALID);
                }
                if data.get("externalId").is_none() {
                    data["externalId"] = prev["externalId"].clone();
                }
                if data["externalId"] != prev["externalId"] {
                    return Err(Problem(400, "immutable externalId"));
                }
            }
            let ext = field(&data, "externalId")?.to_owned();
            if kind == "Users" {
                let name = field(&data, "userName")?.to_owned();
                let display = if data.get("displayName").is_some() {
                    field(&data, "displayName")?.to_owned()
                } else {
                    name.clone()
                };
                let active = data
                    .get("active")
                    .map(|v| v.as_bool().ok_or(INVALID))
                    .transpose()?
                    .unwrap_or(true);
                if id.is_none() {
                    key = if let Some((id, _)) = doc.users.iter().find(|(_, u)| u.external == ext) {
                        id.clone()
                    } else {
                        state
                            .store
                            .user_for_external_identity(&org, "logto", Some(&tenant), &ext)
                            .await?
                            .unwrap_or_else(|| format!("usr_{}", Uuid::new_v4().simple()))
                    };
                }
                if doc.users.iter().any(|(i, u)| {
                    i != &key && (u.external == ext || u.name.eq_ignore_ascii_case(&name))
                }) {
                    return Err(CONFLICT);
                }
                let u = User {
                    external: ext,
                    name,
                    display,
                    active,
                    seats: doc
                        .users
                        .get(&key)
                        .map(|u| u.seats.clone())
                        .unwrap_or_default(),
                };
                if id.is_none() && doc.users.get(&key).is_some_and(|old| old != &u) {
                    return Err(CONFLICT);
                }
                doc.users.insert(key.clone(), u);
            } else {
                let display = field(&data, "displayName")?.to_owned();
                let members = data
                    .get("members")
                    .map(member_ids)
                    .transpose()?
                    .unwrap_or_default();
                if members.iter().any(|id| !doc.users.contains_key(id)) {
                    return Err(Problem(400, "unknown group member"));
                }
                if id.is_none() {
                    key = doc
                        .groups
                        .iter()
                        .find(|(_, g)| g.external == ext)
                        .map(|(id, _)| id.clone())
                        .unwrap_or_else(|| format!("grp_{}", Uuid::new_v4().simple()));
                }
                let g = Group {
                    mapping: doc
                        .groups
                        .get(&key)
                        .map(|group| group.mapping.clone())
                        .unwrap_or_else(|| config.groups.get(&ext).cloned().unwrap_or_default()),
                    external: ext,
                    display,
                    members,
                };
                if id.is_none() && doc.groups.get(&key).is_some_and(|old| old != &g) {
                    return Err(CONFLICT);
                }
                doc.groups.insert(key.clone(), g);
            }
            if id.is_none() && before.resource(&kind, &key).is_none() {
                status = 201;
            }
        }
    }
    if reconcile || kind == "Groups" {
        doc.map_groups(reconcile.then_some(config));
    }
    let ctx = AuthorizationContext {
        actor_user_id: actor.clone(),
        request_id: Uuid::new_v4().to_string(),
        reason: "SCIM directory synchronization".into(),
        source: json!({"trigger":"scim","resourceType":kind,"resourceId":key}),
        grant_id: None,
        now: (state.now)(),
    };
    let preview = method == Method::GET;
    let changes = state
        .store
        .apply_directory(&org, &tenant, &before, &doc, &ctx, reconcile, preview)
        .await?;
    if !preview {
        announce(&state, &org, &changes);
    }
    if reconcile {
        return Ok(answer(
            200,
            json!({"changes":changes,"preview":preview,"users":doc.users.len(),"groups":doc.groups.len()}),
        ));
    }
    if status == 204 {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let mut response = answer(status, doc.resource(&kind, &key).ok_or(MISSING)?);
    if status == 201 {
        let location = format!("/v1/orgs/{org}/scim/v2/{kind}/{key}");
        response
            .headers_mut()
            .insert(header::LOCATION, location.parse().map_err(|_| INVALID)?);
    }
    Ok(response)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        store::{InMemoryStore, PgConnectOptions, PgStore, Store},
        OperatorBootstrap,
    };
    use cognia_tenant_auth::{grant::GrantSigner, oidc::TestAuthenticator, OrgRole};
    use std::sync::Arc;
    use tower::ServiceExt;
    const ORG: &str = "org_acme00000000000000000";
    const ACTOR: &str = "usr_actor";
    const TENANT: &str = "test-org";
    async fn call(router: &Router, method: &str, path: &str, data: Value, status: u16) -> Value {
        let response = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method(method)
                    .uri(format!("/v1/orgs/{ORG}/scim/v2/{path}"))
                    .header("authorization", "Bearer test-directory")
                    .header("content-type", "application/scim+json")
                    .body(axum::body::Body::from(data.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let actual = response.status().as_u16();
        let body = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let value = if body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&body).unwrap()
        };
        assert_eq!(actual, status, "{method} {path}: {value}");
        value
    }
    fn state(store: Arc<dyn Store>) -> AppState {
        let mut s = AppState::new(
            store,
            GrantSigner::new(&[5; 32]).unwrap(),
            Arc::new(TestAuthenticator),
        );
        s.directories=Arc::new(configure(Some(&json!({(ORG):{"actorUserId":ACTOR,"tokenSha256":api::sha256_hex("test-directory"),
            "groups":{"engineering":{"one":"member"},"readers":{"one":"viewer"},"invalid":{"missing":"member"}}}}).to_string())).unwrap());
        s
    }
    async fn exercise(s: AppState) {
        let store = s.store.clone();
        let app = api::router(s);
        let create = json!({"externalId":"subject-42","userName":"person@test.example","displayName":"Person"});
        let user = call(&app, "POST", "Users", create.clone(), 201).await;
        let uid = user["id"].as_str().unwrap();
        let path = format!("Users/{uid}");
        assert_eq!(call(&app, "POST", "Users", create, 200).await, user);
        assert_eq!(
            store
                .user_for_external_identity(ORG, "logto", Some(TENANT), "subject-42")
                .await
                .unwrap()
                .as_deref(),
            Some(uid)
        );
        assert_eq!(
            call(
                &app,
                "GET",
                "Users?filter=userName%20eq%20%22person%40test.example%22&count=1",
                Value::Null,
                200
            )
            .await["totalResults"],
            1
        );
        let group = |id: &str| json!({"externalId":id,"displayName":id,"members":[{"value":uid}]});
        call(&app, "POST", "Groups", group("invalid"), 409).await;
        assert_eq!(
            call(&app, "GET", "Groups", Value::Null, 200).await["totalResults"],
            0
        );
        let engineering = call(&app, "POST", "Groups", group("engineering"), 201).await;
        call(&app, "POST", "Groups", group("readers"), 201).await;
        let member = || store.membership(ORG, uid, Some("one"));
        assert_eq!(
            member().await.unwrap().workspace_role,
            Some(WorkspaceRole::Member)
        );
        let gp = format!("Groups/{}", engineering["id"].as_str().unwrap());
        let remove =
            json!({"Operations":[{"op":"Remove","path":format!("members[value eq \"{uid}\"]")}]});
        for _ in 0..2 {
            call(&app, "PATCH", &gp, remove.clone(), 200).await;
        }
        assert_eq!(
            member().await.unwrap().workspace_role,
            Some(WorkspaceRole::Viewer)
        );
        let active = |flag: bool| json!({"Operations":[{"op":"Replace","value":{"active":flag}}]});
        call(&app, "PATCH", &path, active(false), 200).await;
        assert_eq!(member().await.unwrap().workspace_role, None);
        assert_eq!(member().await.unwrap().org_role, None);
        call(&app, "PATCH", &path, active(true), 200).await;
        assert_eq!(
            member().await.unwrap().workspace_role,
            Some(WorkspaceRole::Viewer)
        );
        let ctx = AuthorizationContext {
            actor_user_id: ACTOR.into(),
            now: 1000,
            request_id: "manual".into(),
            grant_id: None,
            reason: "test".into(),
            source: json!({}),
        };
        store
            .remove_workspace_member(ORG, "one", uid, ctx)
            .await
            .unwrap();
        let preview = call(&app, "GET", "Reconcile", Value::Null, 200).await;
        assert_eq!(preview["changes"][0]["user"], uid);
        assert_eq!(member().await.unwrap().workspace_role, None);
        call(&app, "POST", "Reconcile", Value::Null, 200).await;
        assert_eq!(
            member().await.unwrap().workspace_role,
            Some(WorkspaceRole::Viewer)
        );
        assert_eq!(
            call(&app, "POST", "Reconcile", Value::Null, 200).await["changes"],
            json!([])
        );
        call(&app, "DELETE", &path, Value::Null, 204).await;
        assert_eq!(member().await.unwrap().org_role, None);
        assert_eq!(member().await.unwrap().workspace_role, None);
        assert_eq!(
            call(&app, "GET", "Users", Value::Null, 200).await["totalResults"],
            0
        );
        let rejoin = call(
            &app,
            "POST",
            "Users",
            json!({"externalId":"subject-42","userName":"returning"}),
            201,
        )
        .await;
        assert_eq!(rejoin["id"], uid);
        assert_eq!(member().await.unwrap().workspace_role, None);
    }
    #[test]
    fn unrelated_writes_keep_the_reviewed_mapping_and_empty_groups_change_the_plan() {
        let mut doc = Directory::default();
        let mut config = Config {
            actor_user_id: ACTOR.into(),
            token_sha256: "a".repeat(64),
            groups: BTreeMap::from([(
                "ext".into(),
                Seats::from([("one".into(), WorkspaceRole::Viewer)]),
            )]),
        };
        doc.groups.insert(
            "g".into(),
            Group {
                external: "ext".into(),
                display: "Staff".into(),
                members: BTreeSet::new(),
                mapping: config.groups["ext"].clone(),
            },
        );
        let reviewed = doc.clone();
        config
            .groups
            .get_mut("ext")
            .unwrap()
            .insert("one".into(), WorkspaceRole::Member);
        doc.map_groups(None);
        assert!(doc == reviewed);
        doc.map_groups(Some(&config));
        assert_ne!(
            crate::store::directory::fingerprint(&reviewed, &[]),
            crate::store::directory::fingerprint(&doc, &[])
        );
        assert_eq!(doc.groups["g"].mapping["one"], WorkspaceRole::Member);
        let mut pending = reviewed;
        pending.users.insert(
            "user".into(),
            User {
                external: "id".into(),
                name: "test".into(),
                display: "Test".into(),
                active: true,
                seats: Seats::new(),
            },
        );
        pending
            .groups
            .get_mut("g")
            .unwrap()
            .members
            .insert("user".into());
        pending.map_groups(None);
        assert_eq!(pending.users["user"].seats["one"], WorkspaceRole::Viewer);
        pending.map_groups(Some(&config));
        assert_eq!(pending.users["user"].seats["one"], WorkspaceRole::Member);
    }
    #[tokio::test]
    async fn a_review_names_every_changed_mapping_of_an_empty_group_too() {
        const MANAGER: &str = "usr_aaaaaaaaaaaaaaaaaaaaaaaa";
        let store = InMemoryStore::new();
        store.add_user(ACTOR, "Connector");
        store.add_user(MANAGER, "Manager");
        store.add_org_member(ORG, ACTOR, OrgRole::Owner);
        store.add_org_member(ORG, MANAGER, OrgRole::Admin);
        store.link_org_to_logto(ORG, TENANT);
        store.add_workspace(ORG, "one", "One");
        store.add_workspace(ORG, "two", "Two");
        let mut s = state(Arc::new(store));
        let group = call(&api::router(s.clone()), "POST", "Groups", json!({"externalId":"engineering","displayName":"Engineers","members":[]}), 201).await;
        s.directories = Arc::new(configure(Some(&json!({(ORG):{"actorUserId":ACTOR,"tokenSha256":api::sha256_hex("test-directory"),
            "groups":{"engineering":{"one":"viewer","two":"member","ghost":"viewer"}}}}).to_string())).unwrap());
        let grant = cognia_tenant_auth::grant::GrantClaims::issue(
            cognia_tenant_auth::UserId::parse(MANAGER).unwrap(), cognia_tenant_auth::OrgId::parse(ORG).unwrap(), None,
            std::time::Duration::from_secs(60),
        ).unwrap();
        let token = s.signer.sign(&grant).unwrap();
        let response = api::router(s).oneshot(
            axum::http::Request::builder().uri(format!("/v1/orgs/{ORG}/directory/reconciliation"))
                .header("authorization", format!("Bearer {token}")).body(axum::body::Body::empty()).unwrap(),
        ).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value = serde_json::from_slice(&axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap();
        assert_eq!(body["mappingChanges"], 1);
        let detail = |workspace: &str, name: Option<&str>, old: Option<&str>, new: Option<&str>| json!({
            "groupId": group["id"], "groupName": "Engineers", "workspaceId": workspace, "workspaceName": name, "oldRole": old, "newRole": new,
        });
        assert_eq!(body["mappingDetails"], json!([
            detail("ghost", None, None, Some("viewer")),
            detail("one", Some("One"), Some("member"), Some("viewer")),
            detail("two", Some("Two"), None, Some("member")),
        ]));
        assert_eq!(body["changes"], json!([]));
    }
    #[tokio::test]
    async fn directory_user_group_lifecycle() {
        let store = InMemoryStore::new();
        store.add_user(ACTOR, "Owner");
        store.add_org_member(ORG, ACTOR, OrgRole::Owner);
        store.link_org_to_logto(ORG, TENANT);
        store.add_workspace(ORG, "one", "One");
        exercise(state(Arc::new(store))).await;
    }
    #[tokio::test]
    #[ignore = "requires isolated COLLAB_RLS_ADMIN_DATABASE_URL and COLLAB_RLS_APP_DATABASE_URL"]
    async fn database_directory_and_reminders() {
        let admin = std::env::var("COLLAB_RLS_ADMIN_DATABASE_URL").unwrap();
        let app = std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap();
        let (client, connection) = tokio_postgres::connect(&admin, tokio_postgres::NoTls)
            .await
            .unwrap();
        let task = tokio::spawn(connection);
        let db = format!("directory_test_{}", Uuid::new_v4().simple());
        client
            .batch_execute(&format!("CREATE DATABASE {db}"))
            .await
            .unwrap();
        let url = |v: String| format!("{v}{}dbname={db}", if v.contains('?') { "&" } else { "?" });
        let admin = url(admin);
        let app = url(app);
        let owner = PgStore::connect_admin(&admin, 1).await.unwrap();
        owner
            .bootstrap_operator(&OperatorBootstrap {
                org_id: ORG.into(),
                org_name: "Directory".into(),
                logto_organization_id: TENANT.into(),
                user_id: ACTOR.into(),
                user_name: "Manager".into(),
                user_email: None,
                identity_id: "ext_test".into(),
                identity_provider: "logto".into(),
                identity_subject: "subject-1".into(),
                workspace_id: "one".into(),
                workspace_name: "One".into(),
                now: 1,
            })
            .await
            .unwrap();
        let opts = || PgConnectOptions {
            migration_database_url: Some(&admin),
            ..Default::default()
        };
        let pg = Arc::new(
            PgStore::connect_with_options(&app, 2, opts())
                .await
                .unwrap(),
        );
        let mut s = state(pg.clone()).with_notification_store(pg.clone());
        exercise(s.clone()).await;
        // K09: a preview waits for no writer holding the rows it reads.
        let (mut writer, connection) = tokio_postgres::connect(&admin, tokio_postgres::NoTls)
            .await
            .unwrap();
        tokio::spawn(connection);
        let held = writer.transaction().await.unwrap();
        held.batch_execute(
            "SELECT 1 FROM collab_directories FOR UPDATE; SELECT 1 FROM orgs FOR UPDATE; \
             SELECT 1 FROM org_memberships FOR UPDATE; SELECT 1 FROM workspace_memberships FOR UPDATE; \
             SELECT 1 FROM workspaces FOR UPDATE",
        )
        .await
        .unwrap();
        let app_router = api::router(s.clone());
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            call(&app_router, "GET", "Reconcile", Value::Null, 200),
        )
        .await
        .expect("a preview takes no row lock");
        held.rollback().await.unwrap();
        drop(writer);
        let uid = pg
            .user_for_external_identity(ORG, "logto", Some(TENANT), "subject-42")
            .await
            .unwrap()
            .unwrap();
        let ctx = AuthorizationContext {
            actor_user_id: ACTOR.into(),
            now: 1000,
            request_id: "temporary".into(),
            grant_id: None,
            reason: "test".into(),
            source: json!({}),
        };
        pg.set_workspace_member(ORG, "one", &uid, WorkspaceRole::Viewer, ctx.clone())
            .await
            .unwrap();
        pg.set_workspace_seat_expiry(ORG, "one", &uid, Some(100000), ctx)
            .await
            .unwrap();
        s.now = Arc::new(|| 2000);
        s.store.reminder_days(ORG, &uid, Some(14)).await.unwrap();
        crate::seat_reminders::sweep(&s).await.unwrap();
        crate::seat_reminders::sweep(&s).await.unwrap();
        assert_eq!(s.notification_store.latest_seq(ORG, &uid).await.unwrap(), 1);
        assert_eq!(
            s.notification_store.latest_seq(ORG, ACTOR).await.unwrap(),
            1
        );
        assert_eq!(
            s.store
                .seat_reminders(ORG, Some(&uid), 2000)
                .await
                .unwrap()
                .len(),
            1
        );
        drop(s);
        drop(pg);
        drop(owner);
        let restarted = PgStore::connect_with_options(&app, 1, opts())
            .await
            .unwrap();
        assert_eq!(
            state(Arc::new(restarted))
                .store
                .reminder_days(ORG, &uid, None)
                .await
                .unwrap(),
            14
        );
        client
            .batch_execute(&format!("DROP DATABASE {db} WITH (FORCE)"))
            .await
            .unwrap();
        drop(client);
        task.await.unwrap().unwrap();
    }
}
