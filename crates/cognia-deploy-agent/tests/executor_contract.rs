use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use cognia_deploy_agent::{
    ActiveRelease, AgentExecutor, Driver, DriverError, ExecutionOutcome, ExecutionState,
    StateStore, UnverifiedActivation,
};
use cognia_deployment::agent_protocol::{
    is_running_release_unknown, AgentOperation, AgentRelease, BackupParameters,
    CollectStatusParameters, LogCursor, ReleaseParameters, RestoreParameters, RestoreSource,
    RollbackParameters, SignedOperation, AGENT_PROTOCOL_VERSION,
};
use cognia_deployment::{DeploymentTarget, OperationState};
use ed25519_dalek::{Signer, SigningKey};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Default)]
struct FakeDriver {
    calls: Mutex<Vec<String>>,
    fail_release: Mutex<Option<String>>,
    fail_rollback: Mutex<bool>,
    refuse_target: Mutex<bool>,
    /// What the next backup, restore or key rotation fails with.
    fail_with: Mutex<Option<DriverError>>,
    /// Replaced by a file during the next smoke, so the state cannot be saved.
    break_directory: Mutex<Option<std::path::PathBuf>>,
}

impl FakeDriver {
    fn outcome(&self) -> Result<Value, DriverError> {
        self.fail_with.lock().take().map_or(Ok(json!({})), Err)
    }
}

#[async_trait]
impl Driver for FakeDriver {
    fn check_target(&self, _target: &DeploymentTarget) -> Result<(), DriverError> {
        if *self.refuse_target.lock() {
            return Err(DriverError::Configuration("another allowlist".into()));
        }
        Ok(())
    }

    async fn preflight(
        &self,
        _target_revision: i64,
        _target: &DeploymentTarget,
    ) -> Result<Value, DriverError> {
        self.calls.lock().push("preflight".into());
        Ok(json!({ "ok": true }))
    }

    async fn activate_release(
        &self,
        release: &AgentRelease,
        _target: &DeploymentTarget,
    ) -> Result<(), DriverError> {
        self.calls
            .lock()
            .push(format!("activate:{}", release.config_revision));
        if self.fail_rollback.lock().to_owned() && release.config_revision == "revision-1" {
            return Err(DriverError::Command("rollback failed".into()));
        }
        Ok(())
    }

    async fn strict_smoke(&self, release: &AgentRelease) -> Result<Value, DriverError> {
        self.calls
            .lock()
            .push(format!("smoke:{}", release.config_revision));
        if let Some(directory) = self.break_directory.lock().take() {
            std::fs::remove_dir_all(&directory).unwrap();
            std::fs::write(&directory, "not a directory").unwrap();
        }
        if self.fail_release.lock().as_deref() == Some(release.config_revision.as_str()) {
            return Err(DriverError::Readiness("strict smoke failed".into()));
        }
        Ok(json!({ "ready": true }))
    }

    async fn backup(&self, _backup_id: &str) -> Result<Value, DriverError> {
        self.calls.lock().push("backup".into());
        self.outcome()
    }

    async fn restore(
        &self,
        _recovery_point_id: &str,
        _destination_volume_id: &str,
        source: RestoreSource,
        active: Option<ActiveRelease<'_>>,
    ) -> Result<Value, DriverError> {
        self.calls.lock().push(format!(
            "restore:{}:{source:?}",
            active.map_or("none", |active| active.release.config_revision.as_str())
        ));
        self.outcome()
    }

    async fn rotate_key(&self, _key_version: &str) -> Result<Value, DriverError> {
        Ok(json!({}))
    }

    async fn collect_status(&self, _include_runtime_usage: bool) -> Result<Value, DriverError> {
        self.calls.lock().push("status".into());
        Ok(json!({}))
    }

    async fn collect_logs(
        &self,
        _after: Option<&LogCursor>,
        _limit: u16,
    ) -> Result<Value, DriverError> {
        Ok(json!({}))
    }
}

