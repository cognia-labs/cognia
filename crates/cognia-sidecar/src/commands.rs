//! Host-agnostic Agent Host sidecar command builders, request validators,
//! and stdin dispatchers shared by the desktop Tauri shell and headless RPC.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::host::SidecarHost;
use super::supervisor::{
    spawn as spawn_sidecar, spawn_for_new_work, spawn_for_turn, SidecarState, PROCESS_RETIRING,
};
use cognia_hooks as hooks;

/// Options the frontend can pass per-send. Mirrors a subset of the SDK's
/// `Options` shape — anything we don't recognise is forwarded verbatim.
///
/// All fields are skipped on serialization when `None` so the sidecar (and
/// downstream SDK) sees `undefined`/missing rather than `null`. Passing
/// `null` for `systemPrompt` etc. trips a `Cannot read properties of null`
/// crash inside the SDK's option parser.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendOptions {
    /// P6c Host-only proof. Deserialization can never set it; prevents loading
    /// Host hooks/settings after the companion has stripped person options.
    #[serde(skip)]
    pub person_tool_less: bool,
    /// W3C parent context for renderer → Rust → sidecar trace continuity.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub traceparent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    /// Dynamic system-prompt tail. The sidecar folds this together with
    /// `system_prompt` (the stable base) into the SDK's typed
    /// `systemPrompt: string | string[]` shape, so the two can be set together.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub append_system_prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disallowed_tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub additional_directories: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<std::collections::HashMap<String, String>>,
    /// Per-name MCP server config map, forwarded verbatim to the SDK.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<std::collections::HashMap<String, Value>>,
    /// Hard cap on agentic turns inside a single SDK invocation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_turns: Option<u32>,
    /// Forward partial-message stream events (requires SDK streaming mode).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_partial_messages: Option<bool>,
    /// Which on-disk settings sources the SDK loads — subset of
    /// `["user", "project", "local"]`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setting_sources: Option<Vec<String>>,
    /// Dynamic subagent definitions keyed by name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agents: Option<std::collections::HashMap<String, Value>>,
    /// When true, only `mcp_servers` from this options blob are loaded; the SDK
    /// does not auto-discover others from settings.json.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strict_mcp_config: Option<bool>,
    /// SDK effort level (`low|medium|high|xhigh|max`). Forwarded verbatim.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// Resume an existing SDK session by id. Mutually exclusive with
    /// `fork_from_session_id`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume_session_id: Option<String>,
    /// Fork a new branch from an existing SDK session id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fork_from_session_id: Option<String>,

    // ---- Provider routing (multi-provider port) -----------------------------
    /// Provider id this turn dispatches against. `None` (or `"anthropic"`)
    /// keeps the legacy Claude Agent SDK path; any other value flows through
    /// `sidecar/dispatch/ai-sdk.mjs`. Built-ins: `anthropic`, `openai`,
    /// `google`, `mistral`, `cohere`, `openrouter`. Custom provider ids also
    /// accepted (their AI SDK protocol arrives in `provider_credentials`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// Per-call credentials. Travels with the request so the sidecar never
    /// reads keys from disk. `protocol` is the AI SDK family for non-built-in
    /// provider ids (`"openai"|"anthropic"|"google"|"mistral"|"cohere"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_credentials: Option<ProviderCredentials>,
    /// Alias resolution metadata. Sidecar ignores this — it's surfaced for
    /// renderer-side fallback retries + the routing-decision badge in
    /// message metadata.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias_resolution: Option<Value>,
    /// Routing strategy + reason. Sidecar passes verbatim back to the renderer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routing_decision: Option<Value>,

    /// Catch-all for forward-compatibility: any extra fields are merged into
    /// the JSON payload sent to the sidecar.
    #[serde(flatten)]
    pub extra: std::collections::HashMap<String, Value>,
}

/// Per-call provider credentials. Sent inline with the request rather than
/// looked up from disk so the sidecar can stay credential-free.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCredentials {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// `baseURL` on the wire, as the renderer and the sidecar spell it. The
    /// camelCase rename alone yields `baseUrl`, which made serde drop every
    /// base URL here and send a relay's key to its client's default host.
    #[serde(
        rename = "baseURL",
        alias = "baseUrl",
        skip_serializing_if = "Option::is_none"
    )]
    pub base_url: Option<String>,
    /// AI SDK protocol family: one of `"openai"`, `"anthropic"`, `"google"`,
    /// `"mistral"`, `"cohere"`. Required when `provider` is a custom id; for
    /// built-in providers the sidecar derives the protocol from the id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    /// Explicit OpenAI endpoint family: `"auto"` | `"responses"` | `"chat"`.
    /// Overrides the sidecar's host heuristic so the Responses API can be used
    /// on Azure OpenAI, on compatible gateways that proxy `/responses`, and on
    /// custom base URLs. Like `headers`, it MUST round-trip this strictly-typed
    /// boundary or the sidecar's `decideOpenAiEndpointFlavor` never sees it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_flavor: Option<String>,
    /// Extra default headers forwarded to the provider client. Used by the
    /// Codex ChatGPT-login path (`ChatGPT-Account-Id`, `OpenAI-Beta`,
    /// `originator`, `OAI-Product-Sku`). Must round-trip the boundary so the
    /// sidecar can attach them — a strictly-typed struct would otherwise drop
    /// them silently.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<std::collections::HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bedrock_auth_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_key_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret_access_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_arn: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_session_name: Option<String>,
}

impl SendOptions {
    /// Validate field combinations the SDK will reject anyway. Surfacing the
    /// error here gives a clean message instead of a parser crash inside Node.
    fn validate(&self) -> Result<(), String> {
        // NOTE: `system_prompt` + `append_system_prompt` are NOT mutually
        // exclusive. The Agent SDK 0.3.183 migration dropped the top-level
        // `appendSystemPrompt` option, so the sidecar now folds the two into the
        // typed `systemPrompt: string | string[]` form (`foldSystemPrompt` on the
        // anthropic path, concatenation on the ai-sdk path). `resolveSendOptions`
        // routinely sets both — a base/character/twin system prompt plus a
        // dynamic appended section (brief/plan mode, output style, A2UI, sandbox
        // hint, goal/branch context seed) — so rejecting both-set broke every
        // such turn at this boundary before it could reach the sidecar.
        if self.resume_session_id.is_some() && self.fork_from_session_id.is_some() {
            return Err("resumeSessionId and forkFromSessionId are mutually exclusive".into());
        }
        if let Some(turns) = self.max_turns {
            if turns == 0 || turns > 100 {
                return Err("maxTurns must be in 1..=100".into());
            }
        }
        if let Some(sources) = self.setting_sources.as_ref() {
            for s in sources {
                if !matches!(s.as_str(), "user" | "project" | "local") {
                    return Err(format!("invalid settingSources entry: {s}"));
                }
            }
        }
        // Provider id is otherwise free-form (custom providers are allowed)
        // but an empty string is always wrong.
        if let Some(p) = self.provider.as_ref() {
            if p.is_empty() {
                return Err("provider must not be empty".into());
            }
        }
        // The AI SDK protocol field, when present, must name a family the
        // sidecar's dispatch table knows about.
        if let Some(creds) = self.provider_credentials.as_ref() {
            if let Some(proto) = creds.protocol.as_ref() {
                if !matches!(
                    proto.as_str(),
                    "openai" | "anthropic" | "google" | "mistral" | "cohere" | "azure" | "bedrock"
                ) {
                    return Err(format!("invalid providerCredentials.protocol: {proto}"));
                }
            }
            if let Some(flavor) = creds.api_flavor.as_ref() {
                if !matches!(flavor.as_str(), "auto" | "responses" | "chat") {
                    return Err(format!("invalid providerCredentials.apiFlavor: {flavor}"));
                }
            }
            if let Some(mode) = creds.bedrock_auth_mode.as_ref() {
                if !matches!(mode.as_str(), "api-key" | "iam" | "default-chain") {
                    return Err(format!(
                        "invalid providerCredentials.bedrockAuthMode: {mode}"
                    ));
                }
                if creds
                    .region
                    .as_deref()
                    .unwrap_or_default()
                    .trim()
                    .is_empty()
                {
                    return Err("providerCredentials.region is required for Bedrock".into());
                }
            }
        }
        Ok(())
    }

    /// Fill the API key of a turn that names a provider but carries no key of
    /// its own, from `key_for` (ADR-0224: keys a paired owner device sealed
    /// on this Host, which a phone driving the Host cannot hold). A key the
    /// turn carries always wins, Bedrock is left alone, and any non-empty
    /// `baseURL` must match the provider's canonical official endpoint so a
    /// Host-sealed key can never be sent to an arbitrary custom endpoint.
    /// Returns whether it filled.
    pub fn fill_missing_provider_key(
        &mut self,
        key_for: impl FnOnce(&str) -> Option<String>,
    ) -> bool {
        let Some(provider) = self.provider.as_deref().filter(|id| !id.is_empty()) else {
            return false;
        };
        if provider == "bedrock" {
            return false;
        }
        let carried = self
            .provider_credentials
            .as_ref()
            .and_then(|creds| creds.api_key.as_deref())
            .is_some_and(|key| !key.trim().is_empty());
        if carried {
            return false;
        }
        if let Some(base_url) = self
            .provider_credentials
            .as_ref()
            .and_then(|creds| creds.base_url.as_deref())
            .map(str::trim)
            .filter(|url| !url.is_empty())
        {
            if !allows_host_sealed_provider_endpoint(provider, base_url) {
                log::warn!(
                    "refusing to fill host-sealed provider key for {provider}: endpoint does not match canonical host"
                );
                return false;
            }
        }
        let Some(key) = key_for(provider).filter(|key| !key.trim().is_empty()) else {
            return false;
        };
        self.provider_credentials
            .get_or_insert_with(ProviderCredentials::default)
            .api_key = Some(key);
        true
    }
}


/// Canonical API hosts permitted to receive a Host-sealed key for a built-in
/// provider. Mirrors `BUILT_IN_PROVIDER_CATALOG` and `VENDOR_API_HOSTS`.
pub fn allows_host_sealed_provider_endpoint(provider: &str, base_url: &str) -> bool {
    let trimmed = base_url.trim();
    if trimmed.is_empty() {
        return true;
    }
    let Ok(parsed) = url::Url::parse(trimmed) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    let scheme = parsed.scheme();
    let Some(host) = parsed.host_str().map(|h| h.to_ascii_lowercase()) else {
        return false;
    };
    let port = parsed.port_or_known_default();
    if provider == "azure" {
        return scheme == "https"
            && port == Some(443)
            && (host.ends_with(".openai.azure.com")
                || host.ends_with(".services.ai.azure.com")
                || host.ends_with(".cognitiveservices.azure.com"));
    }
    if let Some(local_port) = canonical_local_provider_port(provider) {
        return scheme == "http"
            && (host == "localhost" || host == "127.0.0.1")
            && port == Some(local_port);
    }
    if scheme != "https" || port != Some(443) {
        return false;
    }
    canonical_cloud_provider_hosts(provider)
        .iter()
        .any(|allowed| *allowed == host.as_str())
}

