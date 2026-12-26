//! Sign-in of plugin endpoints of the kind MCP (ADR-0279).
//!
//! The person may sit at another device than this Host. The device opens the
//! browser and brings back a code that works once. The PKCE verifier and the
//! tokens never leave this Host. What to sign in to comes from the endpoint the
//! user confirmed, not from the request.

use cognia_plugin_runtime::{endpoints, PluginRuntimeState};
use serde::Deserialize;
use serde_json::{json, Value};

use super::headless::{
    begin_attempt, finish_attempt, headless_helper_path, headless_redirect_url, refresh_entry,
    SignInTarget,
};
use super::headless_store::{
    cancel_attempt, cancel_owner, clear_entry, consume_attempt, current_attempt, load_entry,
    remove_attempt,
};
use super::helper::run_helper_input;
use super::{McpAuthEntry, ProjectionOut, StatusOut};

const REFRESH_AHEAD_MS: i64 = 60_000;
const MAX_CODE_BYTES: usize = 8192;

/// Where the browser returns to.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Callback {
    /// An address on the device that starts the sign-in. The device then sends
    /// the code here itself.
    Loopback { url: String },
    /// This Host's own callback route.
    Public,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum EndpointSignInRequest {
    Start {
        plugin_id: String,
        endpoint_id: String,
        callback: Callback,
        device_id: String,
    },
    Complete {
        attempt_id: String,
        device_id: String,
        code: String,
        state: String,
        #[serde(default)]
        iss: Option<String>,
    },
    Cancel {
        attempt_id: String,
        device_id: String,
    },
    Status {
        plugin_id: String,
        endpoint_id: String,
    },
    /// The token for one call. For the Host's MCP client only.
    Access {
        plugin_id: String,
        endpoint_id: String,
        /// The server has refused the current one.
        #[serde(default)]
        renew: bool,
    },
    /// Tell the server and delete the tokens.
    SignOut {
        plugin_id: String,
        endpoint_id: String,
    },
}

struct Target {
    endpoint: endpoints::McpEndpoint,
    /// The owner name in the attempt store.
    name: String,
    key: String,
}

impl Target {
    fn of(
        plugins: &PluginRuntimeState,
        plugin_id: &str,
        endpoint_id: &str,
    ) -> Result<Self, String> {
        let endpoint = endpoints::mcp_endpoint(plugins, plugin_id, endpoint_id)
            .map_err(|error| error.to_string())?;
        Ok(Self {
            name: format!("endpoint:{endpoint_id}"),
            key: endpoints::sign_in_key(&endpoint.account_id, endpoint_id),
            endpoint,
        })
    }

    /// The definition that the helper connects with. The confirmed origin may be
    /// private, every other address must be public.
    fn server(&self) -> Value {
        let origin = url::Url::parse(&self.endpoint.url)
            .map(|url| url.origin().ascii_serialization())
            .unwrap_or_default();
        json!({
            "transport": "http",
            "config": {
                "url": self.endpoint.url,
                "trustedOrigin": origin,
                "scopes": self.endpoint.scopes,
            },
        })
    }
}

/// Only the forms that a client uses. `localhost` is one of them because some
/// servers accept nothing else for a page that will not open.
fn checked_loopback(raw: &str) -> Result<String, String> {
    let url = url::Url::parse(raw).map_err(|_| "the callback address is invalid".to_string())?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost"));
    if url.scheme() != "http"
        || !loopback
        || url.port().is_none()
        || url.path() != "/callback"
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
    {
        return Err("the callback address must be http://127.0.0.1:<port>/callback".into());
    }
    Ok(url.into())
}

/// RFC 9207: a code that another server issued is not exchanged here.
fn issuer_matches(entry: Option<&McpAuthEntry>, iss: Option<&str>) -> bool {
    let expected = entry
        .and_then(|entry| entry.discovery_state.as_ref())
        .and_then(|state| state.pointer("/authorizationServerMetadata/issuer"))
        .and_then(Value::as_str);
    match (expected, iss) {
        (Some(expected), Some(iss)) => expected.trim_end_matches('/') == iss.trim_end_matches('/'),
        _ => true,
    }
}

