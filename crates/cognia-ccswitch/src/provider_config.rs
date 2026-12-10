// Current CC Switch v4.0.51 provider formats across all 19 apps.

use crate::types::CcswitchProvider;

/// Read a non-empty string field off a JSON object, trying `keys` in order.
pub(crate) fn json_pick(obj: &serde_json::Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| {
        obj.get(*k)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    })
}

/// Strip a trailing `/chat/completions` suffix from endpoint URLs stored by
/// WorkBuddy and CodeBuddy so `base_url` matches the API root other apps use.
fn normalize_chat_endpoint_url(raw: Option<String>) -> Option<String> {
    raw.map(|url| {
        let trimmed = url.trim_end_matches('/');
        trimmed
            .strip_suffix("/chat/completions")
            .unwrap_or(trimmed)
            .to_string()
    })
    .filter(|url| !url.is_empty())
}

/// Detect `$ENV_VAR` or `${ENV_VAR}` placeholders so Cognia records them as
/// `credential_env` instead of pretending the placeholder is a literal secret.
fn split_env_placeholder(raw: Option<String>) -> (Option<String>, Option<String>) {
    let Some(val) = raw else {
        return (None, None);
    };
    let trimmed = val.trim();
    if let Some(inner) = trimmed
        .strip_prefix("${")
        .and_then(|s| s.strip_suffix('}'))
        .filter(|name| is_env_var_name(name))
    {
        return (None, Some(inner.to_string()));
    }
    if let Some(inner) = trimmed
        .strip_prefix('$')
        .filter(|name| is_env_var_name(name))
    {
        return (None, Some(inner.to_string()));
    }
    (Some(val), None)
}

fn is_env_var_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn assign_key_or_env(p: &mut CcswitchProvider, raw: Option<String>) {
    let (api_key, env_name) = split_env_placeholder(raw);
    if api_key.is_some() {
        p.api_key = api_key;
    }
    if p.credential_env.is_none() && env_name.is_some() {
        p.credential_env = env_name;
    }
}

/// Extract model IDs from either an array (`["m1"]` or `[{"id": "m1"}]`) or an
/// object map (`{"alias": {"modelID": "m1"}}` / `{"alias": {"model": "m1"}}`).
pub(crate) fn extract_model_ids(v: &serde_json::Value) -> Vec<String> {
    if let Some(arr) = v.get("models").and_then(serde_json::Value::as_array) {
        return arr
            .iter()
            .filter_map(|item| {
                item.as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .or_else(|| json_pick(item, &["id", "modelID", "model"]))
            })
            .collect();
    }
    if let Some(obj) = v.get("models").and_then(serde_json::Value::as_object) {
        return obj
            .iter()
            .map(|(alias, model)| {
                json_pick(model, &["modelID", "model", "id"]).unwrap_or_else(|| alias.clone())
            })
            .collect();
    }
    Vec::new()
}

