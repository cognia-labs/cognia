use crate::{ActiveRelease, Driver, DriverError};
use cognia_deployment::agent_protocol::{
    running_release_unknown_result, AgentOperation, AgentRelease, SignedOperation,
};
use cognia_deployment::{DeploymentTarget, OperationState};
use ed25519_dalek::VerifyingKey;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex;

const MAX_COMPLETED_OPERATIONS: usize = 512;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionOutcome {
    pub state: OperationState,
    pub result: Option<Value>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

impl ExecutionOutcome {
    fn succeeded(result: Value) -> Self {
        Self {
            state: OperationState::Succeeded,
            result: Some(result),
            error_code: None,
            error_message: None,
        }
    }

    fn failed(code: impl Into<String>, error: impl Into<String>) -> Self {
        Self {
            state: OperationState::Failed,
            result: None,
            error_code: Some(code.into()),
            error_message: Some(error.into()),
        }
    }

    /// Ended with the target on something the agent could not verify.
    fn running_release_unknown(mut self, verified: Option<&AgentRelease>) -> Self {
        self.result = Some(running_release_unknown_result(verified));
        self
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompletedOperation {
    pub operation_id: String,
    pub outcome: ExecutionOutcome,
}

/// A release the agent started to activate on the platform.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnverifiedActivation {
    pub operation_id: String,
    pub release: AgentRelease,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionState {
    /// The last release this agent verified. Only a strict smoke moves it.
    pub current_release: Option<AgentRelease>,
    /// The verified release before it, which a rollback returns to.
    pub previous_release: Option<AgentRelease>,
    pub current_target: Option<DeploymentTarget>,
    pub previous_target: Option<DeploymentTarget>,
    /// Set before the platform is touched, cleared by the next verification.
    /// While it is set the target may run this instead of `current_release`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unverified: Option<UnverifiedActivation>,
    /// Outcomes answered again when an operation is redelivered. Operations
    /// that only read the target are left out: running them again is harmless,
    /// and their results are the bulk of what would be rewritten here.
    pub completed_operations: Vec<CompletedOperation>,
}

#[derive(Clone)]
pub struct StateStore {
    path: PathBuf,
}

impl StateStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    pub async fn load(&self) -> Result<ExecutionState, std::io::Error> {
        match tokio::fs::read(&self.path).await {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(std::io::Error::other),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Ok(ExecutionState::default())
            }
            Err(error) => Err(error),
        }
    }

    pub async fn save(&self, state: &ExecutionState) -> Result<(), std::io::Error> {
        if let Some(parent) = self.path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let bytes = serde_json::to_vec_pretty(state).map_err(std::io::Error::other)?;
        let temporary = temporary_path(&self.path);
        tokio::fs::write(&temporary, bytes).await?;
        tokio::fs::rename(temporary, &self.path).await
    }
}

fn temporary_path(path: &Path) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|name| name.to_os_string())
        .unwrap_or_else(|| "agent-state".into());
    name.push(".tmp");
    path.with_file_name(name)
}

pub struct AgentExecutor {
    target_id: String,
    verifying_key: VerifyingKey,
    store: StateStore,
    driver: Arc<dyn Driver>,
    operation_lock: Mutex<()>,
}

impl AgentExecutor {
    pub fn new(
        target_id: String,
        verifying_key: VerifyingKey,
        store: StateStore,
        driver: Arc<dyn Driver>,
    ) -> Self {
        Self {
            target_id,
            verifying_key,
            store,
            driver,
            operation_lock: Mutex::new(()),
        }
    }

    pub async fn state(&self) -> ExecutionState {
        self.store.load().await.unwrap_or_default()
    }

