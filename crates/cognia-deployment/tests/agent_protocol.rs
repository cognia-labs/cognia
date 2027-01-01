use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use cognia_deployment::agent_protocol::{
    is_running_release_unknown, running_release_unknown_result, AgentOperation, AgentRelease,
    ReleaseParameters, RestoreParameters, RestoreSource, SignedOperation, AGENT_PROTOCOL_VERSION,
};
use cognia_deployment::DeploymentTarget;
use ed25519_dalek::{Signer, SigningKey};

fn target() -> DeploymentTarget {
    serde_json::from_value(serde_json::json!({
        "apiVersion": "deploy.cognia.dev/v1alpha1", "kind": "DeploymentTarget",
        "metadata": { "id": "staging", "label": "Staging" },
        "spec": {
            "topology": "compose", "publicUrl": "https://server.example.com",
            "compose": { "projectName": "cognia", "deploymentRoot": "/opt/cognia" },
            "controller": { "url": "https://ops.example.com", "credentialRef": "ops/staging" },
            "identity": { "provider": "oidc", "issuer": "https://auth.example.com/oidc",
                "audience": "https://server.example.com/api", "tenantClaim": "organization_id",
                "scopes": { "read": "servers:read", "operate": "servers:operate", "admin": "servers:admin" } },
            "objectStore": { "provider": "s3-compatible", "endpoint": "https://s3.example.com",
                "region": "auto", "bucket": "backups", "pathStyle": false,
                "credentialRef": "backups/staging" },
            "snapshots": { "provider": "external-command", "adapterRef": "zfs-cognia" },
            "tls": { "provider": "existing", "secretRef": "cognia-tls" },
            "secrets": { "provider": "file", "rootRef": "cognia/staging" },
            "images": { "server": format!("server@sha256:{}", "a".repeat(64)),
                "runner": format!("runner@sha256:{}", "b".repeat(64)),
                "workspaceRuntime": format!("runtime@sha256:{}", "c".repeat(64)) }
        }
    }))
    .unwrap()
}

fn signed_operation(target_id: &str, now: i64) -> (SignedOperation, ed25519_dalek::VerifyingKey) {
    let payload = AgentOperation::Upgrade(ReleaseParameters {
        target_revision: 7,
        target: target(),
        release: AgentRelease {
            server_image: format!("ghcr.io/cognia/server@sha256:{}", "a".repeat(64)),
            runner_image: format!("ghcr.io/cognia/runner@sha256:{}", "b".repeat(64)),
            workspace_runtime_image: format!("ghcr.io/cognia/runtime@sha256:{}", "c".repeat(64)),
            agent_bundle_image: None,
            retained_agent_bundle_images: Vec::new(),
            config_revision: "revision-7".into(),
        },
    });
    signed(target_id, payload, now)
}

fn signed(
    target_id: &str,
    payload: AgentOperation,
    now: i64,
) -> (SignedOperation, ed25519_dalek::VerifyingKey) {
    let signing_key = SigningKey::from_bytes(&[7_u8; 32]);
    let mut operation = SignedOperation {
        api_version: AGENT_PROTOCOL_VERSION.into(),
        operation_id: "operation-1".into(),
        target_id: target_id.into(),
        issued_at: now - 1,
        expires_at: now + 60,
        key_id: "controller-key-1".into(),
        payload,
        signature: String::new(),
    };
    operation.signature = BASE64.encode(
        signing_key
            .sign(&operation.signing_bytes().unwrap())
            .to_bytes(),
    );
    (operation, signing_key.verifying_key())
}

#[test]
fn verifies_a_signed_allowlisted_operation() {
    let now = 1_700_000_000;
    let (operation, key) = signed_operation("staging", now);
    operation
        .verify("staging", now, &key)
        .expect("valid signature");
    assert!(matches!(operation.payload, AgentOperation::Upgrade(_)));
}

#[test]
fn rejects_tampering_wrong_target_and_expiration() {
    let now = 1_700_000_000;
    let (mut operation, key) = signed_operation("staging", now);
    operation.operation_id = "tampered".into();
    assert!(operation.verify("staging", now, &key).is_err());

    let (operation, key) = signed_operation("staging", now);
    assert!(operation.verify("production", now, &key).is_err());
    assert!(operation.verify("staging", now + 61, &key).is_err());
}

#[test]
fn rejects_unknown_payload_fields_and_mutable_release_images() {
    let raw = serde_json::json!({
        "kind": "backup",
        "parameters": { "backupId": "backup-1", "argv": ["sh", "-c", "unsafe"] }
    });
    assert!(serde_json::from_value::<AgentOperation>(raw).is_err());

    let client_selected_rollback = serde_json::json!({
        "kind": "rollback",
        "parameters": { "releaseDigest": "client-controlled" }
    });
    assert!(serde_json::from_value::<AgentOperation>(client_selected_rollback).is_err());

    let mutable = AgentRelease {
        server_image: "ghcr.io/cognia/server:latest".into(),
        runner_image: format!("runner@sha256:{}", "b".repeat(64)),
        workspace_runtime_image: format!("runtime@sha256:{}", "c".repeat(64)),
        agent_bundle_image: None,
        retained_agent_bundle_images: Vec::new(),
        config_revision: "revision-1".into(),
    };
    assert!(!mutable.has_immutable_images());
}