/// Decode the current v4.0.51 per-app settings_config shapes across all 19
/// CC Switch apps. Shared `models` / `models[0]` fallback is applied by `db.rs`.
pub(crate) fn enrich_from_settings_config(p: &mut CcswitchProvider, v: &serde_json::Value) {
    if let Some(env) = v.get("env").filter(|e| e.is_object()) {
        if p.api_key.is_none() {
            p.api_key = json_pick(
                env,
                &[
                    "ANTHROPIC_AUTH_TOKEN",
                    "ANTHROPIC_API_KEY",
                    "GEMINI_API_KEY",
                    "GOOGLE_API_KEY",
                    "OPENROUTER_API_KEY",
                ],
            );
        }
        if p.base_url.is_none() {
            p.base_url = json_pick(env, &["ANTHROPIC_BASE_URL", "GOOGLE_GEMINI_BASE_URL"]);
        }
        if p.model.is_none() {
            p.model = json_pick(env, &["ANTHROPIC_MODEL", "GEMINI_MODEL"]);
        }
        if p.opus_model.is_none() {
            p.opus_model = json_pick(env, &["ANTHROPIC_DEFAULT_OPUS_MODEL"]);
        }
        if p.sonnet_model.is_none() {
            p.sonnet_model = json_pick(env, &["ANTHROPIC_DEFAULT_SONNET_MODEL"]);
        }
        if p.haiku_model.is_none() {
            p.haiku_model = json_pick(env, &["ANTHROPIC_DEFAULT_HAIKU_MODEL"]);
        }
        if p.small_fast_model.is_none() {
            p.small_fast_model = json_pick(env, &["ANTHROPIC_SMALL_FAST_MODEL"]);
        }
        merge_custom_headers(p, env);
    }

    if let Some(auth) = v.get("auth").filter(|a| a.is_object()) {
        if p.api_key.is_none() {
            p.api_key = json_pick(auth, &["OPENAI_API_KEY"]);
        }
    }

    if let Some(options) = v.get("options").filter(|o| o.is_object()) {
        if p.api_key.is_none() {
            p.api_key = json_pick(options, &["apiKey"]);
        }
        if p.base_url.is_none() {
            p.base_url = json_pick(options, &["baseURL", "baseUrl"]);
        }
    }

    match p.kind.as_deref() {
        Some("codex") => {
            if let Some(config) = v.get("config").and_then(serde_json::Value::as_str) {
                enrich_from_codex_toml(p, config);
            }
        }
        Some("agy") => {
            // Antigravity v4.0.45+ (v4.0.51 live/project/agy.rs) stores Enterprise Gateway
            // models and defaultModel inside `gateway`, alongside `env` credentials.
            if let Some(gateway) = v.get("gateway").filter(|g| g.is_object()) {
                if p.api_key.is_none() {
                    p.api_key = json_pick(gateway, &["apiKey", "api_key"]);
                }
                if p.base_url.is_none() {
                    p.base_url = json_pick(gateway, &["baseUrl", "baseURL", "url"]);
                }
                p.models = extract_model_ids(gateway);
                if p.model.is_none() {
                    p.model = json_pick(gateway, &["defaultModel", "model"]);
                }
            }
            if p.models.is_empty() {
                p.models = extract_model_ids(v);
            }
        }
        Some("hermes") => {
            p.api_key = json_pick(v, &["api_key"]);
            p.base_url = json_pick(v, &["base_url"]);
            p.model = json_pick(v, &["model"]);
        }
        Some("openclaw" | "pi" | "omp") => {
            assign_key_or_env(p, json_pick(v, &["apiKey"]));
            p.base_url = json_pick(v, &["baseUrl", "baseURL"]).or_else(|| {
                v.get("models")
                    .and_then(|x| x.as_array())
                    .and_then(|models| {
                        models
                            .iter()
                            .find_map(|model| json_pick(model, &["baseUrl", "baseURL"]))
                    })
            });
        }
        Some("opencode" | "mcode" | "dsh" | "zcode") => {
            if let Some(settings) = v.get("settings").filter(|s| s.is_object()) {
                if let Some(k) = json_pick(settings, &["apiKey"]) {
                    p.api_key = Some(k);
                }
                if let Some(u) = json_pick(settings, &["baseURL", "baseUrl"]) {
                    p.base_url = Some(u);
                }
            }
        }
        Some("kimi") => {
            if let Some(provider) = v.get("provider").filter(|x| x.is_object()) {
                assign_key_or_env(p, json_pick(provider, &["api_key", "apiKey"]));
                if p.credential_env.is_none() {
                    p.credential_env = json_pick(provider, &["api_key_env"]);
                }
                if p.api_key.is_none() {
                    if let Some(env) = provider.get("env").filter(|e| e.is_object()) {
                        p.api_key = json_pick(
                            env,
                            &[
                                "KIMI_API_KEY",
                                "ANTHROPIC_API_KEY",
                                "OPENAI_API_KEY",
                                "GOOGLE_API_KEY",
                                "VERTEXAI_API_KEY",
                            ],
                        );
                    }
                }
                p.base_url = json_pick(provider, &["base_url", "baseUrl", "baseURL"]);
            }
        }
        Some("copilot") => {
            if let Some(provider) = v.get("provider").filter(|x| x.is_object()) {
                p.api_key = json_pick(provider, &["apiKey", "bearerToken"]);
                p.base_url = json_pick(provider, &["baseUrl", "baseURL"]);
            }
            if let Some(env) = v.get("env").filter(|e| e.is_object()) {
                if p.api_key.is_none() {
                    p.api_key = json_pick(
                        env,
                        &["COPILOT_PROVIDER_API_KEY", "COPILOT_PROVIDER_BEARER_TOKEN"],
                    );
                }
                if p.base_url.is_none() {
                    p.base_url = json_pick(env, &["COPILOT_PROVIDER_BASE_URL"]);
                }
                if p.model.is_none() {
                    p.model = json_pick(env, &["COPILOT_MODEL"]);
                }
            }
        }
        Some("workbuddy") => {
            let first_model = v
                .get("models")
                .and_then(serde_json::Value::as_array)
                .and_then(|models| models.first());
            p.api_key = json_pick(v, &["apiKey"])
                .or_else(|| first_model.and_then(|m| json_pick(m, &["apiKey"])));
            let raw_url = json_pick(v, &["url", "baseUrl", "baseURL"])
                .or_else(|| first_model.and_then(|m| json_pick(m, &["url", "baseUrl", "baseURL"])));
            p.base_url = normalize_chat_endpoint_url(raw_url);
        }
        Some("codebuddy") => {
            assign_key_or_env(p, json_pick(v, &["apiKey"]));
            p.base_url = normalize_chat_endpoint_url(json_pick(v, &["url", "baseUrl", "baseURL"]));
            p.model = json_pick(v, &["id", "model"]);
        }
        Some("qoder") => {
            assign_key_or_env(p, json_pick(v, &["apiKey"]));
            p.base_url = json_pick(v, &["baseUrl", "baseURL"]);
        }
        Some("grokbuild") => {
            if let Some(doc) = v
                .get("config")
                .and_then(|x| x.as_str())
                .and_then(|s| s.parse::<toml_edit::DocumentMut>().ok())
            {
                let selected = doc
                    .get("models")
                    .and_then(|x| x.get("default"))
                    .and_then(|x| x.as_str());
                if let Some(entry) =
                    selected.and_then(|name| doc.get("model").and_then(|x| x.get(name)))
                {
                    let field = |name: &str| {
                        entry
                            .get(name)
                            .and_then(|x| x.as_str())
                            .map(str::trim)
                            .filter(|x| !x.is_empty())
                            .map(String::from)
                    };
                    p.api_key = field("api_key");
                    p.credential_env = field("env_key");
                    p.base_url = field("base_url");
                    p.model = field("model");
                }
            }
        }
        _ => {}
    }
}