    pub async fn execute(&self, operation: SignedOperation, now: i64) -> ExecutionOutcome {
        let _guard = self.operation_lock.lock().await;
        if let Err(error) = operation.verify(&self.target_id, now, &self.verifying_key) {
            return ExecutionOutcome::failed("operation_verification_failed", error.to_string());
        }
        let mut state = match self.store.load().await {
            Ok(state) => state,
            Err(error) => return ExecutionOutcome::failed("state_load_failed", error.to_string()),
        };
        if let Some(completed) = state
            .completed_operations
            .iter()
            .find(|completed| completed.operation_id == operation.operation_id)
        {
            return completed.outcome.clone();
        }

        let outcome = match &operation.payload {
            AgentOperation::Preflight(parameters) => self
                .driver
                .preflight(parameters.target_revision, &parameters.target)
                .await
                .map(ExecutionOutcome::succeeded)
                .unwrap_or_else(driver_failure),
            AgentOperation::Deploy(parameters) | AgentOperation::Upgrade(parameters) => {
                self.activate_with_rollback(
                    &mut state,
                    &operation.operation_id,
                    &parameters.release,
                    &parameters.target,
                )
                .await
            }
            AgentOperation::Rollback(_) => {
                self.rollback(&mut state, &operation.operation_id).await
            }
            AgentOperation::Backup(parameters) => self
                .driver
                .backup(&parameters.backup_id)
                .await
                .map(ExecutionOutcome::succeeded)
                .unwrap_or_else(driver_failure),
            AgentOperation::Restore(parameters) => {
                // The switch recreates the server: on the verified release,
                // not whatever the platform's config files still name.
                let active = state
                    .current_release
                    .as_ref()
                    .zip(state.current_target.as_ref())
                    .map(|(release, target)| ActiveRelease { release, target });
                self.driver
                    .restore(
                        &parameters.recovery_point_id,
                        &parameters.destination_volume_id,
                        parameters.source,
                        active,
                    )
                    .await
                    .map(ExecutionOutcome::succeeded)
                    .unwrap_or_else(driver_failure)
            }
            AgentOperation::RotateKey(parameters) => self
                .driver
                .rotate_key(&parameters.key_version)
                .await
                .map(ExecutionOutcome::succeeded)
                .unwrap_or_else(driver_failure),
            AgentOperation::CollectStatus(parameters) => self
                .driver
                .collect_status(parameters.include_runtime_usage)
                .await
                .map(ExecutionOutcome::succeeded)
                .unwrap_or_else(driver_failure),
            AgentOperation::CollectLogs(parameters) => self
                .driver
                .collect_logs(parameters.after.as_ref(), parameters.limit)
                .await
                .map(ExecutionOutcome::succeeded)
                .unwrap_or_else(driver_failure),
        };

        if operation.payload.kind().is_read_only() {
            return outcome;
        }
        state.completed_operations.push(CompletedOperation {
            operation_id: operation.operation_id,
            outcome: outcome.clone(),
        });
        if state.completed_operations.len() > MAX_COMPLETED_OPERATIONS {
            let overflow = state.completed_operations.len() - MAX_COMPLETED_OPERATIONS;
            state.completed_operations.drain(0..overflow);
        }
        if let Err(error) = self.store.save(&state).await {
            // What happened on the target happened; only the record of it is
            // missing, and the state on disk still names this activation as
            // unverified.
            let unsaved = format!("the agent could not save its state: {error}");
            return ExecutionOutcome {
                error_code: outcome.error_code.or(Some("state_save_failed".into())),
                error_message: Some(match outcome.error_message {
                    Some(message) => format!("{message}; {unsaved}"),
                    None => unsaved,
                }),
                ..outcome
            };
        }
        outcome
    }

    /// Activate `release` and verify it.
    async fn activate(
        &self,
        release: &AgentRelease,
        target: &DeploymentTarget,
    ) -> Result<Value, DriverError> {
        self.driver.activate_release(release, target).await?;
        self.driver.strict_smoke(release).await
    }

    async fn activate_with_rollback(
        &self,
        state: &mut ExecutionState,
        operation_id: &str,
        release: &AgentRelease,
        target: &DeploymentTarget,
    ) -> ExecutionOutcome {
        if let Some(refused) = refused_release(release) {
            return refused;
        }
        if target.metadata.id != self.target_id {
            return ExecutionOutcome::failed(
                "deployment_target_mismatch",
                "operation DeploymentTarget does not match the enrolled target",
            );
        }
        if let Err(error) = self.driver.check_target(target) {
            return ExecutionOutcome::failed("deployment_target_refused", error.to_string());
        }
        state.unverified = Some(UnverifiedActivation {
            operation_id: operation_id.to_owned(),
            release: release.clone(),
        });
        if let Err(error) = self.store.save(state).await {
            return ExecutionOutcome::failed("state_save_failed", error.to_string());
        }

        let primary_error = match self.activate(release, target).await {
            Ok(smoke) => {
                state.previous_release = state.current_release.replace(release.clone());
                state.previous_target = state.current_target.replace(target.clone());
                state.unverified = None;
                return ExecutionOutcome::succeeded(json!({
                    "release": release,
                    "strictSmoke": smoke,
                }));
            }
            Err(error) => error,
        };
        let Some(previous) = state.current_release.clone() else {
            return driver_failure(primary_error).running_release_unknown(None);
        };
        let Some(previous_target) = state.current_target.clone() else {
            return ExecutionOutcome::failed(
                "previous_target_unavailable",
                format!(
                    "release failed: {primary_error}; the previous release has no persisted DeploymentTarget to return to"
                ),
            )
            .running_release_unknown(Some(&previous));
        };
        match self.activate(&previous, &previous_target).await {
            Ok(smoke) => {
                state.unverified = None;
                ExecutionOutcome {
                    state: OperationState::RolledBack,
                    result: Some(json!({
                        "restoredRelease": previous,
                        "strictSmoke": smoke,
                    })),
                    error_code: Some("release_verification_failed".into()),
                    error_message: Some(primary_error.to_string()),
                }
            }
            Err(rollback_error) => ExecutionOutcome {
                state: OperationState::RollbackFailed,
                result: None,
                error_code: Some("automatic_rollback_failed".into()),
                error_message: Some(format!(
                    "release failed: {primary_error}; rollback failed: {rollback_error}"
                )),
            }
            .running_release_unknown(Some(&previous)),
        }
    }