fn release(revision: &str, byte: char) -> AgentRelease {
    AgentRelease {
        server_image: format!("server@sha256:{}", byte.to_string().repeat(64)),
        runner_image: format!("runner@sha256:{}", byte.to_string().repeat(64)),
        workspace_runtime_image: format!("runtime@sha256:{}", byte.to_string().repeat(64)),
        agent_bundle_image: None,
        retained_agent_bundle_images: Vec::new(),
        config_revision: revision.into(),
    }
}

fn bundle(byte: char) -> String {
    format!("bundle@sha256:{}", byte.to_string().repeat(64))
}

fn target() -> DeploymentTarget {
    serde_json::from_value(json!({
        "apiVersion": "deploy.cognia.dev/v1alpha1",
        "kind": "DeploymentTarget",
        "metadata": { "id": "staging", "label": "Staging" },
        "spec": {
            "topology": "compose",
            "publicUrl": "https://server.example.com",
            "compose": { "projectName": "cognia", "deploymentRoot": "/opt/cognia" },
            "controller": { "url": "https://ops.example.com", "credentialRef": "ops/staging" },
            "identity": {
                "provider": "oidc", "issuer": "https://auth.example.com/oidc",
                "audience": "https://server.example.com/api", "tenantClaim": "organization_id",
                "scopes": { "read": "servers:read", "operate": "servers:operate", "admin": "servers:admin" }
            },
            "objectStore": {
                "provider": "s3-compatible", "endpoint": "https://s3.example.com",
                "region": "auto", "bucket": "backups", "pathStyle": false,
                "credentialRef": "backups/staging"
            },
            "snapshots": { "provider": "external-command", "adapterRef": "zfs-cognia" },
            "tls": { "provider": "existing", "secretRef": "cognia-tls" },
            "secrets": { "provider": "file", "rootRef": "cognia/staging" },
            "images": {
                "server": format!("server@sha256:{}", "a".repeat(64)),
                "runner": format!("runner@sha256:{}", "b".repeat(64)),
                "workspaceRuntime": format!("runtime@sha256:{}", "c".repeat(64))
            }
        }
    }))
    .unwrap()
}

fn signed(
    signing_key: &SigningKey,
    operation_id: &str,
    payload: AgentOperation,
    now: i64,
) -> SignedOperation {
    let mut operation = SignedOperation {
        api_version: AGENT_PROTOCOL_VERSION.into(),
        operation_id: operation_id.into(),
        target_id: "staging".into(),
        issued_at: now - 1,
        expires_at: now + 60,
        key_id: "controller-1".into(),
        payload,
        signature: String::new(),
    };
    operation.signature = BASE64.encode(
        signing_key
            .sign(&operation.signing_bytes().unwrap())
            .to_bytes(),
    );
    operation
}

fn signed_upgrade(
    signing_key: &SigningKey,
    release: AgentRelease,
    operation_id: &str,
    now: i64,
) -> SignedOperation {
    let payload = AgentOperation::Upgrade(ReleaseParameters {
        target_revision: 2,
        target: target(),
        release,
    });
    signed(signing_key, operation_id, payload, now)
}

fn signed_rollback(signing_key: &SigningKey, operation_id: &str, now: i64) -> SignedOperation {
    let payload = AgentOperation::Rollback(RollbackParameters::default());
    signed(signing_key, operation_id, payload, now)
}