fn bundle(byte: char, tag: &str) -> String {
    format!(
        "ghcr.io/cognia/cognia-agent-bundle{tag}@sha256:{}",
        byte.to_string().repeat(64)
    )
}

fn release_with_bundles(current: Option<String>, retained: Vec<String>) -> AgentRelease {
    AgentRelease {
        server_image: format!("server@sha256:{}", "a".repeat(64)),
        runner_image: format!("runner@sha256:{}", "b".repeat(64)),
        workspace_runtime_image: format!("runtime@sha256:{}", "c".repeat(64)),
        agent_bundle_image: current,
        retained_agent_bundle_images: retained,
        config_revision: "revision-1".into(),
    }
}

#[test]
fn a_release_without_a_bundle_signs_exactly_the_three_image_payload() {
    let now = 1_700_000_000;
    let (operation, key) = signed_operation("staging", now);
    let bytes = String::from_utf8(operation.signing_bytes().unwrap()).unwrap();
    assert!(!bytes.contains("agentBundleImage"), "{bytes}");
    assert!(!bytes.contains("retainedAgentBundleImages"), "{bytes}");
    assert!(!bytes.contains("agentBundle"), "{bytes}");

    // A payload written before the fields existed still parses and verifies.
    let wire = serde_json::to_value(&operation).unwrap();
    let parsed: SignedOperation = serde_json::from_value(wire).unwrap();
    parsed
        .verify("staging", now, &key)
        .expect("valid signature");
}

#[test]
fn bundle_fields_round_trip_and_are_covered_by_the_signature() {
    let release = release_with_bundles(Some(bundle('d', ":v2")), vec![bundle('e', ":v1")]);
    let json = serde_json::to_value(&release).unwrap();
    assert_eq!(json["agentBundleImage"], bundle('d', ":v2"));
    assert_eq!(
        json["retainedAgentBundleImages"],
        serde_json::json!([bundle('e', ":v1")])
    );
    assert_eq!(
        serde_json::from_value::<AgentRelease>(json).unwrap(),
        release
    );

    let now = 1_700_000_000;
    let signing_key = SigningKey::from_bytes(&[7_u8; 32]);
    let (mut operation, key) = signed_operation("staging", now);
    let AgentOperation::Upgrade(parameters) = &mut operation.payload else {
        panic!("upgrade payload")
    };
    parameters.release = release;
    operation.signature = BASE64.encode(
        signing_key
            .sign(&operation.signing_bytes().unwrap())
            .to_bytes(),
    );
    operation
        .verify("staging", now, &key)
        .expect("valid signature");

    let AgentOperation::Upgrade(parameters) = &mut operation.payload else {
        panic!("upgrade payload")
    };
    parameters.release.retained_agent_bundle_images.clear();
    assert!(
        operation.verify("staging", now, &key).is_err(),
        "dropping a retained bundle breaks the signature"
    );
}

#[test]
fn every_bundle_in_a_release_must_be_digest_pinned() {
    assert!(
        release_with_bundles(Some(bundle('d', "")), vec![bundle('e', ":v1")])
            .has_immutable_images()
    );
    assert!(!release_with_bundles(
        Some("ghcr.io/cognia/cognia-agent-bundle:latest".into()),
        Vec::new()
    )
    .has_immutable_images());
    assert!(!release_with_bundles(
        Some(bundle('d', "")),
        vec!["ghcr.io/cognia/cognia-agent-bundle:v1".into()]
    )
    .has_immutable_images());
}

#[test]
fn retained_bundles_need_a_current_bundle_a_limit_and_distinct_digests() {
    assert_eq!(
        release_with_bundles(None, Vec::new()).agent_bundle_problem(),
        None
    );
    assert_eq!(
        release_with_bundles(
            Some(bundle('d', "")),
            vec![bundle('e', ""), bundle('f', "")]
        )
        .agent_bundle_problem(),
        None
    );
    assert!(release_with_bundles(None, vec![bundle('e', "")])
        .agent_bundle_problem()
        .is_some());
    assert!(release_with_bundles(
        Some(bundle('d', "")),
        vec![bundle('e', ""), bundle('f', ""), bundle('0', "")]
    )
    .agent_bundle_problem()
    .is_some());
    // The same digest under another tag is the same bundle.
    assert!(
        release_with_bundles(Some(bundle('d', ":v2")), vec![bundle('d', "")])
            .agent_bundle_problem()
            .is_some()
    );
    assert!(release_with_bundles(
        Some(bundle('d', "")),
        vec![bundle('e', ":v1"), bundle('E', "")]
    )
    .agent_bundle_problem()
    .is_some());
}