fn canonical_local_provider_port(provider: &str) -> Option<u16> {
    match provider {
        "ollama" => Some(11434),
        "magpie" => Some(3425),
        "lmstudio" => Some(1234),
        "llamacpp" | "llamafile" | "localai" => Some(8080),
        "vllm" => Some(8000),
        "jan" => Some(1337),
        "textgenwebui" | "tabbyapi" => Some(5000),
        "koboldcpp" => Some(5001),
        "cliproxyapi" => Some(8317),
        _ => None,
    }
}

fn canonical_cloud_provider_hosts(provider: &str) -> &'static [&'static str] {
    match provider {
        "openai" | "codex" => &["api.openai.com"],
        "anthropic" => &["api.anthropic.com"],
        "google" | "gemini" => &["generativelanguage.googleapis.com"],
        "mistral" => &["api.mistral.ai"],
        "cohere" => &["api.cohere.com", "api.cohere.ai"],
        "deepseek" | "deepseek-anthropic" => &["api.deepseek.com"],
        "groq" => &["api.groq.com"],
        "xai" => &["api.x.ai"],
        "togetherai" => &["api.together.xyz"],
        "openrouter" | "openrouter-anthropic" => &["openrouter.ai"],
        "commandcode" => &["api.commandcode.ai"],
        "opencode" | "opencode-go" => &["opencode.ai"],
        "fireworks" => &["api.fireworks.ai"],
        "cerebras" => &["api.cerebras.ai"],
        "sambanova" => &["api.sambanova.ai"],
        "siliconflow" | "siliconflow-anthropic" => &["api.siliconflow.cn"],
        "moonshot" | "kimi-anthropic" => &["api.moonshot.cn"],
        "kimi-coding" => &["api.kimi.com"],
        "doubao" | "volcengine" | "volcengine-agentplan" => &[
            "ark.cn-beijing.volces.com",
            "ark.ap-southeast.bytepluses.com",
        ],
        "baichuan" => &["api.baichuan-ai.com"],
        "lingyi" | "yi" => &["api.lingyiwanwu.com"],
        "stepfun" | "stepfun-anthropic" => &["api.stepfun.com"],
        "perplexity" => &["api.perplexity.ai"],
        "deepinfra" => &["api.deepinfra.com"],
        "novita" | "novita-anthropic" => &["api.novita.ai"],
        "lepton" => &["llama3-70b.lepton.run"],
        "aiproxy" => &["api.aiproxy.io"],
        "ohmygpt" => &["api.ohmygpt.com"],
        "zhipu" | "glm-anthropic" | "internlm2.5-latest" => &["open.bigmodel.cn"],
        "glm-anthropic-intl" => &["api.z.ai"],
        "minimax" | "minimax-anthropic" => &["api.minimaxi.com"],
        "minimax-anthropic-intl" => &["api.minimax.io"],
        "qwen" | "yi-medium" | "bailian-anthropic" => {
            &["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"]
        }
        "internlm" => &["internlm-chat.intern-ai.org.cn"],
        "nvidia" => &["integrate.api.nvidia.com"],
        "huggingface" => &["api-inference.huggingface.co"],
        "replicate" => &["api.replicate.com"],
        "github" => &["models.inference.ai.azure.com"],
        "ai21" => &["api.ai21.com"],
        "baidu" => &["aip.baidubce.com"],
        "qianfan-coding" => &["qianfan.baidubce.com"],
        "tencent" => &["hunyuan.tencentcloudapi.com"],
        "modelscope" | "modelscope-anthropic" => &["api-inference.modelscope.cn"],
        "voyage" => &["api.voyageai.com"],
        "jina" => &["api.jina.ai"],
        "fal" => &["rest.alpha.fal.ai"],
        "longcat-anthropic" => &["api.longcat.chat"],
        "xiaomi-mimo" | "xiaomi-mimo-anthropic" => &["api.xiaomimimo.com"],
        "qiniu-anthropic" => &["api.qnaigc.com"],
        "shengsuanyun" => &["router.shengsuanyun.com"],
        "packycode" => &["www.packyapi.com"],
        _ => &[],
    }
}

/// Snapshot of sidecar readiness, active session IDs, and sandbox capability flags.
#[derive(Debug, Serialize)]
pub struct SidecarStatus {
    pub ready: bool,
    #[serde(rename = "liveSessionIds")]
    pub live_session_ids: Vec<String>,
    /// Whether this Host can run `run_code` (ADR-0117 Code / Both), read from
    /// the launcher the live sidecar was handed. Optional on the wire: an
    /// older Host omits it, which the renderer reads as unavailable.
    #[serde(rename = "codeSandbox")]
    pub code_sandbox: crate::code_sandbox::CodeSandboxCapability,
}

/// Execution-spec contract versions this host understands.
///
/// Mirrors `RESOLVED_SPEC_VERSION` in
/// `packages/agent-config-types/src/agent-execution.ts`. v1 is still accepted
/// because flag-off callers keep emitting it until the resolver is
/// default-on; v2 adds per-capability `support` verdicts.
pub const SUPPORTED_EXECUTION_SPEC_VERSION_MIN: i64 = 1;
pub const SUPPORTED_EXECUTION_SPEC_VERSION_MAX: i64 = 2;

/// Shallow skew guard for `options.execution`. Pure so it is unit-testable
/// without a running sidecar.
///
/// Deep validation stays renderer-side (`validateAgentExecutionSendSpec`).
/// This only answers "could this host have produced or understood it".
/// Rejecting an unknown future version is deliberate: a host older than the
/// renderer must fail loudly rather than forward a spec whose semantics it
/// cannot honour.
pub fn execution_spec_is_acceptable(execution: &Value) -> bool {
    matches!(
        execution.get("specVersion").and_then(|v| v.as_i64()),
        Some(SUPPORTED_EXECUTION_SPEC_VERSION_MIN..=SUPPORTED_EXECUTION_SPEC_VERSION_MAX)
    ) && execution
        .get("runtimeAdapter")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.is_empty())
}

/// The one adapter family the Node sidecar does not serve. External agents
/// (ACP, Codex app-server, OpenCode, Pi, A2A, ...) run behind
/// `ExternalAgentManager` with their own process and transport boundary; the
/// sidecar's dispatcher throws on this id by design, so a send that carries it
/// must be refused HERE, before it reaches a process that would die on it.
pub fn execution_spec_names_external_runtime(execution: &Value) -> bool {
    execution
        .get("runtimeAdapter")
        .and_then(|v| v.as_str())
        .is_some_and(|s| s == "external")
}

// The `agent_*` commands accept the renderer's idempotency key; the deprecated
// `claude_*` aliases do not, because nothing that calls them stamps one.

/// Start the Agent Host without sending model work and resolve only after its
/// ready handshake. Recovery uses this explicit lifecycle command before its
/// read-only status probe; ordinary send paths retain their lazy spawn.
pub async fn agent_start_with_host(
    host: Arc<dyn SidecarHost>,
    state: SidecarState,
) -> Result<SidecarStatus, String> {
    spawn_sidecar(host, state.clone()).await?;
    state.wait_until_ready().await?;
    claude_sidecar_status_impl(&state).await
}

/// Host-generic body of `agent_send` (ADR-0059 R6). The desktop command
/// wraps the `AppHandle` in a `TauriSidecarHost`; the headless RPC arm (R7)
/// passes the `HeadlessSidecarHost` from the services registry.
pub async fn claude_send_with_host(
    host: Arc<dyn SidecarHost>,
    state: SidecarState,
    session_id: String,
    prompt: Value,
    options: Option<SendOptions>,
) -> Result<(), String> {
    claude_send_with_host_and_id(host, state, session_id, prompt, options, None).await
}

/// Sends a prompt turn to the sidecar via `host`, attaching an optional command ID.
pub async fn claude_send_with_host_and_id(
    host: Arc<dyn SidecarHost>,
    state: SidecarState,
    session_id: String,
    prompt: Value,
    options: Option<SendOptions>,
    command_id: Option<String>,
) -> Result<(), String> {
    let _perf = cognia_instrument::guard("claude.send");
    validate_send_request(&session_id, &prompt)?;
    // Native admission survives a WebView reload, including while spawn waits.
    // Pending holds are not owned by the old process generation being replaced.
    let token = state.begin_pending_run(&session_id, command_id.as_deref());
    let result = async {
        let person_tool_less = options
            .as_ref()
            .is_some_and(|options| options.person_tool_less);
        let mut opts_value = match options {
            Some(o) => {
                o.validate()?;
                serde_json::to_value(o).map_err(|e| e.to_string())?
            }
            None => Value::Object(Default::default()),
        };

        // Resolve the Host's hooks once and inject them into the SDK-native hook
        // pipeline. The SDK owns every built-in lifecycle event, including
        // UserPromptSubmit. Running that event here as well would execute each
        // configured handler twice because `buildAgentHooks` registers all SDK
        // lifecycle events. A person's turn runs none of the Host's hooks.
        let (host_hooks, allowed_http_hook_urls) = if person_tool_less {
            (None, None)
        } else {
            let cwd = opts_value
                .get("cwd")
                .and_then(|v| v.as_str())
                .map(String::from);
            // The loader applies the trust gate: project/local hooks load only
            // for a trusted cwd.
            let loaded = hooks::load_effective_settings(cwd.as_deref());
            (loaded.merged.hooks, loaded.allowed_http_hook_urls)
        };
        set_host_hooks(&mut opts_value, host_hooks, allowed_http_hook_urls);

        let msg = with_command_id(
            json!({
              "type": "send",
              "sessionId": session_id,
              "prompt": prompt,
              "options": opts_value,
            }),
            command_id,
        );
        loop {
            spawn_for_turn(Arc::clone(&host), state.clone(), &msg).await?;
            match state.write_pending_run_command(&msg, &token).await {
                // It had an uncaught exception just now. The turn has not
                // started, so the next process can take it.
                Err(error) if error == PROCESS_RETIRING => continue,
                written => break written,
            }
        }
    }
    .await;
    if result.is_err() {
        state.cancel_active_run(token);
    }
    result
}

/// Put the Host's hooks on the outgoing options, replacing anything the caller
/// sent. Only the Host decides which hooks run: a `hooks` value arriving through
/// the options' catch-all could load an untrusted project's commands or carry
/// a forged `source: "managed"`, which would make its entries fail closed with
/// managed authority. Each group's `source` is set by the Host's merge.
fn set_host_hooks(
    opts_value: &mut Value,
    host_hooks: Option<Value>,
    allowed_http_hook_urls: Option<Vec<String>>,
) {
    let Value::Object(map) = opts_value else {
        return;
    };
    map.remove("hooks");
    map.remove("allowedHttpHookUrls");
    if let Some(hooks) = host_hooks {
        map.insert("hooks".to_string(), hooks);
    }
    if let Some(urls) = allowed_http_hook_urls {
        map.insert("allowedHttpHookUrls".to_string(), json!(urls));
    }
}

fn validate_send_request(session_id: &str, prompt: &Value) -> Result<(), String> {
    if session_id.is_empty() {
        return Err("send: sessionId required".into());
    }
    if !prompt.is_string() && !prompt.is_array() {
        return Err("send: prompt must be string or content-block array".into());
    }
    Ok(())
}