#[tokio::test]
async fn smoke_failure_rolls_back_from_persisted_previous_release() {
    let temp = tempfile::tempdir().unwrap();
    let store = StateStore::new(temp.path().join("state.json"));
    store
        .save(&ExecutionState {
            current_release: Some(release("revision-1", 'a')),
            previous_release: None,
            current_target: Some(target()),
            previous_target: None,
            ..ExecutionState::default()
        })
        .await
        .unwrap();
    let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
    let driver = Arc::new(FakeDriver::default());
    *driver.fail_release.lock() = Some("revision-2".into());
    let executor = AgentExecutor::new(
        "staging".into(),
        signing_key.verifying_key(),
        store,
        driver.clone(),
    );

    let outcome = executor
        .execute(
            signed_upgrade(
                &signing_key,
                release("revision-2", 'b'),
                "upgrade-1",
                1_700_000_000,
            ),
            1_700_000_000,
        )
        .await;
    assert_eq!(outcome.state, cognia_deployment::OperationState::RolledBack);
    assert_eq!(
        executor
            .state()
            .await
            .current_release
            .unwrap()
            .config_revision,
        "revision-1"
    );
    assert_eq!(
        driver.calls.lock().as_slice(),
        [
            "activate:revision-2",
            "smoke:revision-2",
            "activate:revision-1",
            "smoke:revision-1"
        ]
    );
}

fn signed_restore(
    signing_key: &SigningKey,
    operation_id: &str,
    source: RestoreSource,
    now: i64,
) -> SignedOperation {
    let payload = AgentOperation::Restore(RestoreParameters {
        recovery_point_id: "backup-1".into(),
        destination_volume_id: "restore-1".into(),
        source,
    });
    signed(signing_key, operation_id, payload, now)
}

/// A restore recreates the server on the release the agent verified,
/// which the driver receives, rather than on what the platform files say. The
/// driver also gets the copy that was signed for.
#[tokio::test]
async fn a_restore_runs_on_the_verified_release() {
    let temp = tempfile::tempdir().unwrap();
    let store = StateStore::new(temp.path().join("state.json"));
    store
        .save(&ExecutionState {
            current_release: Some(release("revision-2", 'b')),
            previous_release: Some(release("revision-1", 'a')),
            current_target: Some(target()),
            previous_target: Some(target()),
            ..ExecutionState::default()
        })
        .await
        .unwrap();
    let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
    let driver = Arc::new(FakeDriver::default());
    let executor = AgentExecutor::new(
        "staging".into(),
        signing_key.verifying_key(),
        store,
        driver.clone(),
    );
    let now = 1_700_000_000;
    for (id, source) in [
        ("restore-1", RestoreSource::Local),
        ("restore-2", RestoreSource::ObjectStore),
    ] {
        let outcome = executor
            .execute(signed_restore(&signing_key, id, source, now), now)
            .await;
        assert_eq!(outcome.state, cognia_deployment::OperationState::Succeeded);
    }
    assert_eq!(
        driver.calls.lock().as_slice(),
        ["restore:revision-2:Local", "restore:revision-2:ObjectStore"]
    );
}

/// A→B verified, then C fails and B comes back. B's own rollback point
/// (A) survives, so a manual rollback still reaches A.
#[tokio::test]
async fn a_failed_release_keeps_the_rollback_point_behind_the_restored_one() {
    let temp = tempfile::tempdir().unwrap();
    let store = StateStore::new(temp.path().join("state.json"));
    store
        .save(&ExecutionState {
            current_release: Some(release("revision-1", 'a')),
            previous_release: None,
            current_target: Some(target()),
            previous_target: None,
            ..ExecutionState::default()
        })
        .await
        .unwrap();
    let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
    let driver = Arc::new(FakeDriver::default());
    let executor = AgentExecutor::new(
        "staging".into(),
        signing_key.verifying_key(),
        store,
        driver.clone(),
    );
    let now = 1_700_000_000;
    let to_b = executor
        .execute(
            signed_upgrade(&signing_key, release("revision-2", 'b'), "upgrade-b", now),
            now,
        )
        .await;
    assert_eq!(to_b.state, cognia_deployment::OperationState::Succeeded);
    *driver.fail_release.lock() = Some("revision-3".into());
    let to_c = executor
        .execute(
            signed_upgrade(&signing_key, release("revision-3", 'c'), "upgrade-c", now),
            now,
        )
        .await;
    assert_eq!(to_c.state, cognia_deployment::OperationState::RolledBack);
    let state = executor.state().await;
    assert_eq!(state.current_release.unwrap().config_revision, "revision-2");
    assert_eq!(state.previous_release.unwrap().config_revision, "revision-1");
    assert!(state.previous_target.is_some());

    driver.calls.lock().clear();
    let back = executor
        .execute(signed_rollback(&signing_key, "rollback-a", now), now)
        .await;
    assert_eq!(back.state, cognia_deployment::OperationState::Succeeded);
    assert_eq!(
        driver.calls.lock().as_slice(),
        ["activate:revision-1", "smoke:revision-1"]
    );
    let state = executor.state().await;
    assert_eq!(state.current_release.unwrap().config_revision, "revision-1");
    assert_eq!(state.previous_release.unwrap().config_revision, "revision-2");
}