/// Parse forwardable custom headers out of a claude `env` block. Two sources,
/// merged (existing entries win, names de-duplicated verbatim):
///   - `ANTHROPIC_CUSTOM_HEADERS`: newline-separated `Name: Value` pairs.
///   - `ANTHROPIC_BETA`: comma-separated beta flags, folded into one `anthropic-beta` header.
fn merge_custom_headers(p: &mut CcswitchProvider, env: &serde_json::Value) {
    let mut headers = p.custom_headers.take().unwrap_or_default();

    if let Some(raw) = json_pick(env, &["ANTHROPIC_CUSTOM_HEADERS"]) {
        for line in raw.split('\n') {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if let Some((name, value)) = line.split_once(':') {
                let name = name.trim();
                let value = value.trim();
                if !name.is_empty() && !value.is_empty() {
                    headers
                        .entry(name.to_string())
                        .or_insert_with(|| value.to_string());
                }
            }
        }
    }

    if let Some(beta) = json_pick(env, &["ANTHROPIC_BETA"]) {
        headers
            .entry("anthropic-beta".to_string())
            .or_insert_with(|| beta);
    }

    if !headers.is_empty() {
        p.custom_headers = Some(headers);
    }
}

/// Pull `model` (top-level) and `base_url` (from the `[model_providers.<id>]`
/// table named by `model_provider`) out of a codex config.toml string.
fn enrich_from_codex_toml(p: &mut CcswitchProvider, raw: &str) {
    let Ok(doc) = raw.parse::<toml_edit::DocumentMut>() else {
        return;
    };
    let non_empty = |s: &str| {
        let s = s.trim();
        (!s.is_empty()).then(|| s.to_string())
    };
    let active = doc.get("model_provider").and_then(|i| i.as_str());
    let selected = active.and_then(|id| {
        doc.get("model_providers")
            .and_then(|providers| providers.get(id))
    });
    let selected_str = |name: &str| {
        selected
            .and_then(|provider| provider.get(name))
            .and_then(|i| i.as_str())
            .and_then(non_empty)
    };
    let root_str = |name: &str| doc.get(name).and_then(|i| i.as_str()).and_then(non_empty);
    if p.model.is_none() {
        p.model = root_str("model");
    }
    if p.base_url.is_none() {
        p.base_url = selected_str("base_url").or_else(|| root_str("base_url"));
    }
    if p.api_key.is_none() {
        // Reserved official providers never source a token from a custom table.
        p.api_key = if active.is_some_and(|id| {
            !matches!(
                id,
                "amazon-bedrock" | "amazon-bedrock-runtime" | "openai" | "ollama" | "lmstudio"
            )
        }) {
            selected_str("experimental_bearer_token")
        } else {
            None
        }
        .or_else(|| root_str("experimental_bearer_token"));
    }
}