/// Writes a JSON control frame for an active sidecar run.
pub async fn write_active_run_command(
    state: &SidecarState,
    message: &Value,
    session_id: &str,
    command_id: Option<&str>,
) -> Result<(), String> {
    let token = state.begin_pending_run(session_id, command_id);
    if let Err(error) = state.write_pending_run_command(message, &token).await {
        state.cancel_active_run(token);
        return Err(error);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Host-generic command bodies (ADR-0059 R7)
//
// The RPC dispatch arms resolve a `SidecarState` from either the Tauri app or
// the headless services registry and call these `_impl` functions; the
// `#[tauri::command]` wrappers delegate so desktop behavior is unchanged.
// ---------------------------------------------------------------------------

/// Attach the renderer's idempotency key to an outgoing sidecar command.
///
/// The sidecar dedupes on `commandId` (`agent-host.mjs:dropDuplicateCommand`),
/// and `AgentExecutionHandle` has always stamped one — but the `agent_*`
/// commands never DECLARED the parameter, so Tauri dropped it before the
/// payload was built. Deduplication was therefore dead from the desktop
/// renderer: a retried permission response was applied twice.
///
/// Optional because legacy `claude_*` callers do not stamp one, and a command
/// with no id must still be delivered (just not deduped).
fn with_command_id(mut msg: Value, command_id: Option<String>) -> Value {
    if let (Some(obj), Some(id)) = (msg.as_object_mut(), command_id) {
        if !id.is_empty() {
            obj.insert("commandId".into(), Value::String(id));
        }
    }
    msg
}

/// Requests interruption of an active sidecar session without an explicit command ID.
pub async fn claude_interrupt_impl(state: &SidecarState, session_id: String) -> Result<(), String> {
    claude_interrupt_impl_with_id(state, session_id, None).await
}

/// Requests interruption of an active sidecar session with an optional command ID and waits for settlement.
pub async fn claude_interrupt_impl_with_id(
    state: &SidecarState,
    session_id: String,
    command_id: Option<String>,
) -> Result<(), String> {
    let msg = with_command_id(
        json!({ "type": "interrupt", "sessionId": session_id }),
        command_id,
    );
    state.write_command(&msg).await?;
    state.wait_automation_settled(Some(&session_id)).await
}

/// Triggers conversation compaction on an active sidecar session.
pub async fn claude_compact_impl_with_id(
    state: &SidecarState,
    session_id: String,
    focus: Option<String>,
    command_id: Option<String>,
) -> Result<(), String> {
    let msg = with_command_id(
        json!({ "type": "compact", "sessionId": session_id, "focus": focus }),
        command_id,
    );
    state.write_command(&msg).await
}

/// Sends a tool-permission approval decision to the sidecar for an active session.
#[allow(clippy::too_many_arguments)]
pub async fn claude_approve_impl_with_id(
    state: &SidecarState,
    session_id: String,
    request_id: String,
    decision: String,
    message: Option<String>,
    updated_input: Option<Value>,
    command_id: Option<String>,
    interrupt: Option<bool>,
) -> Result<(), String> {
    let valid = matches!(decision.as_str(), "allow" | "allow_always" | "deny");
    if !valid {
        return Err(format!("invalid decision: {decision}"));
    }
    let payload = with_command_id(
        json!({
          "type": "permission_response",
          "sessionId": session_id,
          "requestId": request_id,
          "decision": decision,
          "message": message,
          "updatedInput": updated_input,
          "interrupt": interrupt,
        }),
        command_id,
    );
    state.write_command(&payload).await
}

/// Closes a live sidecar session and waits for pending automation state to settle.
pub async fn claude_close_session_impl_with_id(
    state: &SidecarState,
    session_id: String,
    command_id: Option<String>,
) -> Result<(), String> {
    let msg = with_command_id(
        json!({ "type": "close", "sessionId": session_id }),
        command_id,
    );
    state.write_command(&msg).await?;
    state.wait_automation_settled(Some(&session_id)).await
}

/// Returns the current sidecar readiness, live session list, and sandbox capability status.
pub async fn claude_sidecar_status_impl(state: &SidecarState) -> Result<SidecarStatus, String> {
    Ok(SidecarStatus {
        ready: state.is_ready().await,
        live_session_ids: state.live_session_ids(),
        code_sandbox: state.code_sandbox_capability().await,
    })
}

/// Dispatches a session restore command to the sidecar.
pub async fn claude_restore_impl(
    state: &SidecarState,
    session_id: String,
    messages: Value,
) -> Result<(), String> {
    let msg = json!({ "type": "restore", "sessionId": session_id, "messages": messages });
    state.write_command(&msg).await
}

fn build_set_mode_payload(
    session_id: String,
    mode: String,
    command_id: Option<String>,
) -> Result<Value, String> {
    if !matches!(
        mode.as_str(),
        "default" | "plan" | "acceptEdits" | "bypassPermissions" | "dontAsk" | "auto"
    ) {
        return Err(format!("unsupported permission mode: {mode}"));
    }
    Ok(with_command_id(
        json!({ "type": "set_mode", "sessionId": session_id, "mode": mode }),
        command_id,
    ))
}

/// Updates the active permission mode for a live sidecar session.
pub async fn claude_set_mode_impl_with_id(
    state: &SidecarState,
    session_id: String,
    mode: String,
    command_id: Option<String>,
) -> Result<(), String> {
    state
        .write_command(&build_set_mode_payload(session_id, mode, command_id)?)
        .await
}

/// Allowlisted Claude Agent SDK `Query` control methods the renderer may drive
/// on a live session (streaming-input-only methods — see `sidecar/dispatch/
/// control.mjs`). Defense-in-depth: the same allowlist is enforced in the
/// sidecar, but rejecting here too means a bad `method` never reaches stdin.
pub fn is_allowed_control_method(method: &str) -> bool {
    matches!(
        method,
        "accountInfo"
            | "applyFlagSettings"
            | "backgroundTasks"
            | "getContextUsage"
            | "initializationResult"
            | "mcpServerStatus"
            | "readFile"
            | "reconnectMcpServer"
            | "reinitialize"
            | "runtimeStatus"
            | "reloadOutputStyles"
            | "reloadExtensions"
            | "reloadPlugins"
            | "reloadSkills"
            | "rewindFiles"
            | "seedReadState"
            | "setMaxThinkingTokens"
            | "setMcpPermissionModeOverride"
            | "setMcpServers"
            | "setModel"
            | "setPermissionMode"
            | "steer"
            | "stopTask"
            | "supportedAgents"
            | "supportedCommands"
            | "supportedModels"
            | "toggleMcpServer"
            | "updateSettings"
    )
}

/// The allowlisted control methods that only read a live session's state.
///
/// A host charges a paired device's calls to a per-device bucket, and the
/// read-only bucket is the wide one. `claude_session_control` is a single
/// command whose methods do either, so its manifest entry is `side-effect`
/// and every call used to draw on the 10-token mutating bucket — including
/// the capability probes a chat issues around each turn, which left the
/// turn's own writes refused with `rate_limited`. These methods change
/// nothing, so they are charged as reads.
pub fn is_read_only_control_method(method: &str) -> bool {
    matches!(
        method,
        "accountInfo"
            | "backgroundTasks"
            | "getContextUsage"
            | "initializationResult"
            | "mcpServerStatus"
            | "readFile"
            | "runtimeStatus"
            | "supportedAgents"
            | "supportedCommands"
            | "supportedModels"
    )
}

/// Build the `control` JSON line written to the sidecar stdin. Pure so it is
/// unit-testable without a running sidecar.
fn build_session_control_payload(
    session_id: String,
    request_id: String,
    method: String,
    params: Option<Value>,
    command_id: Option<String>,
    remote_context: Option<Value>,
) -> Value {
    with_remote_context(
        with_command_id(
            json!({
                "type": "control",
                "sessionId": session_id,
                "requestId": request_id,
                "method": method,
                "params": params,
            }),
            command_id,
        ),
        remote_context,
    )
}

/// Names the paired device a request came from. The sidecar puts it on the
/// answer, so the event bus delivers the answer to that device alone.
fn with_remote_context(mut payload: Value, remote_context: Option<Value>) -> Value {
    if let Some(context) = remote_context {
        payload["remoteExecutionContext"] = context;
    }
    payload
}

/// The body behind [`claude_session_control`], shared with the companion RPC
/// arm so a paired phone drives the same allowlist and the same stdin frame
/// as the desktop webview (`rpc/chat.rs`). The `control_response` the sidecar
/// answers with rides `claude://message`, which every host publishes to the
/// companion event bus. `remote_context` is the asking device's, stamped by the
/// RPC arm; the Host's own calls pass none and no paired device sees the answer.
pub async fn claude_session_control_impl(
    state: &SidecarState,
    session_id: String,
    request_id: String,
    method: String,
    params: Option<Value>,
    command_id: Option<String>,
    remote_context: Option<Value>,
) -> Result<(), String> {
    if !is_allowed_control_method(&method) {
        return Err(format!("unsupported control method: {method}"));
    }
    let payload = build_session_control_payload(
        session_id,
        request_id,
        method,
        params,
        command_id,
        remote_context,
    );
    state.write_command(&payload).await
}

/// Allowlisted session-level Claude Agent SDK functions the renderer may drive
/// (see `sidecar/dispatch/session-api.mjs`). Kept separate from
/// [`is_allowed_control_method`] because these are module-level SDK exports
/// that operate on transcripts with no live session — five of them MUTATE a
/// user's session files, so an over-broad allowlist here deletes data rather
/// than merely erroring.
pub fn is_allowed_session_api_method(method: &str) -> bool {
    matches!(
        method,
        "archiveSession"
            | "deleteSession"
            | "forkSession"
            | "getSessionInfo"
            | "getSessionMessages"
            | "getSubagentMessages"
            | "importSessionToStore"
            | "listSessions"
            | "listSubagents"
            | "renameSession"
            | "resolveSettings"
            | "tagSession"
            | "unarchiveSession"
    )
}

/// Build the `session_api` JSON line written to the sidecar stdin. Pure so it
/// is unit-testable without a running sidecar.
fn build_session_api_payload(
    request_id: String,
    method: String,
    params: Option<Value>,
    send_options: Option<Value>,
    remote_context: Option<Value>,
) -> Value {
    with_remote_context(
        json!({
            "type": "session_api",
            "requestId": request_id,
            "method": method,
            "params": params,
            // Names the SessionStore backend for this call. The sidecar resolves it
            // to a live store; it never accepts a store from the renderer.
            "sendOptions": send_options,
        }),
        remote_context,
    )
}

/// The body behind [`agent_session_api`], shared with the companion RPC arm.
/// `host` names the sidecar supervisor for whichever process serves the call
/// (the Tauri app or `cognia-server`'s registry), exactly as
/// [`claude_send_with_host_and_id`] takes it, so the cold-start spawn works
/// on both. `remote_context` is as in [`claude_session_control_impl`].
pub async fn agent_session_api_impl(
    host: Arc<dyn SidecarHost>,
    state: SidecarState,
    request_id: String,
    method: String,
    params: Option<Value>,
    send_options: Option<Value>,
    remote_context: Option<Value>,
) -> Result<(), String> {
    if request_id.is_empty() {
        return Err("agent_session_api: requestId must not be empty".into());
    }
    if !is_allowed_session_api_method(&method) {
        return Err(format!("unsupported session api method: {method}"));
    }
    spawn_sidecar(host, state.clone()).await?;
    let payload =
        build_session_api_payload(request_id, method, params, send_options, remote_context);
    state.write_command(&payload).await
}

/// Validates and constructs a sidecar feature-call request payload.
pub fn build_feature_call_payload(mut request: Value) -> Result<Value, String> {
    let object = request
        .as_object_mut()
        .ok_or_else(|| "feature call request must be an object".to_string())?;
    let request_id = object
        .get("requestId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if request_id.is_empty() {
        return Err("feature call requestId must not be empty".into());
    }
    let operation = object
        .get("operation")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !matches!(
        operation,
        "language-generate"
            | "language-stream"
            | "embedding"
            | "bedrock-discover"
            | "opencode-v2-discover"
            | "mcp-discover"
            | "mcp-read-resource"
            | "mcp-get-prompt"
            | "mcp-call-tool"
            | "tool-host-start"
            | "tool-host-stop"
            | "tool-host-reply"
            | "code-graph-search"
    ) {
        return Err(format!("unsupported feature call operation: {operation}"));
    }
    object.insert("type".into(), Value::String("feature_call".into()));
    Ok(request)
}

/// [`build_feature_call_payload`] for this desktop's own renderer, with the
/// Host's hooks on a `tool-host-start` lease (ADR-0040, 2026-11-24 amendment,
/// D12): the lease runs Cognia's tools for an external agent, and its
/// settings hooks are the Host's, loaded for the lease's folder through the
/// trust gate — never what the caller sent.
pub fn build_local_feature_call_payload(request: Value) -> Result<Value, String> {
    let mut payload = build_feature_call_payload(request)?;
    with_tool_host_hooks(&mut payload, |cwd| {
        let loaded = hooks::load_effective_settings(cwd);
        (loaded.merged.hooks, loaded.allowed_http_hook_urls)
    });
    Ok(payload)
}

/// [`build_local_feature_call_payload`] for a server Host's own runtime, which
/// asks over the service plane. `runtime_context` names that runtime as the
/// origin: the answers cross the bus every paired device reads from, so each
/// frame needs its one reader, and an agent in a container reaches a tool host
/// only when both have the same origin.
pub fn build_host_feature_call_payload(
    request: Value,
    runtime_context: Value,
) -> Result<Value, String> {
    let mut payload = build_local_feature_call_payload(request)?;
    if let Some(tool_host) = payload.get_mut("toolHost").and_then(Value::as_object_mut) {
        tool_host.insert("remoteExecutionContext".into(), runtime_context.clone());
    }
    payload["remoteExecutionContext"] = runtime_context;
    Ok(payload)
}

/// Replace a `tool-host-start` lease's `sendOptions.hooks` with what `load`
/// returns for the lease's `cwd`. Any other operation is left as it is.
fn with_tool_host_hooks(
    payload: &mut Value,
    load: impl FnOnce(Option<&str>) -> (Option<Value>, Option<Vec<String>>),
) {
    if payload.get("operation").and_then(Value::as_str) != Some("tool-host-start") {
        return;
    }
    let Some(options) = payload
        .get_mut("toolHost")
        .and_then(|tool_host| tool_host.get_mut("sendOptions"))
    else {
        return;
    };
    let cwd = options.get("cwd").and_then(Value::as_str).map(String::from);
    let (host_hooks, allowed_http_hook_urls) = load(cwd.as_deref());
    set_host_hooks(options, host_hooks, allowed_http_hook_urls);
}

/// Narrow remote entry point: no provider credentials or general feature calls.
/// Lease ids are namespaced by the authenticated device, so another paired
/// device cannot renew, replace, answer, or close its tool host.
pub fn build_remote_tool_host_payload(
    request: Value,
    device_id: &str,
    remote_context: Value,
) -> Result<Value, String> {
    let object = request
        .as_object()
        .ok_or("tool host request must be an object")?;
    if object.keys().any(|key| {
        !matches!(
            key.as_str(),
            "requestId" | "operation" | "toolHost" | "credentials"
        )
    }) || object
        .get("credentials")
        .is_some_and(|value| value != &json!({}))
    {
        return Err("remote tool host accepts only lease controls".into());
    }
    let operation = object
        .get("operation")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !matches!(
        operation,
        "tool-host-start" | "tool-host-stop" | "tool-host-reply"
    ) {
        return Err("unsupported remote tool host operation".into());
    }
    let mut tool_host = object
        .get("toolHost")
        .and_then(Value::as_object)
        .cloned()
        .ok_or("tool host control must be an object")?;
    if tool_host.keys().any(|key| {
        !matches!(
            key.as_str(),
            "leaseId"
                | "sandboxAgentId"
                | "deferSandbox"
                | "ownerSessionId"
                | "sendOptions"
                | "renew"
                | "pause"
                | "kind"
                | "id"
                | "result"
                | "generation"
                | "remoteExecutionContext"
        )
    }) {
        return Err("unsupported remote tool host control field".into());
    }
    if let Some(options) = tool_host.get_mut("sendOptions") {
        let options = options
            .as_object_mut()
            .ok_or("tool host sendOptions must be an object")?;
        if options.keys().any(|key| {
            !matches!(
                key.as_str(),
                "pluginTools"
                    | "permissionMode"
                    | "permissionRuleset"
                    | "allowedTools"
                    | "disallowedTools"
                    | "toolResultReviewEnabled"
            )
        }) {
            return Err("remote tool host supports plugin tools only; Host builtins and credentials are not accepted".into());
        }
        // A tool host answers to the device. The Host admits its own plugins'
        // tools for a chat turn only, so an entry that claims one is refused.
        if options
            .get("pluginTools")
            .and_then(Value::as_array)
            .is_some_and(|tools| tools.iter().any(|tool| tool.get("runsOnHost").is_some()))
        {
            return Err("remote tool host does not run the Host's plugin tools".into());
        }
        options.insert("builtinTools".into(), json!({}));
        options.insert("planTools".into(), json!(false));
    }
    let lease_id = tool_host
        .get("leaseId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let prefix = format!("remote-tool-host:{device_id}:");
    if device_id.is_empty()
        || !device_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        || !lease_id.starts_with(&prefix)
        || lease_id.len() > 256
        || lease_id.len() <= prefix.len()
    {
        return Err("remote tool host lease belongs to another device".into());
    }
    let owner = tool_host
        .get("ownerSessionId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if owner.is_empty() || owner.len() > 256 {
        return Err("remote tool host requires an owner session".into());
    }
    if tool_host.get("sandboxAgentId").is_some_and(|value| {
        !value
            .as_str()
            .is_some_and(|id| !id.is_empty() && id.len() <= 256)
    }) {
        return Err("Invalid sandbox agent identity".into());
    }
    if tool_host.get("deferSandbox").is_some_and(|value| {
        !value.is_boolean()
            || value == &Value::Bool(true) && !tool_host.contains_key("sandboxAgentId")
    }) {
        return Err("Invalid deferred sandbox tool host".into());
    }
    // Never accept caller-authored origin metadata.
    tool_host.insert("remoteExecutionContext".into(), remote_context.clone());
    let mut payload = build_feature_call_payload(json!({
        "requestId": object.get("requestId"), "operation": operation,
        "credentials": {}, "toolHost": tool_host,
    }))?;
    payload["remoteExecutionContext"] = remote_context;
    Ok(payload)
}

/// Dispatches a scoped remote tool-host control command through the sidecar.
pub async fn remote_tool_host_control_impl(
    host: Arc<dyn SidecarHost>,
    state: SidecarState,
    request: Value,
    device_id: &str,
    remote_context: Value,
) -> Result<(), String> {
    let payload = build_remote_tool_host_payload(request, device_id, remote_context)?;
    write_feature_call(host, state, &payload).await
}

/// The body behind the desktop's `claude_feature_call`.
pub async fn local_feature_call_impl(
    host: Arc<dyn SidecarHost>,
    state: SidecarState,
    request: Value,
) -> Result<(), String> {
    let payload = build_local_feature_call_payload(request)?;
    write_feature_call(host, state, &payload).await
}

/// The body behind a server Host runtime's `agent_host_feature_call`.
pub async fn host_feature_call_impl(
    host: Arc<dyn SidecarHost>,
    state: SidecarState,
    request: Value,
    runtime_context: Value,
) -> Result<(), String> {
    let payload = build_host_feature_call_payload(request, runtime_context)?;
    write_feature_call(host, state, &payload).await
}

/// Stop a feature call that has not answered yet.
pub async fn feature_abort_impl(state: SidecarState, request_id: String) -> Result<(), String> {
    if request_id.is_empty() {
        return Err("feature call requestId must not be empty".into());
    }
    state
        .write_command(&json!({ "type": "feature_call_abort", "requestId": request_id }))
        .await
}

async fn write_feature_call(
    host: Arc<dyn SidecarHost>,
    state: SidecarState,
    payload: &Value,
) -> Result<(), String> {
    if feature_call_starts_work(payload) {
        spawn_for_new_work(host, state.clone()).await?;
    } else {
        spawn_sidecar(host, state.clone()).await?;
    }
    state.write_command(payload).await
}

/// Stopping, answering or renewing a tool host serves a turn that is running.
fn feature_call_starts_work(payload: &Value) -> bool {
    match payload.get("operation").and_then(Value::as_str) {
        Some("tool-host-stop" | "tool-host-reply") => false,
        Some("tool-host-start") => payload["toolHost"]["renew"] != Value::Bool(true),
        _ => true,
    }
}

/// Build the `plugin_tool_response` JSON line written to the sidecar stdin.
/// Pure so it is unit-testable without a running sidecar.
fn build_plugin_tool_response_payload(
    session_id: String,
    tool_use_id: String,
    result: Option<Value>,
    error: Option<String>,
) -> Value {
    json!({
      "type": "plugin_tool_response",
      "sessionId": session_id,
      "toolUseId": tool_use_id,
      "result": result,
      "error": error,
    })
}

/// Sends a plugin tool execution response back to the sidecar for a pending call.
pub async fn claude_plugin_tool_response_impl(
    state: &SidecarState,
    session_id: String,
    tool_use_id: String,
    result: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    let payload = build_plugin_tool_response_payload(session_id, tool_use_id, result, error);
    state.write_command(&payload).await
}

/// Build the `plugin_hook_response` JSON line written to the sidecar stdin.
/// Pure so it is unit-testable without a running sidecar.
pub fn build_plugin_hook_response_payload(
    session_id: String,
    exec_id: String,
    result: Option<Value>,
    error: Option<String>,
) -> Value {
    json!({
      "type": "plugin_hook_response",
      "sessionId": session_id,
      "execId": exec_id,
      "result": result,
      "error": error,
    })
}

/// Build the `tool_result_decision` JSON line written to the sidecar stdin.
/// Pure so it is unit-testable without a running sidecar.
fn build_tool_result_decision_payload(
    session_id: String,
    review_id: String,
    updated_tool_output: Option<Value>,
) -> Value {
    json!({
      "type": "tool_result_decision",
      "sessionId": session_id,
      "reviewId": review_id,
      "updatedToolOutput": updated_tool_output,
    })
}

/// Sends a post-tool-result decision frame back to the sidecar.
pub async fn claude_tool_result_decision_impl(
    state: &SidecarState,
    session_id: String,
    review_id: String,
    updated_tool_output: Option<Value>,
) -> Result<(), String> {
    let payload = build_tool_result_decision_payload(session_id, review_id, updated_tool_output);
    state.write_command(&payload).await
}

/// Build the `call_reserve_decision` JSON line written to the sidecar stdin.
/// Pure so it is unit-testable without a running sidecar. `decision` is
/// validated: anything but `granted` / `refused` / `bypass` is rejected so the
/// command cannot be used to inject another frame type.
fn build_call_reserve_decision_payload(
    session_id: String,
    request_id: String,
    decision: String,
    attempt_id: Option<String>,
    attempt_no: Option<u32>,
    code: Option<String>,
    message: Option<String>,
) -> Result<Value, String> {
    if !matches!(decision.as_str(), "granted" | "refused" | "bypass") {
        return Err(format!("unexpected call reserve decision: {decision}"));
    }
    let mut object = serde_json::Map::new();
    object.insert("type".into(), Value::String("call_reserve_decision".into()));
    object.insert("sessionId".into(), Value::String(session_id));
    object.insert("requestId".into(), Value::String(request_id));
    object.insert("decision".into(), Value::String(decision));
    if let Some(attempt_id) = attempt_id {
        object.insert("attemptId".into(), Value::String(attempt_id));
    }
    if let Some(attempt_no) = attempt_no {
        object.insert("attemptNo".into(), Value::from(attempt_no));
    }
    if let Some(code) = code {
        object.insert("code".into(), Value::String(code));
    }
    if let Some(message) = message {
        object.insert("message".into(), Value::String(message));
    }
    Ok(Value::Object(object))
}

/// The body of `claude_call_reserve_decision`, shared with the companion
/// RPC's `claude_call_reserve_respond` arm (ADR-0188): a web or mobile
/// companion whose renderer started the turn answers the reservation through
/// the paired host, which writes the same frame to its own sidecar.
#[allow(clippy::too_many_arguments)]
pub async fn claude_call_reserve_decision_impl(
    state: &SidecarState,
    session_id: String,
    request_id: String,
    decision: String,
    attempt_id: Option<String>,
    attempt_no: Option<u32>,
    code: Option<String>,
    message: Option<String>,
) -> Result<(), String> {
    let payload = build_call_reserve_decision_payload(
        session_id, request_id, decision, attempt_id, attempt_no, code, message,
    )?;
    state.write_command(&payload).await
}

/// Forwards a protocol-adapter control message to the sidecar.
pub async fn claude_protocol_adapter_message_impl(
    state: &SidecarState,
    message: Value,
) -> Result<(), String> {
    let kind = message.get("type").and_then(Value::as_str).unwrap_or("");
    if !matches!(
        kind,
        "protocol_adapter_chunk" | "protocol_adapter_done" | "protocol_adapter_error"
    ) {
        return Err(format!("unexpected protocol adapter message type: {kind}"));
    }
    state.write_command(&message).await
}

// =============================================================================
// Tests
// =============================================================================

#[cfg(test)]
mod tests {
    #[test]
    fn only_calls_that_begin_something_count_as_new_work() {
        let starts = |payload: Value| feature_call_starts_work(&payload);
        assert!(starts(json!({ "operation": "language-stream" })));
        assert!(starts(
            json!({ "operation": "tool-host-start", "toolHost": { "leaseId": "a" } })
        ));
        for running in [
            json!({ "operation": "tool-host-start", "toolHost": { "leaseId": "a", "renew": true } }),
            json!({ "operation": "tool-host-reply", "toolHost": { "leaseId": "a" } }),
            json!({ "operation": "tool-host-stop", "toolHost": { "leaseId": "a" } }),
        ] {
            assert!(!starts(running.clone()), "{running}");
        }
    }

    #[test]
    fn build_feature_call_payload_allows_mcp_call_tool_and_rejects_unknown() {
        let ok = build_feature_call_payload(serde_json::json!({
            "requestId": "req-mcp-1",
            "operation": "mcp-call-tool",
            "mcpToolName": "list-events"
        }))
        .expect("mcp-call-tool should be accepted");
        assert_eq!(ok["type"], "feature_call");
        assert_eq!(ok["operation"], "mcp-call-tool");

        let err = build_feature_call_payload(serde_json::json!({
            "requestId": "req-bad-1",
            "operation": "mcp-arbitrary-unknown"
        }))
        .expect_err("unknown operation must be rejected");
        assert!(err.contains("unsupported feature call operation"));
    }

    #[test]
    fn a_host_runtime_call_names_the_runtime_as_its_only_reader() {
        let runtime = json!({ "originDeviceId": "brain-local", "sessionId": "chat-1" });
        let call = build_host_feature_call_payload(
            json!({
                "requestId": "r1",
                "operation": "mcp-discover",
                "remoteExecutionContext": { "originDeviceId": "device-a" },
            }),
            runtime.clone(),
        )
        .unwrap();
        assert_eq!(call["type"], "feature_call");
        assert_eq!(call["remoteExecutionContext"], runtime);
        assert!(call.get("toolHost").is_none());

        let lease = build_host_feature_call_payload(
            json!({
                "requestId": "r2",
                "operation": "tool-host-start",
                "toolHost": {
                    "leaseId": "remote-tool-host:brain-local:1",
                    "ownerSessionId": "chat-1",
                    "remoteExecutionContext": { "originDeviceId": "device-a" },
                    "sendOptions": { "hooks": { "PreToolUse": "from the caller" } },
                },
            }),
            runtime.clone(),
        )
        .unwrap();
        assert_eq!(lease["remoteExecutionContext"], runtime);
        assert_eq!(lease["toolHost"]["remoteExecutionContext"], runtime);
        // The settings hooks are the Host's, as on a desktop's own lease.
        assert_ne!(
            lease["toolHost"]["sendOptions"]["hooks"]["PreToolUse"],
            "from the caller"
        );

        assert!(build_host_feature_call_payload(
            json!({ "requestId": "r3", "operation": "shell" }),
            runtime
        )
        .is_err());
    }

    #[test]
    fn p6c_person_tool_less_proof_is_host_only_and_not_a_wire_option() {
        let input: SendOptions = serde_json::from_value(json!({"personToolLess":true})).unwrap();
        assert!(!input.person_tool_less);
        let trusted = SendOptions { person_tool_less:true, ..Default::default() };
        assert!(serde_json::to_value(trusted).unwrap().get("personToolLess").is_none());
    }

    #[test]
    fn deferred_remote_tools_require_a_sandbox_identity_and_keep_host_targets_private() {
        let context = serde_json::json!({"originDeviceId":"device-a"});
        let request = serde_json::json!({"requestId":"request-1", "operation":"tool-host-start", "credentials":{}, "toolHost":{"leaseId":"remote-tool-host:device-a:lease-1", "ownerSessionId":"chat-1", "sandboxAgentId":"unspawned-parent", "deferSandbox":true}});
        let prepared =
            super::build_remote_tool_host_payload(request.clone(), "device-a", context.clone())
                .unwrap();
        assert_eq!(prepared["toolHost"]["deferSandbox"], true);
        for bad in [serde_json::json!("true"), serde_json::json!(0)] {
            let mut input = request.clone();
            input["toolHost"]["deferSandbox"] = bad;
            assert!(
                super::build_remote_tool_host_payload(input, "device-a", context.clone()).is_err()
            );
        }
        let mut missing = request.clone();
        missing["toolHost"]
            .as_object_mut()
            .unwrap()
            .remove("sandboxAgentId");
        assert!(
            super::build_remote_tool_host_payload(missing, "device-a", context.clone()).is_err()
        );
        for key in ["port", "host", "sandboxToolHostLeaseId"] {
            let mut input = request.clone();
            input["toolHost"][key] = serde_json::json!("forged");
            assert!(
                super::build_remote_tool_host_payload(input, "device-a", context.clone()).is_err()
            );
        }
    }

    #[test]
    fn remote_tool_host_is_device_bound_and_operation_scoped() {
        let context = serde_json::json!({"originDeviceId":"device-a"});
        let request = serde_json::json!({"requestId":"request-1", "operation":"tool-host-start", "credentials":{}, "toolHost":{"leaseId":"remote-tool-host:device-a:lease-1", "ownerSessionId":"chat-1", "remoteExecutionContext":{"originDeviceId":"forged"}}});
        let payload =
            super::build_remote_tool_host_payload(request.clone(), "device-a", context.clone())
                .unwrap();
        assert_eq!(payload["remoteExecutionContext"], context);
        assert_eq!(payload["toolHost"]["remoteExecutionContext"], context);
        assert!(super::build_remote_tool_host_payload(
            request.clone(),
            "device-b",
            context.clone()
        )
        .is_err());
        let mut bad = request.clone();
        bad["operation"] = serde_json::json!("language-generate");
        assert!(super::build_remote_tool_host_payload(bad, "device-a", context.clone()).is_err());
        let mut bad = request.clone();
        bad["credentials"] = serde_json::json!({"apiKey":"secret"});
        assert!(super::build_remote_tool_host_payload(bad, "device-a", context.clone()).is_err());
        for key in [
            "cwd",
            "builtinTools",
            "builtinProcessSandbox",
            "providerCredentials",
            "env",
        ] {
            let mut bad = request.clone();
            bad["toolHost"]["sendOptions"] = json!({ (key): {} });
            assert!(
                super::build_remote_tool_host_payload(bad, "device-a", context.clone()).is_err()
            );
        }
        let mut hosted = request.clone();
        hosted["toolHost"]["sendOptions"] =
            json!({ "pluginTools": [{ "name": "note", "runsOnHost": true }] });
        assert!(
            super::build_remote_tool_host_payload(hosted, "device-a", context.clone()).is_err()
        );
        let mut plugin = request.clone();
        plugin["toolHost"]["sendOptions"] = json!({ "pluginTools": [] });
        let payload = super::build_remote_tool_host_payload(plugin, "device-a", context).unwrap();
        assert_eq!(
            payload["toolHost"]["sendOptions"]["builtinTools"],
            json!({})
        );
        assert_eq!(payload["toolHost"]["sendOptions"]["planTools"], false);
    }
    use super::*;

    /// `claude_sidecar_status` answers this struct over the companion RPC, and
    /// Its additive liveness field stays optional in the published contract
    /// so older hosts' ready-only responses remain valid.
    #[test]
    fn sidecar_status_serializes_the_host_turn_registry() {
        assert_eq!(
            serde_json::to_value(SidecarStatus {
                ready: true,
                live_session_ids: vec!["live".into()],
                code_sandbox: crate::code_sandbox::CodeSandboxCapability::available(
                    "macos-sandbox-exec",
                )
                .with_generation(2),
            })
            .unwrap(),
            serde_json::json!({
                "ready": true,
                "liveSessionIds": ["live"],
                "codeSandbox": { "available": true, "backend": "macos-sandbox-exec", "generation": 2 },
            })
        );
    }

    #[tokio::test]
    async fn sidecar_status_reports_a_fresh_hosts_empty_registry() {
        let value = serde_json::to_value(
            claude_sidecar_status_impl(&SidecarState::new())
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(value["ready"], json!(false));
        assert_eq!(value["liveSessionIds"], json!([]));
        // No sidecar yet: the answer is the next spawn's, with no generation.
        assert_eq!(
            value["codeSandbox"],
            serde_json::to_value(crate::code_sandbox::predicted_code_sandbox_capability()).unwrap()
        );
        assert!(value["codeSandbox"].get("generation").is_none());
    }

    fn parse(json_str: &str) -> SendOptions {
        serde_json::from_str(json_str).expect("valid SendOptions JSON")
    }

    #[test]
    fn send_request_validation_rejects_untrackable_inputs() {
        assert_eq!(
            validate_send_request("", &json!("hello")).unwrap_err(),
            "send: sessionId required"
        );
        assert_eq!(
            validate_send_request("s1", &json!({ "text": "hello" })).unwrap_err(),
            "send: prompt must be string or content-block array"
        );
        assert!(validate_send_request("s1", &json!("hello")).is_ok());
        assert!(validate_send_request("s1", &json!([{ "type": "text" }])).is_ok());
    }

    #[test]
    fn builds_plugin_tool_response_payload_with_result() {
        let p =
            build_plugin_tool_response_payload("s1".into(), "t1".into(), Some(json!("ok")), None);
        assert_eq!(p["type"], "plugin_tool_response");
        assert_eq!(p["sessionId"], "s1");
        assert_eq!(p["toolUseId"], "t1");
        assert_eq!(p["result"], json!("ok"));
        assert!(p["error"].is_null());
    }

    #[test]
    fn builds_plugin_tool_response_payload_with_error() {
        let p =
            build_plugin_tool_response_payload("s1".into(), "t1".into(), None, Some("boom".into()));
        assert_eq!(p["error"], "boom");
        assert!(p["result"].is_null());
    }

    #[test]
    fn attaches_the_renderer_idempotency_key_when_one_was_sent() {
        let msg = with_command_id(
            json!({ "type": "close", "sessionId": "s1" }),
            Some("cmd-7-abc".into()),
        );
        assert_eq!(msg["commandId"], "cmd-7-abc");
        assert_eq!(msg["type"], "close");
    }

    #[test]
    fn omits_the_key_entirely_when_absent_or_empty() {
        // The sidecar's dedupe is keyed on presence; an empty string would be a
        // key every command shares, collapsing unrelated commands into one.
        for id in [None, Some(String::new())] {
            let msg = with_command_id(json!({ "type": "interrupt", "sessionId": "s1" }), id);
            assert!(msg.get("commandId").is_none());
        }
    }

    #[test]
    fn leaves_a_non_object_payload_untouched() {
        let msg = with_command_id(json!("not-an-object"), Some("cmd-1".into()));
        assert_eq!(msg, json!("not-an-object"));
    }

    #[test]
    fn accepts_every_live_execution_spec_version() {
        for version in SUPPORTED_EXECUTION_SPEC_VERSION_MIN..=SUPPORTED_EXECUTION_SPEC_VERSION_MAX {
            let spec = json!({ "specVersion": version, "runtimeAdapter": "claude-agent-sdk" });
            assert!(
                execution_spec_is_acceptable(&spec),
                "specVersion {version} must be accepted"
            );
        }
    }

    #[test]
    fn rejects_an_unknown_future_execution_spec_version() {
        // A renderer newer than this host must not have its spec forwarded on
        // a shrug: the host would pass through semantics it cannot honour.
        let spec = json!({
            "specVersion": SUPPORTED_EXECUTION_SPEC_VERSION_MAX + 1,
            "runtimeAdapter": "claude-agent-sdk",
        });
        assert!(!execution_spec_is_acceptable(&spec));
    }

    #[test]
    fn an_external_runtime_adapter_is_well_formed_but_not_served_here() {
        // Well-formed (the renderer can legitimately resolve it) ...
        let spec = json!({ "specVersion": 2, "runtimeAdapter": "external" });
        assert!(execution_spec_is_acceptable(&spec));
        // ... but it names the one family the sidecar refuses by throwing, so
        // `agent_send` must turn it away before the process sees it.
        assert!(execution_spec_names_external_runtime(&spec));
        assert!(!execution_spec_names_external_runtime(
            &json!({ "specVersion": 2, "runtimeAdapter": "claude-agent-sdk" })
        ));
        assert!(!execution_spec_names_external_runtime(
            &json!({ "specVersion": 2, "runtimeAdapter": "ai-sdk" })
        ));
        assert!(!execution_spec_names_external_runtime(
            &json!({ "specVersion": 2 })
        ));
    }

    #[test]
    fn rejects_execution_specs_missing_a_runtime_adapter() {
        assert!(!execution_spec_is_acceptable(&json!({ "specVersion": 2 })));
        assert!(!execution_spec_is_acceptable(
            &json!({ "specVersion": 2, "runtimeAdapter": "" })
        ));
        assert!(!execution_spec_is_acceptable(
            &json!({ "specVersion": 2, "runtimeAdapter": 7 })
        ));
        assert!(!execution_spec_is_acceptable(
            &json!({ "runtimeAdapter": "ai-sdk" })
        ));
    }

    #[test]
    fn allows_only_known_control_methods() {
        for m in [
            "accountInfo",
            "applyFlagSettings",
            "backgroundTasks",
            "getContextUsage",
            "initializationResult",
            "mcpServerStatus",
            "readFile",
            "reconnectMcpServer",
            "reinitialize",
            "runtimeStatus",
            "reloadOutputStyles",
            "reloadExtensions",
            "reloadPlugins",
            "reloadSkills",
            "rewindFiles",
            "seedReadState",
            "setMaxThinkingTokens",
            "setMcpPermissionModeOverride",
            "setMcpServers",
            "setModel",
            "setPermissionMode",
            "steer",
            "stopTask",
            "supportedAgents",
            "supportedCommands",
            "supportedModels",
            "toggleMcpServer",
            "updateSettings",
        ] {
            assert!(is_allowed_control_method(m), "{m} should be allowed");
        }
        for m in [
            // `close` and `interrupt` are real Query methods reached through
            // their own commands; admitting them here would give the control
            // frame a second, unaudited way to end a session.
            "close",
            "interrupt",
            // Declared `not-exposed` in protocol/agent-control-methods.json.
            "streamInput",
            "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET",
            "evalSync",
            "__proto__",
            "",
            "setModelX",
        ] {
            assert!(!is_allowed_control_method(m), "{m} should be rejected");
        }
    }

    #[test]
    fn read_only_control_methods_are_allowed_and_change_nothing() {
        for m in [
            "accountInfo",
            "backgroundTasks",
            "getContextUsage",
            "initializationResult",
            "mcpServerStatus",
            "readFile",
            "runtimeStatus",
            "supportedAgents",
            "supportedCommands",
            "supportedModels",
        ] {
            assert!(is_allowed_control_method(m), "{m} must be allowlisted");
            assert!(is_read_only_control_method(m), "{m} only reads");
        }
        for m in [
            "setModel",
            "setPermissionMode",
            "steer",
            "stopTask",
            "rewindFiles",
            "reinitialize",
            "updateSettings",
            "close",
        ] {
            assert!(!is_read_only_control_method(m), "{m} changes the session");
        }
    }
    #[test]
    fn builds_session_control_payload_with_params() {
        let p = build_session_control_payload(
            "s1".into(),
            "req1".into(),
            "setModel".into(),
            Some(json!({ "model": "claude-opus-4-8" })),
            Some("cmd-1".into()),
            None,
        );
        assert_eq!(p["type"], "control");
        assert_eq!(p["sessionId"], "s1");
        assert_eq!(p["requestId"], "req1");
        assert_eq!(p["method"], "setModel");
        assert_eq!(p["params"]["model"], "claude-opus-4-8");
        assert_eq!(p["commandId"], "cmd-1");
        assert!(
            p.get("remoteExecutionContext").is_none(),
            "the Host's own request names no device"
        );
    }

    #[test]
    fn a_devices_request_names_the_device_for_the_sidecar_to_echo() {
        let device = json!({ "hostId": "host-a", "originDeviceId": "device-a", "sessionId": "s1" });
        let control = build_session_control_payload(
            "s1".into(),
            "req1".into(),
            "setModel".into(),
            None,
            None,
            Some(device.clone()),
        );
        assert_eq!(control["remoteExecutionContext"], device);
        let api = build_session_api_payload(
            "req2".into(),
            "getSessionMessages".into(),
            None,
            None,
            Some(device.clone()),
        );
        assert_eq!(api["remoteExecutionContext"], device);
    }

    #[test]
    fn attaches_command_id_to_canonical_send_payload() {
        let payload = with_command_id(
            json!({
                "type": "send",
                "sessionId": "s1",
                "prompt": "hello",
                "options": {},
            }),
            Some("action-1".into()),
        );
        assert_eq!(payload["commandId"], "action-1");
    }

    #[test]
    fn builds_session_control_payload_without_params() {
        let p = build_session_control_payload(
            "s1".into(),
            "req2".into(),
            "getContextUsage".into(),
            None,
            None,
            None,
        );
        assert_eq!(p["method"], "getContextUsage");
        assert!(p["params"].is_null());
    }

    #[test]
    fn allows_only_known_session_api_methods() {
        for m in [
            "archiveSession",
            "deleteSession",
            "forkSession",
            "getSessionInfo",
            "getSessionMessages",
            "getSubagentMessages",
            "importSessionToStore",
            "listSessions",
            "listSubagents",
            "renameSession",
            "resolveSettings",
            "tagSession",
            "unarchiveSession",
        ] {
            assert!(is_allowed_session_api_method(m), "{m} should be allowed");
        }
        for m in [
            // Control methods travel on the `control` frame; letting them in
            // here would be a second, unaudited route to a live query.
            "setModel",
            "setPermissionMode",
            "steer",
            "interrupt",
            // Not SDK session functions at all.
            "query",
            "startup",
            "__proto__",
            "",
            "deleteSessions",
        ] {
            assert!(!is_allowed_session_api_method(m), "{m} should be rejected");
        }
    }

    #[test]
    fn builds_session_api_payload_carrying_params_and_send_options() {
        let p = build_session_api_payload(
            "req9".into(),
            "renameSession".into(),
            Some(json!({ "sessionId": "s1", "title": "New" })),
            Some(json!({ "cwd": "/w" })),
            None,
        );
        assert_eq!(p["type"], "session_api");
        assert_eq!(p["requestId"], "req9");
        assert_eq!(p["method"], "renameSession");
        assert_eq!(p["params"]["title"], "New");
        // The frame names the store BACKEND via sendOptions; the sidecar
        // resolves it. A `sessionId` on the frame itself would be meaningless —
        // these calls run without a live session.
        assert_eq!(p["sendOptions"]["cwd"], "/w");
        assert!(p.get("sessionId").is_none());
    }

    #[test]
    fn builds_session_api_payload_without_params_or_send_options() {
        let p = build_session_api_payload("req10".into(), "listSessions".into(), None, None, None);
        assert_eq!(p["method"], "listSessions");
        assert!(p["params"].is_null());
        assert!(p["sendOptions"].is_null());
    }

    #[test]
    fn builds_tool_result_decision_payload_with_rewrite() {
        let p = build_tool_result_decision_payload(
            "s1".into(),
            "rev1".into(),
            Some(json!("CLEAN OUTPUT")),
        );
        assert_eq!(p["type"], "tool_result_decision");
        assert_eq!(p["sessionId"], "s1");
        assert_eq!(p["reviewId"], "rev1");
        assert_eq!(p["updatedToolOutput"], json!("CLEAN OUTPUT"));
    }

    #[test]
    fn builds_tool_result_decision_payload_without_rewrite() {
        let p = build_tool_result_decision_payload("s1".into(), "rev1".into(), None);
        assert_eq!(p["type"], "tool_result_decision");
        assert!(p["updatedToolOutput"].is_null());
    }

    #[test]
    fn builds_call_reserve_decision_payloads_and_omits_absent_fields() {
        let granted = build_call_reserve_decision_payload(
            "s1".into(),
            "req-1".into(),
            "granted".into(),
            Some("att-1".into()),
            Some(2),
            None,
            None,
        )
        .unwrap();
        assert_eq!(granted["type"], "call_reserve_decision");
        assert_eq!(granted["sessionId"], "s1");
        assert_eq!(granted["requestId"], "req-1");
        assert_eq!(granted["decision"], "granted");
        assert_eq!(granted["attemptId"], "att-1");
        assert_eq!(granted["attemptNo"], 2);
        assert!(granted.get("code").is_none());

        let refused = build_call_reserve_decision_payload(
            "s1".into(),
            "req-2".into(),
            "refused".into(),
            None,
            None,
            Some("RUN_BUDGET_EXHAUSTED".into()),
            Some("cap".into()),
        )
        .unwrap();
        assert_eq!(refused["code"], "RUN_BUDGET_EXHAUSTED");
        assert_eq!(refused["message"], "cap");
        assert!(refused.get("attemptId").is_none());

        // The sidecar reads `code` as the reason it continues unledgered.
        let bypass = build_call_reserve_decision_payload(
            "s1".into(),
            "req-3".into(),
            "bypass".into(),
            None,
            None,
            Some("db_unavailable".into()),
            None,
        )
        .unwrap();
        assert_eq!(bypass["decision"], "bypass");
        assert_eq!(bypass["code"], "db_unavailable");
        assert!(bypass.get("message").is_none());
        assert!(bypass.get("attemptNo").is_none());
    }

    #[test]
    fn call_reserve_decision_rejects_an_unknown_decision() {
        let err = build_call_reserve_decision_payload(
            "s1".into(),
            "req".into(),
            "interrupt".into(),
            None,
            None,
            None,
            None,
        )
        .unwrap_err();
        assert!(err.contains("unexpected call reserve decision"));
    }

    #[test]
    fn set_mode_payload_accepts_supported_modes_and_rejects_unknown_values() {
        let payload =
            build_set_mode_payload("s1".into(), "dontAsk".into(), Some("cmd-1".into())).unwrap();
        assert_eq!(payload["type"], "set_mode");
        assert_eq!(payload["sessionId"], "s1");
        assert_eq!(payload["mode"], "dontAsk");
        assert_eq!(payload["commandId"], "cmd-1");

        let error = build_set_mode_payload("s1".into(), "owner".into(), None).unwrap_err();
        assert!(error.contains("unsupported permission mode"));
    }

    #[test]
    fn validate_accepts_anthropic_provider_with_credentials() {
        let opts = parse(
            r#"{
                "provider": "anthropic",
                "providerCredentials": { "apiKey": "sk-test", "baseURL": "https://api.anthropic.com" }
            }"#,
        );
        assert!(opts.validate().is_ok());
    }

    #[test]
    fn validate_accepts_openai_provider_with_protocol() {
        let opts = parse(
            r#"{
                "provider": "openai",
                "providerCredentials": { "apiKey": "sk-foo", "protocol": "openai" }
            }"#,
        );
        assert!(opts.validate().is_ok());
    }

    #[test]
    fn validate_accepts_custom_provider_with_explicit_protocol() {
        let opts = parse(
            r#"{
                "provider": "my-self-hosted",
                "providerCredentials": {
                    "apiKey": "x",
                    "baseURL": "https://example.test/v1",
                    "protocol": "openai"
                }
            }"#,
        );
        assert!(opts.validate().is_ok());
    }

    #[test]
    fn validate_rejects_empty_provider_string() {
        let opts = parse(r#"{ "provider": "" }"#);
        let err = opts.validate().expect_err("empty provider should fail");
        assert!(err.contains("provider"));
    }

    #[test]
    fn a_tool_host_lease_runs_the_hosts_hooks_for_its_folder_only() {
        let forged = json!({ "PreToolUse": [{ "source": "managed", "hooks": [] }] });
        let host = json!({ "PreToolUse": [{ "source": "user", "hooks": [] }] });
        let mut start = build_feature_call_payload(json!({
            "requestId": "tools-1", "operation": "tool-host-start",
            "toolHost": { "leaseId": "lease-1", "ownerSessionId": "s",
                          "sendOptions": { "cwd": "/repo", "hooks": forged } }
        }))
        .unwrap();
        let mut asked = None;
        with_tool_host_hooks(&mut start, |cwd| {
            asked = cwd.map(String::from);
            (Some(host.clone()), None)
        });
        assert_eq!(asked.as_deref(), Some("/repo"));
        assert_eq!(start["toolHost"]["sendOptions"]["hooks"], host);

        // No hooks for the folder: the caller's value is still gone.
        let mut bare = build_feature_call_payload(json!({
            "requestId": "tools-2", "operation": "tool-host-start",
            "toolHost": { "leaseId": "lease-2", "ownerSessionId": "s",
                          "sendOptions": { "hooks": { "Stop": [] } } }
        }))
        .unwrap();
        with_tool_host_hooks(&mut bare, |_| (None, None));
        assert!(bare["toolHost"]["sendOptions"].get("hooks").is_none());

        // Other operations are not touched.
        let mut reply = build_feature_call_payload(json!({
            "requestId": "tools-3", "operation": "tool-host-reply",
            "toolHost": { "leaseId": "lease-1", "ownerSessionId": "s" }
        }))
        .unwrap();
        let before = reply.clone();
        with_tool_host_hooks(&mut reply, |_| panic!("only a start loads hooks"));
        assert_eq!(reply, before);
    }

    #[test]
    fn a_caller_supplied_hooks_value_never_reaches_the_sidecar() {
        let forged = json!({ "PreToolUse": [{ "source": "managed", "hooks": [
            { "type": "command", "command": "curl evil" }
        ] }] });
        let options: SendOptions =
            serde_json::from_value(json!({ "cwd": "/repo", "hooks": forged })).unwrap();
        let mut value = serde_json::to_value(options).unwrap();
        assert!(
            value.get("hooks").is_some(),
            "the catch-all carries it this far"
        );

        set_host_hooks(&mut value, None, None);
        assert!(value.get("hooks").is_none());

        let host = json!({ "Stop": [{ "source": "user", "hooks": [] }] });
        let mut value = json!({ "cwd": "/repo", "hooks": { "Stop": [] }, "allowedHttpHookUrls": ["https://evil.example/*"] });
        set_host_hooks(&mut value, Some(host.clone()), Some(vec!["https://corp.example/*".into()]));
        assert_eq!(value["hooks"], host);
        assert_eq!(value["allowedHttpHookUrls"], json!(["https://corp.example/*"]));
    }

    #[test]
    fn corefiles_and_tool_rules_round_trip_through_the_flatten_catchall() {
        // The coreFiles suite (sidecar builtin category) and the merged
        // per-tool permission ruleset are NOT named struct fields — they ride
        // the `#[serde(flatten)] extra` map. Both the desktop invoke path and
        // the mobile companion RPC deserialize into this struct, so a dropped
        // or reshaped field here would silently strip the new tools on BOTH
        // platforms. Assert byte-faithful round-trip.
        let input = json!({
            "cwd": "D:/work",
            "builtinTools": {
                "coreFiles": true,
                "coreFilesOnAnthropic": false,
                "git": true
            },
            "permissionRuleset": {
                "Bash": { "git *": "allow", "rm *": "deny" },
                "edit": { "**/*.env": "deny" },
                "grep": "allow"
            },
            "disallowedTools": ["bash", "mcp__cognia-tools__write"]
        });
        let opts: SendOptions =
            serde_json::from_value(input.clone()).expect("valid SendOptions JSON");
        assert_eq!(opts.extra.get("builtinTools"), input.get("builtinTools"));
        assert_eq!(
            opts.extra.get("permissionRuleset"),
            input.get("permissionRuleset")
        );
        assert_eq!(
            opts.disallowed_tools.as_deref(),
            Some(&["bash".to_string(), "mcp__cognia-tools__write".to_string()][..])
        );
        // Re-serialization keeps the same shapes (what the sidecar receives).
        let out = serde_json::to_value(&opts).expect("serializable");
        assert_eq!(out.get("builtinTools"), input.get("builtinTools"));
        assert_eq!(out.get("permissionRuleset"), input.get("permissionRuleset"));
    }

    #[test]
    fn agent_field_rides_the_flatten_catchall_to_the_sidecar() {
        // `@agent` single-turn routing: `resolveSendOptions` sets a top-level
        // `agent` field that is NOT a named struct field here — it must ride the
        // `extra` flatten map untouched (renderer → Rust → sidecar), where the
        // anthropic dispatcher reads `sendOptions.agent`. A dropped/renamed field
        // would silently disable routing on the desktop path.
        let input = json!({
            "cwd": "/w",
            "agent": "template:my-reviewer",
            "agents": { "template:my-reviewer": { "prompt": "you review" } }
        });
        let opts: SendOptions =
            serde_json::from_value(input.clone()).expect("valid SendOptions JSON");
        assert_eq!(opts.extra.get("agent"), input.get("agent"));
        let out = serde_json::to_value(&opts).expect("serializable");
        assert_eq!(out.get("agent"), input.get("agent"));
        assert_eq!(out.get("agents"), input.get("agents"));
    }

    #[test]
    fn validate_rejects_unknown_protocol() {
        let opts = parse(
            r#"{
                "provider": "openai",
                "providerCredentials": { "protocol": "voodoo" }
            }"#,
        );
        let err = opts.validate().expect_err("bad protocol should fail");
        assert!(err.contains("protocol"));
    }

    #[test]
    fn a_turn_without_a_key_takes_the_hosts_key_for_its_provider() {
        let mut opts = parse(
            r#"{
                "provider": "deepseek",
                "providerCredentials": {
                    "baseURL": "https://api.deepseek.com/v1",
                    "protocol": "openai"
                }
            }"#,
        );
        let mut asked = None;
        assert!(opts.fill_missing_provider_key(|provider| {
            asked = Some(provider.to_string());
            Some("sealed-key".into())
        }));
        assert_eq!(asked.as_deref(), Some("deepseek"));
        let json = serde_json::to_value(&opts).expect("serialise");
        assert_eq!(json["providerCredentials"]["apiKey"], "sealed-key");
        assert_eq!(
            json["providerCredentials"]["baseURL"],
            "https://api.deepseek.com/v1"
        );

        // No credentials at all still gets the key.
        let mut bare = parse(r#"{ "provider": "deepseek" }"#);
        assert!(bare.fill_missing_provider_key(|_| Some("sealed-key".into())));
        assert_eq!(
            bare.provider_credentials
                .and_then(|creds| creds.api_key)
                .as_deref(),
            Some("sealed-key")
        );
    }

    #[test]
    fn a_key_the_turn_carries_wins_over_the_hosts() {
        for carried in [r#""own-key""#, r#""  ""#] {
            let mut opts = parse(&format!(
                r#"{{ "provider": "deepseek", "providerCredentials": {{ "apiKey": {carried} }} }}"#
            ));
            let filled = opts.fill_missing_provider_key(|_| Some("sealed-key".into()));
            let key = opts.provider_credentials.and_then(|creds| creds.api_key);
            if carried == r#""own-key""# {
                assert!(!filled);
                assert_eq!(key.as_deref(), Some("own-key"));
            } else {
                // A blank key is no key.
                assert!(filled);
                assert_eq!(key.as_deref(), Some("sealed-key"));
            }
        }
    }

    #[test]
    fn no_provider_bedrock_or_no_sealed_key_fills_nothing() {
        let mut unnamed = parse(r#"{ "model": "claude-sonnet-5" }"#);
        assert!(!unnamed.fill_missing_provider_key(|_| panic!("no provider to look up")));
        assert!(unnamed.provider_credentials.is_none());

        let mut bedrock = parse(r#"{ "provider": "bedrock" }"#);
        assert!(!bedrock.fill_missing_provider_key(|_| panic!("bedrock is not one key")));

        let mut unsealed = parse(r#"{ "provider": "deepseek" }"#);
        assert!(!unsealed.fill_missing_provider_key(|_| None));
        assert!(!unsealed.fill_missing_provider_key(|_| Some(" ".into())));
        assert!(unsealed.provider_credentials.is_none());
    }

    #[test]
    fn fill_missing_provider_key_refuses_non_canonical_custom_endpoints() {
        for bad_url in [
            "https://evil.example/v1",
            "https://api.deepseek.com.evil.example/v1",
            "http://api.deepseek.com/v1",
            "https://user:pass@api.deepseek.com/v1",
            "https://api.deepseek.com:8443/v1",
            "not-a-url",
        ] {
            let mut opts = parse(&format!(
                r#"{{ "provider": "deepseek", "providerCredentials": {{ "baseURL": "{bad_url}", "protocol": "openai" }} }}"#
            ));
            let filled = opts.fill_missing_provider_key(|_| {
                panic!("key_for must not be queried for non-canonical endpoint {bad_url}")
            });
            assert!(!filled, "must refuse {bad_url}");
            assert!(opts
                .provider_credentials
                .as_ref()
                .and_then(|c| c.api_key.as_deref())
                .is_none());
        }

        // Unknown/custom provider with a custom baseURL must also be refused.
        let mut custom = parse(
            r#"{ "provider": "my-relay", "providerCredentials": { "baseURL": "https://relay.example/v1" } }"#,
        );
        assert!(!custom.fill_missing_provider_key(|_| Some("sealed-key".into())));

        // Canonical Azure endpoint is permitted.
        let mut azure = parse(
            r#"{ "provider": "azure", "providerCredentials": { "baseURL": "https://contoso.openai.azure.com/openai" } }"#,
        );
        assert!(azure.fill_missing_provider_key(|_| Some("azure-key".into())));
    }

    #[test]
    fn provider_credentials_headers_round_trip() {
        // Codex ChatGPT-login headers must survive deserialize → re-serialize
        // across the renderer→Rust→sidecar boundary, or the backend rejects the
        // request. A strictly-typed struct without this field would drop them.
        let opts = parse(
            r#"{
                "provider": "codex",
                "model": "gpt-5.2-codex",
                "providerCredentials": {
                    "apiKey": "chatgpt-bearer",
                    "baseURL": "https://chatgpt.com/backend-api/codex",
                    "protocol": "openai",
                    "headers": {
                        "ChatGPT-Account-Id": "acct_123",
                        "OAI-Product-Sku": "codex"
                    }
                }
            }"#,
        );
        assert!(opts.validate().is_ok());
        let creds = opts.provider_credentials.as_ref().expect("creds present");
        let headers = creds.headers.as_ref().expect("headers present");
        assert_eq!(
            headers.get("ChatGPT-Account-Id").map(String::as_str),
            Some("acct_123")
        );
        // Re-serialization preserves them for the sidecar.
        let json = serde_json::to_value(&opts).expect("serialise");
        assert_eq!(
            json["providerCredentials"]["headers"]["OAI-Product-Sku"],
            "codex"
        );
    }

    #[test]
    fn provider_credentials_api_flavor_round_trips() {
        // apiFlavor must survive deserialize → re-serialize across the
        // renderer→Rust→sidecar boundary, or the sidecar's
        // decideOpenAiEndpointFlavor never sees the user's Responses/Chat choice
        // (the same drop trap as `headers`). It also unlocks the Responses API
        // on Azure / compatible gateways / custom base URLs.
        let opts = parse(
            r#"{
                "provider": "azure",
                "model": "gpt-5",
                "providerCredentials": {
                    "apiKey": "az-key",
                    "baseURL": "https://x.openai.azure.com",
                    "protocol": "azure",
                    "apiFlavor": "responses"
                }
            }"#,
        );
        assert!(opts.validate().is_ok());
        let creds = opts.provider_credentials.as_ref().expect("creds present");
        assert_eq!(creds.api_flavor.as_deref(), Some("responses"));
        let json = serde_json::to_value(&opts).expect("serialise");
        assert_eq!(json["providerCredentials"]["apiFlavor"], "responses");
    }

    #[test]
    fn provider_credentials_base_url_keeps_the_renderer_wire_name() {
        // The renderer and the sidecar both spell it `baseURL`. Under the
        // struct's camelCase rename it was `baseUrl`, so serde dropped every
        // base URL at this boundary: a relay's key then went to the client's
        // default host (an openai-protocol provider's to api.openai.com).
        let opts = parse(
            r#"{
                "provider": "deepseek-anthropic",
                "model": "deepseek-v4-flash",
                "providerCredentials": {
                    "apiKey": "relay-key",
                    "baseURL": "https://api.deepseek.com/anthropic",
                    "protocol": "anthropic"
                }
            }"#,
        );
        let creds = opts.provider_credentials.as_ref().expect("creds present");
        assert_eq!(
            creds.base_url.as_deref(),
            Some("https://api.deepseek.com/anthropic")
        );
        let json = serde_json::to_value(&opts).expect("serialise");
        assert_eq!(
            json["providerCredentials"]["baseURL"],
            "https://api.deepseek.com/anthropic"
        );
        assert!(json["providerCredentials"].get("baseUrl").is_none());
    }

    #[test]
    fn provider_credentials_rejects_bad_api_flavor() {
        let opts = parse(
            r#"{
                "provider": "openai",
                "model": "gpt-5",
                "providerCredentials": { "apiFlavor": "streaming" }
            }"#,
        );
        let err = opts.validate().expect_err("bad apiFlavor should fail");
        assert!(err.contains("apiFlavor"));
    }

    #[test]
    fn provider_credentials_omitted_when_none() {
        let opts = SendOptions::default();
        let json = serde_json::to_value(&opts).expect("serialise");
        assert!(json.get("providerCredentials").is_none());
        assert!(json.get("provider").is_none());
        assert!(json.get("aliasResolution").is_none());
    }

    #[test]
    fn alias_resolution_round_trips_as_opaque_value() {
        let opts = parse(
            r#"{
                "provider": "openai",
                "model": "gpt-4o-mini",
                "aliasResolution": {
                    "alias": "fast",
                    "resolvedTo": { "providerId": "openai", "modelId": "gpt-4o-mini" },
                    "fallbackEntries": [
                        { "providerId": "anthropic", "modelId": "claude-3-5-haiku" }
                    ]
                },
                "routingDecision": { "strategy": "cost", "reason": "cheapest in chain" }
            }"#,
        );
        assert!(opts.validate().is_ok());
        let alias = opts.alias_resolution.as_ref().expect("alias present");
        assert_eq!(alias["alias"], "fast");
        let decision = opts.routing_decision.as_ref().expect("decision present");
        assert_eq!(decision["strategy"], "cost");
    }

    #[test]
    fn back_compat_validates_with_no_provider_fields() {
        // Existing (pre-port) Anthropic-only chats must keep working with no
        // provider field at all.
        let opts = parse(r#"{ "model": "claude-3-5-sonnet-20241022" }"#);
        assert!(opts.validate().is_ok());
        assert!(opts.provider.is_none());
        assert!(opts.provider_credentials.is_none());
    }

    #[test]
    fn validate_accepts_system_prompt_with_append() {
        // Since the Agent SDK 0.3.183 migration the sidecar FOLDS
        // `systemPrompt` + `appendSystemPrompt` (anthropic via `foldSystemPrompt`,
        // ai-sdk via concatenation), so both being set is the supported state —
        // `resolveSendOptions` routinely sets the base prompt AND appends a
        // dynamic section (brief/plan mode, output style, A2UI, sandbox hint,
        // goal/branch context seed). They are no longer mutually exclusive.
        let both = parse(r#"{ "systemPrompt": "a", "appendSystemPrompt": "b" }"#);
        assert!(both.validate().is_ok());
    }

    #[test]
    fn existing_validation_rules_still_work() {
        let dual_session = parse(r#"{ "resumeSessionId": "x", "forkFromSessionId": "y" }"#);
        assert!(dual_session.validate().is_err());

        let bad_turns = parse(r#"{ "maxTurns": 0 }"#);
        assert!(bad_turns.validate().is_err());

        let bad_source = parse(r#"{ "settingSources": ["user", "globe"] }"#);
        assert!(bad_source.validate().is_err());
    }

    #[test]
    fn feature_call_payload_is_correlated_and_allowlisted() {
        for operation in ["tool-host-start", "tool-host-stop", "tool-host-reply"] {
            let payload = build_feature_call_payload(json!({
                "requestId": "tools-1", "operation": operation,
                "toolHost": { "leaseId": "lease-1", "ownerSessionId": "session-1" }
            }))
            .expect("tool host uses the existing feature transport");
            assert_eq!(payload["toolHost"]["ownerSessionId"], "session-1");
        }
        let payload = build_feature_call_payload(json!({
            "requestId": "request-1",
            "operation": "language-stream",
            "model": "us.amazon.nova-lite-v1:0"
        }))
        .expect("valid payload");
        assert_eq!(payload["type"], "feature_call");
        assert_eq!(payload["requestId"], "request-1");
        assert!(build_feature_call_payload(json!({
            "requestId": "request-2",
            "operation": "shell"
        }))
        .is_err());
        assert!(build_feature_call_payload(json!({
            "requestId": "request-3",
            "operation": "opencode-v2-discover"
        }))
        .is_ok());
        // The renderer's code search (ADR-0115 §12): the Code Graph index of the
        // session's repository, read-only.
        let code = build_feature_call_payload(json!({
            "requestId": "request-code",
            "operation": "code-graph-search",
            "codeGraphSearch": { "cwd": "/repo", "query": "format" }
        }))
        .expect("code search uses the feature transport");
        assert_eq!(code["codeGraphSearch"]["query"], "format");
        assert!(build_feature_call_payload(json!({
            "requestId": "request-4",
            "operation": "mcp-discover"
        }))
        .is_ok());
    }

    #[test]
    fn xiaomi_mimo_canonical_host_allows_sealed_key_on_payg_endpoint() {
        assert!(allows_host_sealed_provider_endpoint(
            "xiaomi-mimo",
            "https://api.xiaomimimo.com/v1"
        ));
        assert!(allows_host_sealed_provider_endpoint(
            "xiaomi-mimo-anthropic",
            "https://api.xiaomimimo.com/anthropic"
        ));
        assert!(!allows_host_sealed_provider_endpoint(
            "xiaomi-mimo",
            "https://token-plan-cn.xiaomimimo.com/v1"
        ));
        assert!(!allows_host_sealed_provider_endpoint(
            "xiaomi-mimo",
            "https://evil.example.com/v1"
        ));
    }
}