#[tokio::test]
async fn contradictory_bundle_lists_never_reach_the_platform_driver() {
    let temp = tempfile::tempdir().unwrap();
    let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
    let driver = Arc::new(FakeDriver::default());
    let executor = AgentExecutor::new(
        "staging".into(),
        signing_key.verifying_key(),
        StateStore::new(temp.path().join("state.json")),
        driver.clone(),
    );
    let cases = [
        (
            "retained-without-current",
            AgentRelease {
                retained_agent_bundle_images: vec![bundle('e')],
                ..release("revision-2", 'b')
            },
            "invalid_release_bundles",
        ),
        (
            "current-retained-twice",
            AgentRelease {
                agent_bundle_image: Some(bundle('d')),
                retained_agent_bundle_images: vec![bundle('d')],
                ..release("revision-2", 'b')
            },
            "invalid_release_bundles",
        ),
        (
            "tag-only-bundle",
            AgentRelease {
                agent_bundle_image: Some("bundle:latest".into()),
                ..release("revision-2", 'b')
            },
            "mutable_release_image",
        ),
    ];
    for (operation_id, release, code) in cases {
        let outcome = executor
            .execute(
                signed_upgrade(&signing_key, release, operation_id, 1_700_000_000),
                1_700_000_000,
            )
            .await;
        assert_eq!(outcome.state, cognia_deployment::OperationState::Failed);
        assert_eq!(outcome.error_code.as_deref(), Some(code), "{operation_id}");
    }
    assert!(driver.calls.lock().is_empty());
}

#[tokio::test]
async fn persisted_state_without_bundles_keeps_its_shape() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("state.json");
    let store = StateStore::new(path.clone());
    store
        .save(&ExecutionState {
            current_release: Some(release("revision-1", 'a')),
            previous_release: None,
            current_target: Some(target()),
            previous_target: None,
            ..ExecutionState::default()
        })
        .await
        .unwrap();
    let written = std::fs::read_to_string(&path).unwrap();
    assert!(!written.contains("agentBundle"), "{written}");
    assert!(!written.contains("retainedAgentBundleImages"), "{written}");

    let with_bundles = AgentRelease {
        agent_bundle_image: Some(bundle('d')),
        retained_agent_bundle_images: vec![bundle('e')],
        ..release("revision-2", 'b')
    };
    let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
    let executor = AgentExecutor::new(
        "staging".into(),
        signing_key.verifying_key(),
        store,
        Arc::new(FakeDriver::default()),
    );
    let outcome = executor
        .execute(
            signed_upgrade(
                &signing_key,
                with_bundles.clone(),
                "upgrade-1",
                1_700_000_000,
            ),
            1_700_000_000,
        )
        .await;
    assert_eq!(outcome.state, cognia_deployment::OperationState::Succeeded);
    let state = executor.state().await;
    assert_eq!(state.current_release, Some(with_bundles));
    assert_eq!(
        state.previous_release.unwrap().agent_bundle_image,
        None,
        "the bundle-less release is kept for rollback as it was"
    );
}

