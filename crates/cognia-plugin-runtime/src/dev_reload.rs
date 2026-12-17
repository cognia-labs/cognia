//! Plugin development reload transaction. The desktop owns the HTTP response
//! and supplies renderer dispatch. Package promotion, proof validation and
//! recovery remain testable without a Tauri runtime.

pub mod protocol;

use serde_json::json;

use crate::local_package::{register_installed_plugin, LocalPackage};
use crate::marketplace::{
    commit_staged_update_for_state, discard_staged_update_for_state,
    finalize_staged_update_for_state, StagedDownloadPayload,
};
use crate::{PluginRecord, PluginRuntimeState};

#[allow(clippy::too_many_arguments)]
pub fn plugin_dev_failure(
    session_id: &str,
    attempt: u64,
    plugin_id: &str,
    stage: &str,
    code: &str,
    message: String,
    action: &str,
    retriable: bool,
) -> serde_json::Value {
    json!({
        "schemaVersion": 1,
        "ok": false,
        "outcome": "failed",
        "stage": stage,
        "sessionId": session_id,
        "attempt": attempt,
        "pluginId": plugin_id,
        "warnings": [],
        "error": {
            "code": code,
            "message": message,
            "action": action,
            "retriable": retriable,
        }
    })
}

/// A development request bound to the package and revision read from disk.
pub struct ReloadTarget {
    pub session_id: String,
    pub attempt: u64,
    pub package: LocalPackage,
    pub plugin_type: String,
    pub package_version: String,
    pub artifact_revision: String,
    pub activate: bool,
}