    /// Return to the release before the current one. After another operation's
    /// activation that was neither verified nor undone, that is the last
    /// verified release itself: the target may be running the other one. A
    /// marker of this same operation only means that it was interrupted.
    async fn rollback(&self, state: &mut ExecutionState, operation_id: &str) -> ExecutionOutcome {
        let verified = state
            .current_release
            .clone()
            .zip(state.current_target.clone());
        let undo_unverified = verified.is_some()
            && state
                .unverified
                .as_ref()
                .is_some_and(|unverified| unverified.operation_id != operation_id);
        let (release, target) = if undo_unverified {
            (state.current_release.clone(), state.current_target.clone())
        } else {
            (
                state.previous_release.clone(),
                state.previous_target.clone(),
            )
        };
        let Some(release) = release else {
            return ExecutionOutcome::failed(
                "previous_release_unavailable",
                "no persisted previous release is available for rollback",
            );
        };
        let Some(target) = target else {
            return ExecutionOutcome::failed(
                "previous_target_unavailable",
                "no persisted previous DeploymentTarget is available for rollback",
            );
        };
        if let Some(refused) = refused_release(&release) {
            return refused;
        }
        if let Err(error) = self.driver.check_target(&target) {
            return ExecutionOutcome::failed("deployment_target_refused", error.to_string());
        }
        if !undo_unverified {
            state.unverified = Some(UnverifiedActivation {
                operation_id: operation_id.to_owned(),
                release: release.clone(),
            });
            if let Err(error) = self.store.save(state).await {
                return ExecutionOutcome::failed("state_save_failed", error.to_string());
            }
        }
        let primary_error = match self.activate(&release, &target).await {
            Ok(smoke) => {
                if !undo_unverified {
                    state.previous_release = state.current_release.replace(release.clone());
                    state.previous_target = state.current_target.replace(target);
                }
                state.unverified = None;
                return ExecutionOutcome::succeeded(json!({
                    "release": release,
                    "strictSmoke": smoke,
                }));
            }
            Err(error) => error,
        };
        let recovery = match &verified {
            Some((current, current_target)) if !undo_unverified => {
                self.activate(current, current_target).await.map(|_| ())
            }
            Some(_) => Err(DriverError::Readiness(
                "the last verified release is the one that failed".into(),
            )),
            None => Err(DriverError::Readiness(
                "current release is unavailable for rollback recovery".into(),
            )),
        };
        match recovery {
            Ok(()) => {
                state.unverified = None;
                ExecutionOutcome {
                    state: OperationState::RollbackFailed,
                    result: None,
                    error_code: Some("manual_rollback_failed".into()),
                    error_message: Some(format!(
                        "rollback target failed verification and the current release was restored: {primary_error}"
                    )),
                }
            }
            Err(recovery_error) => ExecutionOutcome {
                state: OperationState::RollbackFailed,
                result: None,
                error_code: Some("manual_rollback_recovery_failed".into()),
                error_message: Some(format!(
                    "rollback failed: {primary_error}; restoring the current release failed: {recovery_error}"
                )),
            }
            .running_release_unknown(state.current_release.as_ref()),
        }
    }
}

/// Why a release may not run here at all, before anything is touched.
fn refused_release(release: &AgentRelease) -> Option<ExecutionOutcome> {
    if !release.has_immutable_images() {
        return Some(ExecutionOutcome::failed(
            "mutable_release_image",
            "production operations require sha256 image digests",
        ));
    }
    release
        .agent_bundle_problem()
        .map(|problem| ExecutionOutcome::failed("invalid_release_bundles", problem))
}

fn driver_failure(error: DriverError) -> ExecutionOutcome {
    let message = error.to_string();
    match error {
        DriverError::Reverted(_) => ExecutionOutcome {
            state: OperationState::RolledBack,
            ..ExecutionOutcome::failed("switch_reverted", message)
        },
        DriverError::RevertFailed(_) => ExecutionOutcome {
            state: OperationState::RollbackFailed,
            ..ExecutionOutcome::failed("switch_revert_failed", message)
        },
        DriverError::Incomplete { completed, .. } => ExecutionOutcome {
            result: Some(completed),
            ..ExecutionOutcome::failed("platform_operation_incomplete", message)
        },
        DriverError::TimedOut(_) => ExecutionOutcome::failed("platform_command_timed_out", message),
        DriverError::Command(_) | DriverError::Readiness(_) | DriverError::Configuration(_) => {
            ExecutionOutcome::failed("platform_operation_failed", message)
        }
    }
}