#[tokio::test]
async fn invalid_signature_never_reaches_the_platform_driver() {
    let temp = tempfile::tempdir().unwrap();
    let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
    let driver = Arc::new(FakeDriver::default());
    let executor = AgentExecutor::new(
        "staging".into(),
        signing_key.verifying_key(),
        StateStore::new(temp.path().join("state.json")),
        driver.clone(),
    );
    let mut operation = signed_upgrade(
        &signing_key,
        release("revision-2", 'b'),
        "upgrade-1",
        1_700_000_000,
    );
    operation.target_id = "production".into();

    let outcome = executor.execute(operation, 1_700_000_000).await;
    assert_eq!(outcome.state, cognia_deployment::OperationState::Failed);
    assert!(driver.calls.lock().is_empty());
}

#[tokio::test]
async fn manual_rollback_activates_the_persisted_previous_release_and_swaps_history() {
    let temp = tempfile::tempdir().unwrap();
    let store = StateStore::new(temp.path().join("state.json"));
    store
        .save(&ExecutionState {
            current_release: Some(release("revision-2", 'b')),
            previous_release: Some(release("revision-1", 'a')),
            current_target: Some(target()),
            previous_target: Some(target()),
            ..ExecutionState::default()
        })
        .await
        .unwrap();
    let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
    let driver = Arc::new(FakeDriver::default());
    let executor = AgentExecutor::new(
        "staging".into(),
        signing_key.verifying_key(),
        store,
        driver.clone(),
    );

    let outcome = executor
        .execute(
            signed_rollback(&signing_key, "rollback-1", 1_700_000_000),
            1_700_000_000,
        )
        .await;

    assert_eq!(outcome.state, cognia_deployment::OperationState::Succeeded);
    let state = executor.state().await;
    assert_eq!(state.current_release.unwrap().config_revision, "revision-1");
    assert_eq!(
        state.previous_release.unwrap().config_revision,
        "revision-2"
    );
    assert_eq!(
        driver.calls.lock().as_slice(),
        ["activate:revision-1", "smoke:revision-1"]
    );
}

#[tokio::test]
async fn manual_rollback_without_history_fails_without_touching_the_platform() {
    let temp = tempfile::tempdir().unwrap();
    let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
    let driver = Arc::new(FakeDriver::default());
    let executor = AgentExecutor::new(
        "staging".into(),
        signing_key.verifying_key(),
        StateStore::new(temp.path().join("state.json")),
        driver.clone(),
    );

    let outcome = executor
        .execute(
            signed_rollback(&signing_key, "rollback-1", 1_700_000_000),
            1_700_000_000,
        )
        .await;

    assert_eq!(outcome.state, cognia_deployment::OperationState::Failed);
    assert_eq!(
        outcome.error_code.as_deref(),
        Some("previous_release_unavailable")
    );
    assert!(driver.calls.lock().is_empty());
}

#[tokio::test]
async fn failed_manual_rollback_reactivates_the_current_release() {
    let temp = tempfile::tempdir().unwrap();
    let store = StateStore::new(temp.path().join("state.json"));
    store
        .save(&ExecutionState {
            current_release: Some(release("revision-2", 'b')),
            previous_release: Some(release("revision-1", 'a')),
            current_target: Some(target()),
            previous_target: Some(target()),
            ..ExecutionState::default()
        })
        .await
        .unwrap();
    let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
    let driver = Arc::new(FakeDriver::default());
    *driver.fail_release.lock() = Some("revision-1".into());
    let executor = AgentExecutor::new(
        "staging".into(),
        signing_key.verifying_key(),
        store,
        driver.clone(),
    );

    let outcome = executor
        .execute(
            signed_rollback(&signing_key, "rollback-1", 1_700_000_000),
            1_700_000_000,
        )
        .await;

    assert_eq!(
        outcome.state,
        cognia_deployment::OperationState::RollbackFailed
    );
    assert_eq!(
        outcome.error_code.as_deref(),
        Some("manual_rollback_failed")
    );
    assert_eq!(
        executor
            .state()
            .await
            .current_release
            .unwrap()
            .config_revision,
        "revision-2"
    );
    assert_eq!(
        driver.calls.lock().as_slice(),
        [
            "activate:revision-1",
            "smoke:revision-1",
            "activate:revision-2",
            "smoke:revision-2"
        ]
    );
}