impl ReloadTarget {
    /// Dispatch a single activation for an installed package or a transactional
    /// reload for a staged package. Both paths return the same CLI schema.
    pub async fn dispatch<F, Fut>(
        self,
        state: &PluginRuntimeState,
        mut dispatch: F,
    ) -> serde_json::Value
    where
        F: FnMut(serde_json::Value) -> Fut,
        Fut: std::future::Future<Output = Result<serde_json::Value, String>>,
    {
        let Self {
            session_id,
            attempt,
            package,
            plugin_type,
            package_version,
            artifact_revision,
            activate,
        } = self;
        let LocalPackage {
            plugin_id,
            warnings,
            staged,
        } = package;
        let payload = json!({
            "schemaVersion": 1,
            "sessionId": session_id,
            "attempt": attempt,
            "pluginId": plugin_id,
            "pluginType": plugin_type,
            "packageVersion": package_version,
            "artifactRevision": artifact_revision,
            "activate": activate,
        });

        if let Some(staged) = &staged {
            let mut result = reload_staged_package(state, staged, payload, dispatch).await;
            // Quiescence acknowledgements are private to the host/renderer
            // transaction; retain the external CLI result envelope.
            if let Some(object) = result.as_object_mut() {
                object.remove("runtimeQuiesced");
                object.remove("quiescenceProof");
            }
            result["warnings"] = json!(warnings);
            return result;
        }

        match dispatch(payload).await {
            Ok(mut result) => {
                if let Err(error) = validate_renderer_activation_proof(
                    &result,
                    &session_id,
                    attempt,
                    &plugin_id,
                    &plugin_type,
                    &package_version,
                    &artifact_revision,
                ) {
                    return plugin_dev_failure(
                        &session_id,
                        attempt,
                        &plugin_id,
                        "verify",
                        "activation_proof_mismatch",
                        error.to_string(),
                        "Retry the reload and inspect renderer diagnostics",
                        true,
                    );
                }
                if let Some(object) = result.as_object_mut() {
                    let mut merged_warnings = object
                        .get("warnings")
                        .and_then(serde_json::Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(serde_json::Value::as_str)
                        .map(str::to_string)
                        .collect::<Vec<_>>();
                    for warning in warnings {
                        if !merged_warnings.contains(&warning) {
                            merged_warnings.push(warning);
                        }
                    }
                    object.insert("warnings".to_string(), json!(merged_warnings));
                }
                result
            }
            Err(error) => {
                let timed_out = error.contains("timed out");
                json!({
                    "schemaVersion": 1,
                    "ok": false,
                    "outcome": "failed",
                    "stage": if timed_out { "verify" } else { "activate" },
                    "sessionId": session_id,
                    "attempt": attempt,
                    "pluginId": plugin_id,
                    "warnings": warnings,
                    "error": {
                        "code": if timed_out { "activation_timeout" } else { "renderer_unavailable" },
                        "message": error,
                        "action": "Keep Cognia open and retry the development reload",
                        "retriable": true,
                    }
                })
            }
        }
    }
}

fn renderer_matches_reload(result: &serde_json::Value, payload: &serde_json::Value) -> bool {
    ["schemaVersion", "sessionId", "attempt", "pluginId"]
        .iter()
        .all(|key| result.get(key) == payload.get(key))
}

fn renderer_quiescence_proof(
    result: &serde_json::Value,
    payload: &serde_json::Value,
) -> Option<(u64, u64)> {
    if !renderer_matches_reload(result, payload) || result["runtimeQuiesced"] != true {
        return None;
    }
    let proof = &result["quiescenceProof"];
    let previous = proof["previousGeneration"].as_u64()?;
    let generation = proof["generation"].as_u64()?;
    (generation >= previous).then_some((previous, generation))
}

fn renderer_reload_failed(result: &serde_json::Value, payload: &serde_json::Value) -> bool {
    renderer_matches_reload(result, payload)
        && result["ok"] == false
        && matches!(
            result["outcome"].as_str(),
            Some("failed" | "restart_required")
        )
        && matches!(
            result["stage"].as_str(),
            Some("discover" | "quiesce" | "activate" | "verify")
        )
        && ["code", "message", "action"]
            .iter()
            .all(|field| result["error"][field].is_string())
        && result["error"]["retriable"].is_boolean()
}

fn reload_restart_required(mut result: serde_json::Value) -> serde_json::Value {
    result["ok"] = json!(false);
    result["outcome"] = json!("restart_required");
    result["error"]["action"] = json!("Restart Cognia before retrying the development session; inspect startup recovery diagnostics if rollback cannot complete");
    result["error"]["retriable"] = json!(false);
    result
}

/// Only orchestrates the crate's durable transaction and the existing renderer
/// port. Injecting dispatch lets tests observe the live package at each phase.
async fn reload_staged_package<F, Fut>(
    state: &PluginRuntimeState,
    staged: &StagedDownloadPayload,
    mut payload: serde_json::Value,
    mut dispatch: F,
) -> serde_json::Value
where
    F: FnMut(serde_json::Value) -> Fut,
    Fut: std::future::Future<Output = Result<serde_json::Value, String>>,
{
    // Bind renderer reservations to this exact transaction, including when a
    // client retries the same session/attempt while the first request runs.
    payload["transactionId"] = json!(staged.transaction_id);
    let failure = |stage: &str, code: &str, message: String| {
        plugin_dev_failure(
            payload["sessionId"].as_str().unwrap(),
            payload["attempt"].as_u64().unwrap(),
            &staged.plugin_id,
            stage,
            code,
            message,
            "Inspect plugin development diagnostics and retry",
            true,
        )
    };
    let mut prepare_payload = payload.clone();
    prepare_payload["phase"] = json!("prepare");
    let prepared = dispatch(prepare_payload).await;
    let quiescence = prepared.as_ref().ok().and_then(|result| {
        (result["ok"] == true
            && result["stage"] == "quiesce"
            && result["pluginType"] == payload["pluginType"])
            .then(|| renderer_quiescence_proof(result, &payload))
            .flatten()
    });
    let Some((previous_generation, quiesced_generation)) = quiescence else {
        let result = match prepared {
            Ok(result) if renderer_reload_failed(&result, &payload) => result,
            Ok(_) => failure(
                "quiesce",
                "quiescence_proof_mismatch",
                "Renderer did not prove clean reload preparation".into(),
            ),
            Err(error) => failure(
                "quiesce",
                if error.contains("timed out") {
                    "quiesce_timeout"
                } else {
                    "renderer_unavailable"
                },
                error,
            ),
        };
        return discard_reload_and_rescan(state, staged, &payload, None, result, &mut dispatch)
            .await;
    };

    let previous_record = state.plugins.read().get(&staged.plugin_id).cloned();
    if let Err(error) =
        commit_staged_update_for_state(state, &staged.plugin_id, &staged.transaction_id)
    {
        return discard_reload_and_rescan(
            state,
            staged,
            &payload,
            Some(previous_record),
            failure("install", "install_failed", error.to_string()),
            &mut dispatch,
        )
        .await;
    }
    register_installed_plugin(
        state,
        &staged.plugin_id,
        &staged.manifest,
        &state.plugin_dir(&staged.plugin_id),
    );

    let mut activation_payload = payload.clone();
    activation_payload["phase"] = json!("activate");
    let activation = dispatch(activation_payload).await;
    let result = match activation {
        Ok(result) => result,
        // Delivery/timeout is ambiguous: even a clean prepare proof says
        // nothing about a runtime the activation dispatch may have started.
        Err(error) => {
            return reload_restart_required(failure(
                if error.contains("timed out") {
                    "verify"
                } else {
                    "activate"
                },
                if error.contains("timed out") {
                    "activation_timeout"
                } else {
                    "renderer_unavailable"
                },
                error,
            ))
        }
    };
    let validation = validate_renderer_activation_proof(
        &result,
        payload["sessionId"].as_str().unwrap(),
        payload["attempt"].as_u64().unwrap(),
        &staged.plugin_id,
        payload["pluginType"].as_str().unwrap(),
        &staged.version,
        payload["artifactRevision"].as_str().unwrap(),
    );
    let validated = result["ok"] == true
        && validation.is_ok()
        && result["activationProof"]["previousGeneration"].as_u64() == Some(previous_generation)
        && result["activationProof"]["generation"]
            .as_u64()
            .is_some_and(|generation| generation > quiesced_generation);
    if validated {
        return match finalize_staged_update_for_state(
            state,
            &staged.plugin_id,
            &staged.transaction_id,
        ) {
            Ok(()) => result,
            Err(error) => {
                reload_restart_required(failure("verify", "finalize_failed", error.to_string()))
            }
        };
    }

    let clean =
        renderer_quiescence_proof(&result, &payload).is_some_and(|(previous, generation)| {
            previous == previous_generation && generation >= quiesced_generation
        });
    let failure_result = if renderer_reload_failed(&result, &payload) {
        result
    } else {
        failure(
            "verify",
            "activation_proof_mismatch",
            validation
                .err()
                .map(|error| error.to_string())
                .unwrap_or_else(|| {
                    "Renderer activation did not match the prepared generation".into()
                }),
        )
    };
    if clean {
        discard_reload_and_rescan(
            state,
            staged,
            &payload,
            Some(previous_record),
            failure_result,
            &mut dispatch,
        )
        .await
    } else {
        reload_restart_required(failure_result)
    }
}

async fn discard_reload_and_rescan<F, Fut>(
    state: &PluginRuntimeState,
    staged: &StagedDownloadPayload,
    payload: &serde_json::Value,
    previous_record: Option<Option<PluginRecord>>,
    mut result: serde_json::Value,
    dispatch: &mut F,
) -> serde_json::Value
where
    F: FnMut(serde_json::Value) -> Fut,
    Fut: std::future::Future<Output = Result<serde_json::Value, String>>,
{
    if let Err(error) =
        discard_staged_update_for_state(state, &staged.plugin_id, &staged.transaction_id)
    {
        result["error"]["code"] = json!("rollback_failed");
        result["error"]["message"] = json!(format!(
            "{}; discard: {error}",
            result["error"]["message"].as_str().unwrap_or_default()
        ));
        return reload_restart_required(result);
    }
    if let Some(record) = previous_record {
        let mut plugins = state.plugins.write();
        if let Some(record) = record {
            plugins.insert(staged.plugin_id.clone(), record);
        } else {
            plugins.remove(&staged.plugin_id);
        }
    }
    let mut rescan = payload.clone();
    rescan["phase"] = json!("rescan");
    match dispatch(rescan).await {
        Ok(ack) if ack["ok"] == true && renderer_matches_reload(&ack, payload) => result,
        error => {
            result["error"]["message"] = json!(format!(
                "{}; package discarded but renderer rescan was not confirmed: {error:?}",
                result["error"]["message"].as_str().unwrap_or_default()
            ));
            reload_restart_required(result)
        }
    }
}

fn validate_renderer_activation_proof(
    result: &serde_json::Value,
    session_id: &str,
    attempt: u64,
    plugin_id: &str,
    plugin_type: &str,
    package_version: &str,
    artifact_revision: &str,
) -> Result<(), &'static str> {
    if result.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        return Ok(());
    }
    let proof = result
        .get("activationProof")
        .and_then(serde_json::Value::as_object)
        .ok_or("renderer returned success without activationProof")?;
    if result
        .get("schemaVersion")
        .and_then(serde_json::Value::as_u64)
        != Some(1)
    {
        return Err("renderer proof schema version mismatch");
    }
    if result.get("outcome").and_then(serde_json::Value::as_str) != Some("activated") {
        return Err("renderer proof outcome mismatch");
    }
    if result.get("stage").and_then(serde_json::Value::as_str) != Some("verify") {
        return Err("renderer proof stage mismatch");
    }
    if result.get("sessionId").and_then(serde_json::Value::as_str) != Some(session_id) {
        return Err("renderer proof session ID mismatch");
    }
    if result.get("attempt").and_then(serde_json::Value::as_u64) != Some(attempt) {
        return Err("renderer proof attempt mismatch");
    }
    if result.get("pluginType").and_then(serde_json::Value::as_str) != Some(plugin_type) {
        return Err("renderer proof plugin type mismatch");
    }
    let actual_plugin_id = result
        .get("pluginId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let actual_version = proof
        .get("packageVersion")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let actual_revision = proof
        .get("artifactRevision")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let previous_generation = proof
        .get("previousGeneration")
        .and_then(serde_json::Value::as_u64)
        .ok_or("renderer proof previous generation is missing")?;
    let generation = proof
        .get("generation")
        .and_then(serde_json::Value::as_u64)
        .ok_or("renderer proof generation is missing")?;
    if actual_plugin_id != plugin_id {
        return Err("renderer proof plugin ID mismatch");
    }
    if actual_version != package_version {
        return Err("renderer proof package version mismatch");
    }
    if actual_revision != artifact_revision {
        return Err("renderer proof artifact revision mismatch");
    }
    if proof.get("actualState").and_then(serde_json::Value::as_str) != Some("active") {
        return Err("renderer proof runtime is not active");
    }
    if generation <= previous_generation {
        return Err("renderer proof generation did not increase");
    }
    if proof.get("reloadMode").and_then(serde_json::Value::as_str) != Some("hot") {
        return Err("renderer proof reload mode is not hot");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_package::installed_tree_revision;
    use crate::marketplace::stage_local_tree_for_state;
    use std::path::Path;

    #[test]
    fn renderer_activation_proof_must_match_the_installed_artifact() {
        let result = json!({
            "schemaVersion": 1,
            "ok": true,
            "outcome": "activated",
            "stage": "verify",
            "sessionId": "550e8400-e29b-41d4-a716-446655440000",
            "attempt": 7,
            "pluginId": "demo.plugin",
            "pluginType": "frontend",
            "activationProof": {
                "previousGeneration": 3,
                "generation": 4,
                "actualState": "active",
                "packageVersion": "1.0.0",
                "artifactRevision": "sha256:actual",
                "reloadMode": "hot"
            }
        });
        assert!(validate_renderer_activation_proof(
            &result,
            "550e8400-e29b-41d4-a716-446655440000",
            7,
            "demo.plugin",
            "frontend",
            "1.0.0",
            "sha256:actual"
        )
        .is_ok());
        let error = validate_renderer_activation_proof(
            &result,
            "550e8400-e29b-41d4-a716-446655440000",
            7,
            "demo.plugin",
            "frontend",
            "1.0.0",
            "sha256:different",
        )
        .unwrap_err();
        assert!(error.contains("artifact revision mismatch"));

        let mut stale = result.clone();
        stale["activationProof"]["generation"] = json!(3);
        let error = validate_renderer_activation_proof(
            &stale,
            "550e8400-e29b-41d4-a716-446655440000",
            7,
            "demo.plugin",
            "frontend",
            "1.0.0",
            "sha256:actual",
        )
        .unwrap_err();
        assert!(error.contains("generation did not increase"));

        let mut inactive = result;
        inactive["activationProof"]["actualState"] = json!("inactive");
        assert!(validate_renderer_activation_proof(
            &inactive,
            "550e8400-e29b-41d4-a716-446655440000",
            7,
            "demo.plugin",
            "frontend",
            "1.0.0",
            "sha256:actual",
        )
        .unwrap_err()
        .contains("not active"));
    }

    fn reload_fixture() -> (
        tempfile::TempDir,
        PluginRuntimeState,
        StagedDownloadPayload,
        serde_json::Value,
    ) {
        let root = tempfile::tempdir().unwrap();
        let state = PluginRuntimeState::new(root.path().join("installed"));
        let source = root.path().join("source");
        std::fs::create_dir_all(&source).unwrap();
        let mut manifest =
            json!({"id":"demo.plugin","version":"1.0.0","type":"frontend","main":"index.js"});
        std::fs::write(source.join("plugin.json"), manifest.to_string()).unwrap();
        std::fs::write(source.join("index.js"), b"old").unwrap();
        crate::marketplace::install_local_tree_for_state(&state, &source, &manifest).unwrap();
        manifest["version"] = json!("2.0.0");
        std::fs::write(source.join("plugin.json"), manifest.to_string()).unwrap();
        std::fs::write(source.join("index.js"), b"new").unwrap();
        let staged = stage_local_tree_for_state(&state, &source, &manifest).unwrap();
        let payload = json!({"schemaVersion":1,"sessionId":"550e8400-e29b-41d4-a716-446655440000",
            "attempt":7,"pluginId":"demo.plugin","pluginType":"frontend","packageVersion":"2.0.0",
            "artifactRevision":installed_tree_revision(Path::new(&staged.staged_path)).unwrap(),"activate":true});
        (root, state, staged, payload)
    }

    fn prepared_reply(payload: &serde_json::Value) -> serde_json::Value {
        let mut result = payload.clone();
        result["ok"] = json!(true);
        result["stage"] = json!("quiesce");
        result["runtimeQuiesced"] = json!(true);
        result["quiescenceProof"] = json!({"previousGeneration":3,"generation":3});
        result
    }

    fn activated_reply(payload: &serde_json::Value) -> serde_json::Value {
        let mut result = payload.clone();
        result["ok"] = json!(true);
        result["outcome"] = json!("activated");
        result["stage"] = json!("verify");
        result["activationProof"] = json!({"previousGeneration":3,"generation":4,"actualState":"active",
            "packageVersion":"2.0.0","artifactRevision":payload["artifactRevision"],"reloadMode":"hot"});
        result
    }

    fn reload_target(staged: Option<StagedDownloadPayload>, revision: &str) -> ReloadTarget {
        ReloadTarget {
            session_id: "550e8400-e29b-41d4-a716-446655440000".into(),
            attempt: 7,
            package: LocalPackage {
                plugin_id: "demo.plugin".into(),
                warnings: vec!["package warning".into()],
                staged,
            },
            plugin_type: "frontend".into(),
            package_version: "2.0.0".into(),
            artifact_revision: revision.into(),
            activate: true,
        }
    }

    #[tokio::test]
    async fn installed_reload_validates_the_proof_and_merges_warnings_once() {
        let root = tempfile::tempdir().unwrap();
        let state = PluginRuntimeState::new(root.path().join("installed"));
        let result = reload_target(None, "sha256:actual")
            .dispatch(&state, |request| {
                assert_eq!(request["activate"], true);
                assert!(request.get("phase").is_none());
                assert!(request.get("transactionId").is_none());
                let mut result = activated_reply(&request);
                result["warnings"] = json!(["renderer warning", "package warning"]);
                std::future::ready(Ok(result))
            })
            .await;
        assert_eq!(result["ok"], true);
        assert_eq!(
            result["warnings"],
            json!(["renderer warning", "package warning"])
        );

        let mismatch = reload_target(None, "sha256:actual")
            .dispatch(&state, |request| {
                let mut result = activated_reply(&request);
                result["activationProof"]["artifactRevision"] = json!("sha256:other");
                std::future::ready(Ok(result))
            })
            .await;
        assert_eq!(mismatch["ok"], false);
        assert_eq!(mismatch["stage"], "verify");
        assert_eq!(mismatch["error"]["code"], "activation_proof_mismatch");
    }

    #[tokio::test]
    async fn installed_reload_distinguishes_renderer_timeouts_from_dispatch_failures() {
        let root = tempfile::tempdir().unwrap();
        let state = PluginRuntimeState::new(root.path().join("installed"));
        for (reason, stage, code) in [
            ("renderer timed out", "verify", "activation_timeout"),
            ("connection closed", "activate", "renderer_unavailable"),
        ] {
            let result = reload_target(None, "sha256:actual")
                .dispatch(&state, |_| std::future::ready(Err(reason.into())))
                .await;
            assert_eq!(result["stage"], stage);
            assert_eq!(result["error"]["code"], code);
            assert_eq!(result["error"]["message"], reason);
            assert_eq!(result["error"]["retriable"], true);
            assert_eq!(result["warnings"], json!(["package warning"]));
        }
    }

    #[tokio::test]
    async fn staged_reload_keeps_quiescence_fields_private_to_the_transaction() {
        let (_root, state, staged, payload) = reload_fixture();
        let target = reload_target(Some(staged), payload["artifactRevision"].as_str().unwrap());
        let result = target
            .dispatch(&state, |request| {
                let mut reply = prepared_reply(&request);
                if request["phase"] == "activate" {
                    reply = activated_reply(&reply);
                }
                std::future::ready(Ok(reply))
            })
            .await;
        assert_eq!(result["ok"], true);
        assert!(result.get("runtimeQuiesced").is_none());
        assert!(result.get("quiescenceProof").is_none());
        assert_eq!(result["warnings"], json!(["package warning"]));
    }

    #[tokio::test]
    async fn staged_reload_commits_only_after_prepare_and_finalizes_only_after_proof() {
        let (_root, state, staged, payload) = reload_fixture();
        let transaction = Path::new(&staged.staged_path)
            .parent()
            .unwrap()
            .to_path_buf();
        let mut phases = Vec::new();
        let result = reload_staged_package(&state, &staged, payload, |request| {
            let phase = request["phase"].as_str().unwrap().to_owned();
            phases.push(phase.clone());
            let disk = std::fs::read(state.plugin_dir("demo.plugin").join("index.js")).unwrap();
            let reply = match phase.as_str() {
                "prepare" => {
                    assert_eq!(disk, b"old");
                    assert!(!transaction.join("previous-package").exists());
                    prepared_reply(&request)
                }
                "activate" => {
                    assert_eq!(disk, b"new");
                    assert_eq!(
                        std::fs::read(transaction.join("previous-package/index.js")).unwrap(),
                        b"old"
                    );
                    assert!(!transaction.join("finalized").exists());
                    activated_reply(&request)
                }
                _ => panic!("unexpected phase {phase}"),
            };
            std::future::ready(Ok(reply))
        })
        .await;
        assert_eq!(phases, ["prepare", "activate"]);
        assert_eq!(result["ok"], true);
        assert!(!transaction.exists());
        assert!(!state
            .plugin_dir("demo.plugin")
            .join(".cognia-install-transaction")
            .exists());
    }

    #[tokio::test]
    async fn staged_reload_failure_matrix_preserves_or_restores_only_when_safe() {
        for case in [
            "refused",
            "prepare-timeout",
            "prepare-proof",
            "commit-failed",
            "activation-clean",
            "activation-dirty",
            "activation-timeout",
            "activation-unavailable",
            "proof-clean",
            "proof-live",
            "proof-generation",
            "finalize-failed",
        ] {
            let (_root, state, staged, payload) = reload_fixture();
            let transaction = Path::new(&staged.staged_path)
                .parent()
                .unwrap()
                .to_path_buf();
            let committed = ![
                "refused",
                "prepare-timeout",
                "prepare-proof",
                "commit-failed",
            ]
            .contains(&case);
            let deferred = [
                "activation-dirty",
                "activation-timeout",
                "activation-unavailable",
                "proof-live",
                "proof-generation",
                "finalize-failed",
            ]
            .contains(&case);
            let mut phases = Vec::new();
            let result = reload_staged_package(&state, &staged, payload, |request| {
                let phase = request["phase"].as_str().unwrap().to_owned();
                phases.push(phase.clone());
                let reply = match phase.as_str() {
                    "prepare" => {
                        assert_eq!(
                            std::fs::read(state.plugin_dir("demo.plugin").join("index.js"))
                                .unwrap(),
                            b"old"
                        );
                        match case {
                            "prepare-timeout" => Err("renderer request timed out".into()),
                            "refused" => Ok(plugin_dev_failure(
                                request["sessionId"].as_str().unwrap(),
                                7,
                                "demo.plugin",
                                "discover",
                                "developer_mode_required",
                                "Developer Mode is disabled".into(),
                                "Enable Developer Mode",
                                true,
                            )),
                            "prepare-proof" => {
                                let mut reply = prepared_reply(&request);
                                reply["quiescenceProof"]["generation"] = json!(2);
                                Ok(reply)
                            }
                            "commit-failed" => {
                                std::fs::remove_file(
                                    Path::new(&staged.staged_path).join("index.js"),
                                )
                                .unwrap();
                                Ok(prepared_reply(&request))
                            }
                            _ => Ok(prepared_reply(&request)),
                        }
                    }
                    "activate" => {
                        assert!(committed);
                        assert_eq!(
                            std::fs::read(state.plugin_dir("demo.plugin").join("index.js"))
                                .unwrap(),
                            b"new"
                        );
                        match case {
                            "activation-timeout" => Err("renderer request timed out".into()),
                            "activation-unavailable" => {
                                Err("renderer-response sender dropped before responding".into())
                            }
                            "finalize-failed" => {
                                std::fs::remove_file(transaction.join("committed")).unwrap();
                                Ok(activated_reply(&request))
                            }
                            "proof-clean" | "proof-live" | "proof-generation" => {
                                let mut reply = activated_reply(&request);
                                if case == "proof-generation" {
                                    reply["activationProof"]["previousGeneration"] = json!(1);
                                } else {
                                    reply["activationProof"]["artifactRevision"] =
                                        json!("sha256:wrong");
                                }
                                if case == "proof-clean" {
                                    reply["runtimeQuiesced"] = json!(true);
                                    reply["quiescenceProof"] =
                                        json!({"previousGeneration":3,"generation":4});
                                }
                                Ok(reply)
                            }
                            _ => {
                                let mut reply = plugin_dev_failure(
                                    request["sessionId"].as_str().unwrap(),
                                    7,
                                    "demo.plugin",
                                    "activate",
                                    "activation_failed",
                                    "loader crashed".into(),
                                    "Inspect diagnostics",
                                    true,
                                );
                                reply["runtimeQuiesced"] = json!(case == "activation-clean");
                                reply["quiescenceProof"] =
                                    json!({"previousGeneration":3,"generation":4});
                                Ok(reply)
                            }
                        }
                    }
                    "rescan" => {
                        assert_eq!(
                            std::fs::read(state.plugin_dir("demo.plugin").join("index.js"))
                                .unwrap(),
                            b"old"
                        );
                        let mut reply = request;
                        reply["ok"] = json!(true);
                        Ok(reply)
                    }
                    _ => panic!("unexpected phase {phase}"),
                };
                std::future::ready(reply)
            })
            .await;
            assert_eq!(result["ok"], false, "{case}");
            assert_eq!(transaction.exists(), deferred, "{case}");
            assert_eq!(
                std::fs::read(state.plugin_dir("demo.plugin").join("index.js")).unwrap(),
                if deferred { b"new" } else { b"old" },
                "{case}"
            );
            assert_eq!(phases.contains(&"rescan".to_string()), !deferred, "{case}");
            if deferred {
                assert_eq!(result["outcome"], "restart_required", "{case}");
                assert!(result["error"]["action"]
                    .as_str()
                    .unwrap()
                    .contains("Restart Cognia"));
                assert!(!transaction.join("finalized").exists());
                let recovered = crate::marketplace::recover_update_transactions_for_state(&state);
                assert_eq!(recovered.recovered_transactions, 1, "{case}");
                assert!(
                    recovered.failures.is_empty(),
                    "{case}: {:?}",
                    recovered.failures
                );
                assert_eq!(
                    std::fs::read(state.plugin_dir("demo.plugin").join("index.js")).unwrap(),
                    b"old"
                );
            }
            let code = match case {
                "refused" => "developer_mode_required",
                "prepare-timeout" => "quiesce_timeout",
                "prepare-proof" => "quiescence_proof_mismatch",
                "commit-failed" => "install_failed",
                "activation-timeout" => "activation_timeout",
                "activation-unavailable" => "renderer_unavailable",
                "finalize-failed" => "finalize_failed",
                "proof-clean" | "proof-live" | "proof-generation" => "activation_proof_mismatch",
                _ => "activation_failed",
            };
            assert_eq!(result["error"]["code"], code, "{case}");
        }
    }
}