#[cfg(test)]
mod tests {

    use crate::db::list_providers;
    use rusqlite::Connection;

    fn current_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!("schema-v31.sql")).unwrap();
        conn
    }

    fn provider(conn: &Connection, kind: &str, config: serde_json::Value) {
        conn.execute(
            "INSERT INTO providers (id, app_type, name, settings_config) VALUES ('same', ?1, ?1, ?2)",
            rusqlite::params![kind, config.to_string()],
        )
        .unwrap();
    }

    #[test]
    fn all_19_v4_0_51_provider_formats_extract_credentials() {
        let conn = current_db();
        let cases = [
            (
                "claude",
                serde_json::json!({"env":{"ANTHROPIC_AUTH_TOKEN":"key","ANTHROPIC_BASE_URL":"https://api.test","ANTHROPIC_MODEL":"model"}}),
            ),
            (
                "claude-desktop",
                serde_json::json!({"env":{"ANTHROPIC_API_KEY":"key","ANTHROPIC_BASE_URL":"https://api.test","ANTHROPIC_MODEL":"model"}}),
            ),
            (
                "codex",
                serde_json::json!({"auth":{"OPENAI_API_KEY":"key"},"config":"model_provider = \"selected\"\nmodel = \"model\"\n[model_providers.selected]\nbase_url = \"https://api.test\""}),
            ),
            (
                "gemini",
                serde_json::json!({"env":{"GEMINI_API_KEY":"key","GOOGLE_GEMINI_BASE_URL":"https://api.test","GEMINI_MODEL":"model"}}),
            ),
            (
                "grokbuild",
                serde_json::json!({"config":"[models]\ndefault = \"custom\"\n[model.custom]\napi_key = \"key\"\nbase_url = \"https://api.test\"\nmodel = \"model\""}),
            ),
            (
                "opencode",
                serde_json::json!({"options":{"apiKey":"key","baseURL":"https://api.test"},"models":{"model":{}}}),
            ),
            (
                "openclaw",
                serde_json::json!({"apiKey":"key","baseUrl":"https://api.test","models":[{"id":"model"}]}),
            ),
            (
                "hermes",
                serde_json::json!({"api_key":"key","base_url":"https://api.test","model":"model","models":[{"id":"other"}]}),
            ),
            (
                "pi",
                serde_json::json!({"apiKey":"key","baseUrl":"https://api.test","models":[{"id":"model"}]}),
            ),
            (
                "mcode",
                serde_json::json!({"options":{"apiKey":"key","baseURL":"https://api.test"},"models":{"model":{}}}),
            ),
            (
                "kimi",
                serde_json::json!({"provider":{"api_key":"key","base_url":"https://api.test"},"models":{"alias":{"model":"model"}}}),
            ),
            (
                "dsh",
                serde_json::json!({"options":{"apiKey":"key","baseURL":"https://api.test"},"models":{"model":{}}}),
            ),
            (
                "agy",
                serde_json::json!({"env":{"GEMINI_API_KEY":"key","GOOGLE_GEMINI_BASE_URL":"https://api.test"},"gateway":{"wireProtocol":"genai","defaultModel":"model","models":["other","model"]}}),
            ),
            (
                "omp",
                serde_json::json!({"apiKey":"key","baseUrl":"https://api.test","models":[{"id":"model"}]}),
            ),
            (
                "copilot",
                serde_json::json!({"provider":{"bearerToken":"key","baseUrl":"https://api.test"},"models":[{"id":"model"}]}),
            ),
            (
                "workbuddy",
                serde_json::json!({"apiKey":"key","url":"https://api.test/chat/completions","models":[{"id":"model"}]}),
            ),
            (
                "codebuddy",
                serde_json::json!({"id":"model","apiKey":"key","url":"https://api.test/chat/completions"}),
            ),
            (
                "zcode",
                serde_json::json!({"options":{"apiKey":"key","baseURL":"https://api.test"},"models":{"model":{}}}),
            ),
            (
                "qoder",
                serde_json::json!({"apiKey":"key","baseUrl":"https://api.test","models":[{"id":"model"}]}),
            ),
        ];
        assert_eq!(cases.len(), 19);
        for (kind, config) in cases {
            provider(&conn, kind, config);
        }
        let rows = list_providers(&conn).unwrap();
        assert_eq!(rows.len(), 19);
        for row in rows {
            assert_eq!(
                row.api_key.as_deref(),
                Some("key"),
                "{} key",
                row.kind.as_deref().unwrap()
            );
            assert_eq!(
                row.base_url.as_deref(),
                Some("https://api.test"),
                "{} URL",
                row.kind.as_deref().unwrap()
            );
            assert_eq!(
                row.model.as_deref(),
                Some("model"),
                "{} model",
                row.kind.as_deref().unwrap()
            );
        }
    }

    #[test]
    fn codex_does_not_choose_an_unselected_endpoint() {
        let conn = current_db();
        provider(
            &conn,
            "codex",
            serde_json::json!({"config":"model_provider = \"missing\"\n[model_providers.other]\nbase_url = \"https://wrong.test\""}),
        );
        assert!(list_providers(&conn).unwrap()[0].base_url.is_none());
    }

    #[test]
    fn codex_current_top_level_and_bearer_formats_match_selected_provider() {
        let conn = current_db();
        conn.execute(
            "INSERT INTO providers (id, app_type, name, settings_config) VALUES ('custom-bearer', 'codex', 'Custom', ?1)",
            [serde_json::json!({"config":"model_provider = \"relay\"\nmodel = \"gpt-6.2\"\n[model_providers.relay]\nbase_url = \"https://relay.test/v1\"\nexperimental_bearer_token = \"tok-relay\""}).to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO providers (id, app_type, name, settings_config) VALUES ('official-top', 'codex', 'Official', ?1)",
            [serde_json::json!({"config":"model_provider = \"openai\"\nbase_url = \"https://top.test/v1\"\n[model_providers.openai]\nexperimental_bearer_token = \"ignored\""}).to_string()],
        )
        .unwrap();
        let rows = list_providers(&conn).unwrap();
        let relay = rows.iter().find(|r| r.id == "custom-bearer").unwrap();
        assert_eq!(relay.api_key.as_deref(), Some("tok-relay"));
        assert_eq!(relay.base_url.as_deref(), Some("https://relay.test/v1"));
        assert_eq!(relay.model.as_deref(), Some("gpt-6.2"));

        let official = rows.iter().find(|r| r.id == "official-top").unwrap();
        assert!(official.api_key.is_none());
        assert_eq!(official.base_url.as_deref(), Some("https://top.test/v1"));
    }

    #[test]
    fn app_specific_edge_cases_and_env_placeholders_are_handled_cleanly() {
        let conn = current_db();
        // Partial `settings` must not wipe `options` credentials.
        provider(
            &conn,
            "opencode",
            serde_json::json!({"settings":{"timeout":30000},"options":{"apiKey":"opt-key","baseURL":"https://opt.test"},"models":{"alias":{"modelID":"actual"}}}),
        );
        // Official CodeBuddy card `{}` must not fabricate `p.model` from row id.
        provider(&conn, "codebuddy", serde_json::json!({}));
        // Qoder `${ENV}` placeholder maps to `credential_env`, not literal `api_key`.
        provider(
            &conn,
            "qoder",
            serde_json::json!({"apiKey":"${QODER_KEY}","baseUrl":"https://qoder.test","models":[{"id":"q1"}]}),
        );
        // Kimi `api_key_env` + `provider.env.KIMI_API_KEY`.
        provider(
            &conn,
            "kimi",
            serde_json::json!({"provider":{"api_key_env":"KIMI_ENV","env":{"KIMI_API_KEY":"k-secret"},"base_url":"https://kimi.test"}}),
        );
        // Copilot env-based config.
        provider(
            &conn,
            "copilot",
            serde_json::json!({"env":{"COPILOT_MODEL":"claude-sonnet-5","COPILOT_PROVIDER_API_KEY":"cp-key","COPILOT_PROVIDER_BASE_URL":"https://cp.test"}}),
        );
        // WorkBuddy per-model url/key fallback.
        provider(
            &conn,
            "workbuddy",
            serde_json::json!({"models":[{"id":"m1","apiKey":"per-model-key","url":"https://relay.test/v1/chat/completions"}]}),
        );

        let rows = list_providers(&conn).unwrap();
        let oc = rows.iter().find(|p| p.kind.as_deref() == Some("opencode")).unwrap();
        assert_eq!(oc.api_key.as_deref(), Some("opt-key"));
        assert_eq!(oc.base_url.as_deref(), Some("https://opt.test"));
        assert_eq!(oc.model.as_deref(), Some("actual"));

        let cb = rows.iter().find(|p| p.kind.as_deref() == Some("codebuddy")).unwrap();
        assert!(cb.model.is_none());

        let qd = rows.iter().find(|p| p.kind.as_deref() == Some("qoder")).unwrap();
        assert!(qd.api_key.is_none());
        assert_eq!(qd.credential_env.as_deref(), Some("QODER_KEY"));

        let km = rows.iter().find(|p| p.kind.as_deref() == Some("kimi")).unwrap();
        assert_eq!(km.credential_env.as_deref(), Some("KIMI_ENV"));
        assert_eq!(km.api_key.as_deref(), Some("k-secret"));

        let cp = rows.iter().find(|p| p.kind.as_deref() == Some("copilot")).unwrap();
        assert_eq!(cp.api_key.as_deref(), Some("cp-key"));
        assert_eq!(cp.base_url.as_deref(), Some("https://cp.test"));
        assert_eq!(cp.model.as_deref(), Some("claude-sonnet-5"));

        let wb = rows.iter().find(|p| p.kind.as_deref() == Some("workbuddy")).unwrap();
        assert_eq!(wb.api_key.as_deref(), Some("per-model-key"));
        assert_eq!(wb.base_url.as_deref(), Some("https://relay.test/v1"));
    }

    #[test]
    fn current_metadata_and_tiers_are_preserved() {
        let conn = current_db();
        conn.execute(
            "INSERT INTO providers (id, app_type, name, settings_config, meta) VALUES ('c1', 'claude', 'Claude', ?1, ?2)",
            rusqlite::params![
                serde_json::json!({
                    "env": {
                        "ANTHROPIC_DEFAULT_OPUS_MODEL": "opus-custom",
                        "ANTHROPIC_DEFAULT_SONNET_MODEL": "sonnet-custom",
                        "ANTHROPIC_DEFAULT_HAIKU_MODEL": "haiku-custom",
                        "ANTHROPIC_SMALL_FAST_MODEL": "fast-custom",
                        "ANTHROPIC_CUSTOM_HEADERS": "X-Custom: val:1\nX-Second: two",
                        "ANTHROPIC_BETA": "context-1m-2025-08-07"
                    }
                })
                .to_string(),
                serde_json::json!({
                    "providerType": "github_copilot",
                    "usage_script": { "enabled": true, "templateType": "github_copilot" }
                })
                .to_string(),
            ],
        )
        .unwrap();
        provider(
            &conn,
            "pi",
            serde_json::json!({"apiKey":"$PI_TOKEN", "models":[{"id":"first","baseUrl":" "},{"id":"second","baseUrl":"https://pi.test"}]}),
        );
        provider(
            &conn,
            "grokbuild",
            serde_json::json!({"config":"[models]\ndefault = \"custom\"\n[model.custom]\nmodel = \"grok\"\nbase_url = \"https://grok.test\"\nenv_key = \"PRIVATE_TEST_KEY\""}),
        );
        let rows = list_providers(&conn).unwrap();
        let claude = rows.iter().find(|p| p.id == "c1").unwrap();
        assert_eq!(claude.opus_model.as_deref(), Some("opus-custom"));
        assert_eq!(claude.sonnet_model.as_deref(), Some("sonnet-custom"));
        assert_eq!(claude.haiku_model.as_deref(), Some("haiku-custom"));
        assert_eq!(claude.small_fast_model.as_deref(), Some("fast-custom"));
        assert_eq!(claude.provider_type.as_deref(), Some("github_copilot"));
        assert_eq!(
            claude.usage_script.as_ref().unwrap()["templateType"],
            "github_copilot"
        );
        let headers = claude.custom_headers.as_ref().unwrap();
        assert_eq!(headers.get("X-Custom").map(String::as_str), Some("val:1"));
        assert_eq!(headers.get("X-Second").map(String::as_str), Some("two"));
        assert_eq!(
            headers.get("anthropic-beta").map(String::as_str),
            Some("context-1m-2025-08-07")
        );

        let pi = rows.iter().find(|p| p.kind.as_deref() == Some("pi")).unwrap();
        assert!(pi.api_key.is_none());
        assert_eq!(pi.credential_env.as_deref(), Some("PI_TOKEN"));
        assert_eq!(pi.base_url.as_deref(), Some("https://pi.test"));
        assert_eq!(pi.models, ["first", "second"]);

        let grok = rows
            .iter()
            .find(|p| p.kind.as_deref() == Some("grokbuild"))
            .unwrap();
        assert!(grok.api_key.is_none());
        assert_eq!(grok.credential_env.as_deref(), Some("PRIVATE_TEST_KEY"));
    }
}