const NOW: i64 = 1_700_000_000;

/// An executor over `state`, in a directory that lives as long as the test.
struct Fixture {
    directory: tempfile::TempDir,
    signing_key: SigningKey,
    driver: Arc<FakeDriver>,
    executor: AgentExecutor,
}

impl Fixture {
    async fn new(state: ExecutionState) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let store = StateStore::new(directory.path().join("agent/state.json"));
        store.save(&state).await.unwrap();
        let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
        let driver = Arc::new(FakeDriver::default());
        let executor = AgentExecutor::new(
            "staging".into(),
            signing_key.verifying_key(),
            store,
            driver.clone(),
        );
        Self {
            directory,
            signing_key,
            driver,
            executor,
        }
    }

    /// `revision-1` runs and was verified.
    async fn verified() -> Self {
        Self::new(ExecutionState {
            current_release: Some(release("revision-1", 'a')),
            current_target: Some(target()),
            ..ExecutionState::default()
        })
        .await
    }

    async fn upgrade(&self, operation_id: &str, revision: &str) -> ExecutionOutcome {
        let operation = signed_upgrade(
            &self.signing_key,
            release(revision, 'b'),
            operation_id,
            NOW,
        );
        self.executor.execute(operation, NOW).await
    }

    async fn run(&self, operation_id: &str, payload: AgentOperation) -> ExecutionOutcome {
        let operation = signed(&self.signing_key, operation_id, payload, NOW);
        self.executor.execute(operation, NOW).await
    }

    fn calls(&self) -> Vec<String> {
        std::mem::take(&mut *self.driver.calls.lock())
    }
}

fn revision(release: &Option<AgentRelease>) -> Option<&str> {
    release
        .as_ref()
        .map(|release| release.config_revision.as_str())
}

/// A first release that never verified is not what the target runs, and the
/// next one has nothing behind it to roll back to.
#[tokio::test]
async fn a_first_release_that_never_verified_is_not_recorded_as_current() {
    let fixture = Fixture::new(ExecutionState::default()).await;
    *fixture.driver.fail_release.lock() = Some("revision-1".into());
    let first = fixture.upgrade("deploy-1", "revision-1").await;
    assert_eq!(first.state, OperationState::Failed);
    assert!(is_running_release_unknown(first.result.as_ref()));
    let state = fixture.executor.state().await;
    assert_eq!(state.current_release, None);
    assert_eq!(
        state.unverified.map(|unverified| unverified.operation_id),
        Some("deploy-1".into())
    );

    let second = fixture.upgrade("deploy-2", "revision-2").await;
    assert_eq!(second.state, OperationState::Succeeded);
    let state = fixture.executor.state().await;
    assert_eq!(revision(&state.current_release), Some("revision-2"));
    assert_eq!(state.previous_release, None);
    assert!(state.unverified.is_none());
}