/// The public callback route of this Host. A Host that is only reachable from
/// its own machine has none: the compose files name `https://127.0.0.1` as the
/// public address unless the operator sets one.
fn public_callback(redirect_url: Result<String, String>) -> Result<String, String> {
    let redirect_url = redirect_url?;
    let host = url::Url::parse(&redirect_url)
        .ok()
        .and_then(|url| url.host().map(|host| host.to_owned()));
    let only_here = match host {
        Some(url::Host::Domain(name)) => name == "localhost" || name.ends_with(".localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unspecified(),
        None => true,
    };
    if only_here {
        return Err("the public address of this Host is a local one".into());
    }
    Ok(redirect_url)
}

/// Answer one [`EndpointSignInRequest`]. `helper_path` is the desktop's helper;
/// a headless Host finds its own.
pub async fn endpoint_sign_in(
    plugins: &PluginRuntimeState,
    helper_path: Option<String>,
    request: EndpointSignInRequest,
) -> Result<Value, String> {
    let helper = || helper_path.clone().map_or_else(headless_helper_path, Ok);
    match request {
        EndpointSignInRequest::Start {
            plugin_id,
            endpoint_id,
            callback,
            device_id,
        } => {
            let target = Target::of(plugins, &plugin_id, &endpoint_id)?;
            let (redirect_url, device_id) = match callback {
                Callback::Loopback { url } => (checked_loopback(&url)?, Some(device_id)),
                Callback::Public => match public_callback(headless_redirect_url()) {
                    Ok(url) => (url, None),
                    // The client then asks the person to paste the address.
                    Err(message) => {
                        return Ok(json!({
                            "ok": false,
                            "status": "no-public-address",
                            "message": message,
                        }))
                    }
                },
            };
            let started = begin_attempt(SignInTarget {
                account_id: &target.endpoint.account_id,
                server_name: &target.name,
                key: target.key.clone(),
                server: target.server(),
                helper_path: &helper()?,
                redirect_url,
                device_id,
            })
            .await?;
            serde_json::to_value(started).map_err(|error| error.to_string())
        }
        EndpointSignInRequest::Complete {
            attempt_id,
            device_id,
            code,
            state,
            iss,
        } => {
            if code.is_empty() || code.len() > MAX_CODE_BYTES {
                return Err("the authorization code is invalid".into());
            }
            let attempt = consume_attempt(&attempt_id, &device_id, &state)
                .ok_or_else(|| "this sign-in is not open".to_string())?;
            let entry = load_entry(attempt.storage_key.clone()).await?;
            if !issuer_matches(entry.as_ref(), iss.as_deref()) {
                remove_attempt(&attempt.attempt_id);
                return Err("the code came from another server".into());
            }
            finish_attempt(&attempt, code, &helper()?)
                .await
                .map_err(|(_, message)| message)?;
            Ok(json!({ "signedIn": true }))
        }
        EndpointSignInRequest::Cancel {
            attempt_id,
            device_id,
        } => Ok(json!(cancel_attempt(&attempt_id, &device_id))),
        EndpointSignInRequest::Status {
            plugin_id,
            endpoint_id,
        } => {
            let target = Target::of(plugins, &plugin_id, &endpoint_id)?;
            let status = StatusOut::from_entry(load_entry(target.key).await?.as_ref());
            let attempt = current_attempt(&target.endpoint.account_id, &target.name);
            Ok(json!({
                "signedIn": status.has_tokens,
                "expiresAtMs": status.expires_at_ms,
                "pendingAttemptId": attempt.map(|attempt| attempt.attempt_id),
            }))
        }
        EndpointSignInRequest::Access {
            plugin_id,
            endpoint_id,
            renew,
        } => {
            let target = Target::of(plugins, &plugin_id, &endpoint_id)?;
            let Some(entry) = load_entry(target.key.clone()).await? else {
                return Ok(Value::Null);
            };
            let soon = chrono::Utc::now().timestamp_millis() + REFRESH_AHEAD_MS;
            let expiring = entry.expires_at_ms.is_some_and(|expires| expires <= soon);
            let refreshable = entry
                .tokens
                .as_ref()
                .is_some_and(|tokens| tokens.get("refresh_token").is_some_and(Value::is_string));
            let projection = if (renew || expiring) && refreshable {
                refresh_entry(
                    &target.endpoint.account_id,
                    &target.name,
                    target.key.clone(),
                    target.server(),
                    &helper()?,
                )
                .await?
            } else if renew {
                None
            } else {
                Some(ProjectionOut::from_entry(&entry))
            };
            Ok(json!(
                projection.and_then(|projection| projection.access_token)
            ))
        }
        EndpointSignInRequest::SignOut {
            plugin_id,
            endpoint_id,
        } => {
            let target = Target::of(plugins, &plugin_id, &endpoint_id)?;
            cancel_owner(&target.endpoint.account_id, &target.name);
            if let Some(entry) = load_entry(target.key.clone()).await? {
                clear_entry(target.key.clone()).await?;
                if entry.has_tokens() {
                    // Only the server's copy is left, and it expires by itself.
                    let input = json!({ "server": target.server(), "entry": entry });
                    if let Ok(helper) = helper() {
                        let _ = run_helper_input(&input, &helper, "revoke").await;
                    }
                }
            }
            Ok(Value::Null)
        }
    }
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_endpoint_sign_in(
    state: tauri::State<'_, PluginRuntimeState>,
    request: EndpointSignInRequest,
    helper_path: Option<String>,
) -> Result<Value, String> {
    endpoint_sign_in(state.inner(), helper_path, request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use cognia_plugin_runtime::endpoints::{declare, grant, remove, Target as Picked};

    const PLUGIN: &str = "sign-in-demo";
    const HELPER: &str = r#"
import { appendFileSync } from "node:fs"
let text = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  text += chunk
  if (!text.includes("\n")) return
  const input = JSON.parse(text)
  const mode = process.argv[2]
  appendFileSync(process.argv[1] + ".log", JSON.stringify({ mode, input }) + "\n")
  const metadata = { authorizationServerMetadata: { issuer: "http://127.0.0.1:7001" } }
  const answers = {
    "headless-prepare": {
      result: { ok: true, status: "pending", message: "" },
      authorizationUrl: "http://127.0.0.1:7001/authorize",
      entry: { codeVerifier: "verifier", discoveryState: metadata },
    },
    "headless-complete": {
      result: { ok: input.code === "good", status: input.code === "good" ? "authorized" : "error", message: "refused" },
      entry: { tokens: { access_token: "token-1" }, discoveryState: metadata },
    },
    revoke: { result: { ok: true, status: "authorized", message: "revoked" } },
  }
  process.stdout.write(JSON.stringify(answers[mode]) + "\n", () => process.exit(0))
})
"#;

    struct Rig {
        _dir: tempfile::TempDir,
        plugins: PluginRuntimeState,
        endpoint_id: String,
        helper: String,
    }

    impl Rig {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let plugins = PluginRuntimeState::new(dir.path().join("plugins"));
            plugins
                .activate_account(&format!("account-{}", uuid::Uuid::new_v4()))
                .unwrap();
            declare(
                &plugins,
                PLUGIN,
                vec![json!({
                    "id": "service", "kind": "mcp", "label": "Service", "scopes": ["read"],
                    "tools": [{ "name": "list", "risk": "read" }],
                })],
                vec![],
            )
            .unwrap();
            cognia_plugin_runtime::permissions::grant_permission_for_state(
                &plugins,
                PLUGIN.into(),
                endpoints::MCP_PERMISSION.into(),
                "user".into(),
                None,
                None,
            )
            .unwrap();
            let endpoint_id = grant(
                &plugins,
                PLUGIN,
                "service",
                Picked::Mcp {
                    url: "http://127.0.0.1:7001/mcp".into(),
                },
                "",
                None,
                None,
            )
            .unwrap()
            .id;
            let helper = dir.path().join("helper.mjs");
            std::fs::write(&helper, HELPER).unwrap();
            Self {
                helper: helper.to_string_lossy().into_owned(),
                _dir: dir,
                plugins,
                endpoint_id,
            }
        }

        async fn ask(&self, op: &str, more: Value) -> Result<Value, String> {
            let mut request = json!({
                "op": op, "pluginId": PLUGIN, "endpointId": self.endpoint_id,
            });
            request
                .as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            endpoint_sign_in(
                &self.plugins,
                Some(self.helper.clone()),
                serde_json::from_value(request).unwrap(),
            )
            .await
        }

        async fn start(&self) -> String {
            let callback = json!({ "kind": "loopback", "url": "http://127.0.0.1:50001/callback" });
            let started = self
                .ask(
                    "start",
                    json!({ "callback": callback, "deviceId": "laptop" }),
                )
                .await
                .unwrap();
            started["attempt_id"].as_str().unwrap().to_owned()
        }

        fn log(&self) -> Vec<Value> {
            std::fs::read_to_string(format!("{}.log", self.helper))
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }

        fn state(&self) -> String {
            self.log().last().unwrap()["input"]["state"]
                .as_str()
                .unwrap()
                .to_owned()
        }
    }

    #[tokio::test]
    async fn the_device_that_started_finishes_once_and_never_sees_the_token() {
        let rig = Rig::new();
        assert_eq!(
            rig.ask("status", json!({})).await.unwrap()["signedIn"],
            false
        );
        let attempt = rig.start().await;
        let state = rig.state();
        // The address and the scopes come from the record.
        let config = &rig.log()[0]["input"]["server"]["config"];
        assert_eq!(config["url"], "http://127.0.0.1:7001/mcp");
        assert_eq!(config["trustedOrigin"], "http://127.0.0.1:7001");
        assert_eq!(config["scopes"], json!(["read"]));

        let complete = |device: &str, state: &str| json!({ "attemptId": attempt, "deviceId": device, "code": "good", "state": state });
        assert!(rig
            .ask("complete", complete("phone", &state))
            .await
            .is_err());
        assert!(rig
            .ask("complete", complete("laptop", "guess"))
            .await
            .is_err());
        let done = rig
            .ask("complete", complete("laptop", &state))
            .await
            .unwrap();
        assert_eq!(done, json!({ "signedIn": true }));
        assert!(rig
            .ask("complete", complete("laptop", &state))
            .await
            .is_err());

        let status = rig.ask("status", json!({})).await.unwrap();
        assert_eq!(status["signedIn"], true);
        assert!(!status.to_string().contains("token-1"));
        assert_eq!(rig.ask("access", json!({})).await.unwrap(), "token-1");
        // Refused by the server, and there is nothing to renew it with.
        let renewed = rig.ask("access", json!({ "renew": true })).await.unwrap();
        assert_eq!(renewed, Value::Null);
    }

    #[tokio::test]
    async fn a_code_of_another_server_and_a_refused_code_end_the_attempt() {
        let rig = Rig::new();
        for more in [
            json!({ "code": "good", "iss": "https://other.example" }),
            json!({ "code": "bad", "iss": "http://127.0.0.1:7001/" }),
        ] {
            let attempt = rig.start().await;
            let mut request =
                json!({ "attemptId": attempt, "deviceId": "laptop", "state": rig.state() });
            request
                .as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            assert!(rig.ask("complete", request.clone()).await.is_err());
            assert_eq!(
                rig.ask("status", json!({})).await.unwrap()["signedIn"],
                false
            );
            assert!(rig.ask("complete", request).await.is_err());
        }
    }

    #[tokio::test]
    async fn only_known_callback_addresses_are_accepted() {
        for url in [
            "https://127.0.0.1:1/callback",
            "http://192.168.1.2:1/callback",
            "http://127.0.0.1/callback",
            "http://127.0.0.1:1/other",
            "http://127.0.0.1:1/callback?next=x",
            "cognia://callback",
        ] {
            assert!(checked_loopback(url).is_err(), "{url}");
        }
        assert!(checked_loopback("http://localhost:41999/callback").is_ok());
    }

    #[tokio::test]
    async fn a_host_without_an_address_of_its_own_says_so() {
        // `COGNIA_PUBLIC_URL` is not set in tests.
        let rig = Rig::new();
        let started = rig
            .ask(
                "start",
                json!({ "callback": { "kind": "public" }, "deviceId": "phone" }),
            )
            .await
            .unwrap();
        assert_eq!(started["ok"], false);
        assert_eq!(started["status"], "no-public-address");
        assert!(started.get("authorization_url").is_none());
    }

    #[test]
    fn a_public_address_that_only_this_machine_reaches_is_none() {
        for local in [
            "https://127.0.0.1:27890/cb",
            "https://localhost/cb",
            "https://cognia.localhost/cb",
            "https://[::1]:27890/cb",
            "https://0.0.0.0/cb",
        ] {
            assert!(public_callback(Ok(local.into())).is_err(), "{local}");
        }
        for reachable in ["https://brain.example/cb", "https://192.168.1.2:27890/cb"] {
            assert_eq!(public_callback(Ok(reachable.into())).unwrap(), reachable);
        }
        assert!(public_callback(Err("not set".into())).is_err());
    }

    #[tokio::test]
    async fn signing_out_revokes_and_removing_the_endpoint_deletes_the_token() {
        for sign_out in [true, false] {
            let rig = Rig::new();
            let attempt = rig.start().await;
            let request = json!({
                "attemptId": attempt, "deviceId": "laptop", "code": "good", "state": rig.state(),
            });
            rig.ask("complete", request).await.unwrap();
            let endpoint = endpoints::mcp_endpoint(&rig.plugins, PLUGIN, &rig.endpoint_id).unwrap();
            let key = endpoints::sign_in_key(&endpoint.account_id, &rig.endpoint_id);
            assert!(super::super::load(&key).unwrap().is_some());
            if sign_out {
                rig.ask("sign-out", json!({})).await.unwrap();
                let last = rig.log().pop().unwrap();
                assert_eq!(last["mode"], "revoke");
                assert_eq!(last["input"]["entry"]["tokens"]["access_token"], "token-1");
            } else {
                remove(&rig.plugins, PLUGIN, &rig.endpoint_id).unwrap();
            }
            assert!(super::super::load(&key).unwrap().is_none());
        }
    }
}