#[test]
fn image_digest_normalises_case_and_refuses_tags() {
    assert_eq!(
        cognia_deployment::image_digest(&format!("repo:v1@sha256:{}", "AB".repeat(32))),
        Some(format!("sha256:{}", "ab".repeat(32)))
    );
    assert_eq!(cognia_deployment::image_digest("repo:v1"), None);
    assert_eq!(
        cognia_deployment::image_digest(&format!("repo@sha256:{}", "g".repeat(64))),
        None
    );
    assert_eq!(
        cognia_deployment::image_digest(&format!("repo@sha256:{}", "a".repeat(63))),
        None
    );
}

/// Controller and agent are deployed apart, so their message shapes are pinned.
#[test]
fn preflight_carries_the_target_and_log_collection_a_cursor() {
    let preflight = serde_json::json!({
        "kind": "preflight",
        "parameters": { "targetRevision": 7, "target": target() }
    });
    let parsed: AgentOperation = serde_json::from_value(preflight.clone()).unwrap();
    assert_eq!(serde_json::to_value(parsed).unwrap(), preflight);
    let without_target =
        serde_json::json!({ "kind": "preflight", "parameters": { "targetRevision": 7 } });
    assert!(serde_json::from_value::<AgentOperation>(without_target).is_err());

    let first = serde_json::json!({ "kind": "collect-logs", "parameters": { "limit": 200 } });
    let later = serde_json::json!({
        "kind": "collect-logs",
        "parameters": {
            "after": { "timestamp": "2026-08-01T10:00:00.123456789Z", "lines": 2 },
            "limit": 200
        }
    });
    for wire in [first, later] {
        let parsed: AgentOperation = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), wire);
    }
}

#[test]
fn an_unknown_running_release_still_names_the_last_verified_one() {
    let release = release_with_bundles(None, Vec::new());
    let result = running_release_unknown_result(Some(&release));
    assert!(is_running_release_unknown(Some(&result)));
    assert_eq!(result["lastVerifiedRelease"]["configRevision"], "revision-1");
    assert!(!is_running_release_unknown(Some(
        &serde_json::json!({ "release": release })
    )));
    assert!(!is_running_release_unknown(None));
}

fn signed_restore(
    source: RestoreSource,
    now: i64,
) -> (SignedOperation, ed25519_dalek::VerifyingKey) {
    let payload = AgentOperation::Restore(RestoreParameters {
        recovery_point_id: "backup-1".into(),
        destination_volume_id: "restore-1".into(),
        source,
    });
    signed("staging", payload, now)
}

/// The restore an agent from before the choice of a copy reads.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
struct EarlierRestoreParameters {
    recovery_point_id: String,
    destination_volume_id: String,
}

#[test]
fn an_earlier_agent_restores_the_default_copy_and_refuses_the_other_one() {
    let parameters = |source| {
        let (operation, _) = signed_restore(source, 1_700_000_000);
        serde_json::to_value(operation).unwrap()["payload"]["parameters"].clone()
    };
    let local = parameters(RestoreSource::Local);
    assert_eq!(
        local,
        serde_json::json!({ "recoveryPointId": "backup-1", "destinationVolumeId": "restore-1" })
    );
    serde_json::from_value::<EarlierRestoreParameters>(local).unwrap();

    let object_store = parameters(RestoreSource::ObjectStore);
    assert_eq!(object_store["source"], "object-store");
    let refused = serde_json::from_value::<EarlierRestoreParameters>(object_store).unwrap_err();
    assert!(refused.to_string().contains("source"), "{refused}");
}

#[test]
fn the_restored_copy_is_covered_by_the_signature() {
    let now = 1_700_000_000;
    for source in [RestoreSource::Local, RestoreSource::ObjectStore] {
        let (operation, key) = signed_restore(source, now);
        let wire = serde_json::to_string(&operation).unwrap();
        let mut received: SignedOperation = serde_json::from_str(&wire).unwrap();
        received.verify("staging", now, &key).unwrap();
        let AgentOperation::Restore(parameters) = &mut received.payload else {
            panic!("restore payload")
        };
        assert_eq!(parameters.source, source);
        parameters.source = match source {
            RestoreSource::Local => RestoreSource::ObjectStore,
            RestoreSource::ObjectStore => RestoreSource::Local,
        };
        assert!(received.verify("staging", now, &key).is_err());
    }
    let unknown = serde_json::json!({
        "kind": "restore",
        "parameters": {
            "recoveryPointId": "backup-1", "destinationVolumeId": "restore-1", "source": "tape"
        }
    });
    assert!(serde_json::from_value::<AgentOperation>(unknown).is_err());
}