/// The release failed, and so did putting the old one back. What runs is not
/// known; the last verified release is, and a rollback goes there.
#[tokio::test]
async fn a_rollback_after_a_double_failure_returns_to_the_last_verified_release() {
    let fixture = Fixture::new(ExecutionState {
        current_release: Some(release("revision-1", 'a')),
        previous_release: Some(release("revision-0", 'a')),
        current_target: Some(target()),
        previous_target: Some(target()),
        ..ExecutionState::default()
    })
    .await;
    *fixture.driver.fail_release.lock() = Some("revision-2".into());
    *fixture.driver.fail_rollback.lock() = true;
    let failed = fixture.upgrade("upgrade-2", "revision-2").await;
    assert_eq!(failed.state, OperationState::RollbackFailed);
    assert!(is_running_release_unknown(failed.result.as_ref()));
    assert_eq!(
        failed.result.unwrap()["lastVerifiedRelease"]["configRevision"],
        "revision-1"
    );
    let state = fixture.executor.state().await;
    assert_eq!(revision(&state.current_release), Some("revision-1"));
    assert_eq!(revision(&state.previous_release), Some("revision-0"));
    assert!(state.unverified.is_some());

    *fixture.driver.fail_rollback.lock() = false;
    fixture.calls();
    let back = fixture
        .run(
            "rollback",
            AgentOperation::Rollback(RollbackParameters::default()),
        )
        .await;
    assert_eq!(back.state, OperationState::Succeeded);
    assert_eq!(fixture.calls(), ["activate:revision-1", "smoke:revision-1"]);
    let state = fixture.executor.state().await;
    assert_eq!(revision(&state.current_release), Some("revision-1"));
    assert_eq!(revision(&state.previous_release), Some("revision-0"));
    assert!(state.unverified.is_none());
}

/// The agent died between touching the platform and verifying it. The marker
/// written before that tells the next start what may be running.
#[tokio::test]
async fn an_interrupted_activation_is_known_after_a_restart_and_resumed_by_its_own_id() {
    let interrupted = ExecutionState {
        unverified: Some(UnverifiedActivation {
            operation_id: "upgrade-2".into(),
            release: release("revision-2", 'b'),
        }),
        ..Fixture::verified().await.executor.state().await
    };
    let fixture = Fixture::new(interrupted.clone()).await;
    let resumed = fixture.upgrade("upgrade-2", "revision-2").await;
    assert_eq!(resumed.state, OperationState::Succeeded);
    let state = fixture.executor.state().await;
    assert_eq!(revision(&state.current_release), Some("revision-2"));
    assert_eq!(revision(&state.previous_release), Some("revision-1"));

    let fixture = Fixture::new(interrupted).await;
    let back = fixture
        .run(
            "rollback",
            AgentOperation::Rollback(RollbackParameters::default()),
        )
        .await;
    assert_eq!(back.state, OperationState::Succeeded);
    assert_eq!(fixture.calls(), ["activate:revision-1", "smoke:revision-1"]);
}

/// A rollback that was interrupted goes on to the release it was going to,
/// not to the one it was leaving.
#[tokio::test]
async fn an_interrupted_rollback_resumes_to_the_same_release() {
    let fixture = Fixture::new(ExecutionState {
        current_release: Some(release("revision-2", 'b')),
        previous_release: Some(release("revision-1", 'a')),
        current_target: Some(target()),
        previous_target: Some(target()),
        unverified: Some(UnverifiedActivation {
            operation_id: "rollback".into(),
            release: release("revision-1", 'a'),
        }),
        ..ExecutionState::default()
    })
    .await;
    let back = fixture
        .run(
            "rollback",
            AgentOperation::Rollback(RollbackParameters::default()),
        )
        .await;
    assert_eq!(back.state, OperationState::Succeeded);
    assert_eq!(fixture.calls(), ["activate:revision-1", "smoke:revision-1"]);
    let state = fixture.executor.state().await;
    assert_eq!(revision(&state.current_release), Some("revision-1"));
    assert_eq!(revision(&state.previous_release), Some("revision-2"));
}

#[tokio::test]
async fn the_activation_marker_is_on_disk_before_the_platform_is_touched() {
    let fixture = Fixture::verified().await;
    // The state directory becomes a file: nothing can be written there.
    let directory = fixture.directory.path().join("agent");
    std::fs::remove_dir_all(&directory).unwrap();
    std::fs::write(&directory, "not a directory").unwrap();
    let outcome = fixture.upgrade("upgrade-2", "revision-2").await;
    assert_eq!(outcome.state, OperationState::Failed);
    assert!(fixture.calls().is_empty());
}

/// The release verified and only the record of it was lost: reporting a
/// failure would say the target does not run it.
#[tokio::test]
async fn a_state_that_cannot_be_saved_afterwards_keeps_what_really_happened() {
    let fixture = Fixture::verified().await;
    *fixture.driver.break_directory.lock() = Some(fixture.directory.path().join("agent"));
    let outcome = fixture.upgrade("upgrade-2", "revision-2").await;
    assert_eq!(outcome.state, OperationState::Succeeded);
    assert_eq!(outcome.error_code.as_deref(), Some("state_save_failed"));
    assert_eq!(
        outcome.result.unwrap()["release"]["configRevision"],
        "revision-2"
    );
}

#[tokio::test]
async fn a_target_the_agent_does_not_serve_is_refused_before_anything_changes() {
    let fixture = Fixture::verified().await;
    *fixture.driver.refuse_target.lock() = true;
    let outcome = fixture.upgrade("upgrade-2", "revision-2").await;
    assert_eq!(outcome.state, OperationState::Failed);
    assert_eq!(
        outcome.error_code.as_deref(),
        Some("deployment_target_refused")
    );
    assert!(!is_running_release_unknown(outcome.result.as_ref()));
    assert!(fixture.calls().is_empty());
    assert!(fixture.executor.state().await.unverified.is_none());
}

#[tokio::test]
async fn a_failed_switch_says_whether_the_old_volume_runs_again() {
    for (error, state, code) in [
        (
            DriverError::Reverted("checked".into()),
            OperationState::RolledBack,
            "switch_reverted",
        ),
        (
            DriverError::RevertFailed("unknown".into()),
            OperationState::RollbackFailed,
            "switch_revert_failed",
        ),
        (
            DriverError::TimedOut("kubectl".into()),
            OperationState::Failed,
            "platform_command_timed_out",
        ),
    ] {
        let fixture = Fixture::verified().await;
        *fixture.driver.fail_with.lock() = Some(error);
        let outcome = fixture
            .run(
                "restore",
                AgentOperation::Restore(RestoreParameters {
                    recovery_point_id: "backup-1".into(),
                    destination_volume_id: "restore-1".into(),
                    source: RestoreSource::default(),
                }),
            )
            .await;
        assert_eq!(outcome.state, state);
        assert_eq!(outcome.error_code.as_deref(), Some(code));
    }
}

/// The object backup is usable although the volume snapshot after it failed.
#[tokio::test]
async fn a_partly_finished_backup_reports_what_it_did_finish() {
    let fixture = Fixture::verified().await;
    let completed = json!({ "recoveryPoints": [{ "id": "backup-1" }] });
    *fixture.driver.fail_with.lock() = Some(DriverError::Incomplete {
        completed: completed.clone(),
        reason: "no snapshot".into(),
    });
    let backup = AgentOperation::Backup(BackupParameters {
        backup_id: "backup-1".into(),
    });
    let outcome = fixture.run("backup", backup.clone()).await;
    assert_eq!(outcome.state, OperationState::Failed);
    assert_eq!(
        outcome.error_code.as_deref(),
        Some("platform_operation_incomplete")
    );
    assert_eq!(outcome.result, Some(completed.clone()));

    // Redelivered, the saved outcome answers; no second backup runs.
    let again = fixture.run("backup", backup).await;
    assert_eq!(again.result, Some(completed));
    assert_eq!(fixture.calls(), ["backup"]);
}

/// A status read is run again rather than answered from the state file, which
/// would otherwise carry every collected status and log.
#[tokio::test]
async fn operations_that_only_read_are_not_kept_in_the_agent_state() {
    let fixture = Fixture::verified().await;
    for _ in 0..2 {
        let status = AgentOperation::CollectStatus(CollectStatusParameters {
            include_runtime_usage: false,
        });
        fixture.run("status", status).await;
    }
    assert_eq!(fixture.calls(), ["status", "status"]);
    assert!(fixture
        .executor
        .state()
        .await
        .completed_operations
        .is_empty());
}
