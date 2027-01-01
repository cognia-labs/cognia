use crate::{AgentConfig, AgentExecutor};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use cognia_deployment::agent_protocol::{
    AgentHeartbeat, AgentHello, AgentToControllerMessage, AgentTransition,
    ControllerToAgentMessage, AGENT_PROTOCOL_VERSION,
};
use futures_util::{SinkExt, StreamExt};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::{ClientConfig, RootCertStore};
use std::fs::File;
use std::io::BufReader;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async_tls_with_config, Connector};
use tracing::{info, warn};

pub struct AgentRuntime {
    config: AgentConfig,
    executor: Arc<AgentExecutor>,
    certificate_expires_at: AtomicI64,
}

impl AgentRuntime {
    pub fn new(config: AgentConfig, executor: Arc<AgentExecutor>) -> Self {
        let certificate_expires_at = AtomicI64::new(config.certificate_expires_at);
        Self {
            config,
            executor,
            certificate_expires_at,
        }
    }

    pub async fn run(&self) -> anyhow::Result<()> {
        let mut retry = Duration::from_secs(1);
        loop {
            match self.run_connection().await {
                Ok(()) => retry = Duration::from_secs(1),
                Err(error) => warn!(%error, "deploy agent connection ended"),
            }
            tokio::time::sleep(retry).await;
            retry = (retry * 2).min(Duration::from_secs(30));
        }
    }

    async fn run_connection(&self) -> anyhow::Result<()> {
        let connector = Connector::Rustls(Arc::new(load_tls_config(&self.config.tls)?));
        let (socket, _) = connect_async_tls_with_config(
            self.config.controller_url.as_str(),
            None,
            false,
            Some(connector),
        )
        .await?;
        info!(target_id = %self.config.target_id, "deploy agent connected");
        let (mut writer, mut reader) = socket.split();
        let hello = AgentToControllerMessage::Hello(AgentHello {
            api_version: AGENT_PROTOCOL_VERSION.into(),
            agent_id: self.config.agent_id.clone(),
            target_id: self.config.target_id.clone(),
            topology: self.config.topology(),
            agent_version: env!("CARGO_PKG_VERSION").into(),
            certificate_expires_at: self.certificate_expires_at.load(Ordering::Acquire),
        });
        writer
            .send(Message::Text(serde_json::to_string(&hello)?.into()))
            .await?;

        let public_url = match &self.config.platform {
            crate::PlatformConfig::Compose(config) => &config.public_url,
            crate::PlatformConfig::Kubernetes(config) => &config.public_url,
        };
        let client = crate::driver::smoke_client()?;
        let period = Duration::from_secs(20);
        let mut heartbeat = tokio::time::interval(period);
        // Poll the workload independently. A slow /readyz must not delay agent
        // heartbeats, including while a long-running restore is in flight.
        let probes =
            futures_util::stream::unfold(tokio::time::interval(period), |mut timer| async {
                timer.tick().await;
                let ready = matches!(
                    tokio::time::timeout(
                        Duration::from_secs(5),
                        crate::driver::http_ready_smoke(&client, public_url)
                    )
                    .await,
                    Ok(Ok(_))
                );
                Some((ready, timer))
            });
        tokio::pin!(probes);
        let mut operations = futures_util::stream::FuturesUnordered::new();
        // Named in every heartbeat while it runs: that is what keeps its lease.
        let mut running: Option<String> = None;
        loop {
            let report = tokio::select! {
                _ = heartbeat.tick() => AgentToControllerMessage::Heartbeat(AgentHeartbeat {
                    operation_id: running.clone(),
                    observed_at: now_unix_seconds(),
                }),
                Some(ready) = probes.next() => AgentToControllerMessage::Readiness(ready),
                Some(transition) = operations.next(), if !operations.is_empty() => {
                    running = None;
                    transition
                }
                message = reader.next(), if operations.is_empty() => {
                    let Some(message) = message else { anyhow::bail!("controller closed connection") };
                    let message = message?;
                    if message.is_ping() {
                        writer.send(Message::Pong(message.into_data())).await?;
                        continue;
                    }
                    let Message::Text(text) = message else { continue };
                    let message: ControllerToAgentMessage = serde_json::from_str(&text)?;
                    match message {
                        ControllerToAgentMessage::Operation(operation) => {
                            running = Some(operation.operation_id.clone());
                            operations.push(async move {
                                let operation_id = operation.operation_id.clone();
                                let outcome = self.executor.execute(*operation, now_unix_seconds()).await;
                                AgentToControllerMessage::Transition(AgentTransition {
                                    operation_id,
                                    state: outcome.state,
                                    result: outcome.result,
                                    error_code: outcome.error_code,
                                    error_message: outcome.error_message,
                                })
                            });
                        }
                        ControllerToAgentMessage::Ping { nonce } => {
                            writer.send(Message::Text(serde_json::json!({ "type": "pong", "nonce": nonce }).to_string().into())).await?;
                        }
                        ControllerToAgentMessage::RotateCertificate(request) => {
                            let expires_at = self.rotate_certificate(request.enrollment_nonce).await?;
                            self.certificate_expires_at.store(expires_at, Ordering::Release);
                            anyhow::bail!("certificate rotated; reconnecting with the renewed identity")
                        }
                    }
                    continue;
                }
            };
            if let Err(error) = writer
                .send(Message::Text(serde_json::to_string(&report)?.into()))
                .await
            {
                // A failed heartbeat must not cancel a partially applied operation.
                // Finish persisting its outcome before reconnecting for redelivery.
                let _ = operations.next().await;
                return Err(error.into());
            }
        }
    }

    async fn rotate_certificate(&self, token: String) -> anyhow::Result<i64> {
        let mut controller_url = self.config.controller_url.clone();
        let enrollment_scheme = match controller_url.scheme() {
            "wss" => "https",
            "ws" => "http",
            scheme => scheme,
        }
        .to_owned();
        controller_url
            .set_scheme(&enrollment_scheme)
            .map_err(|_| anyhow::anyhow!("controller URL has an unsupported scheme"))?;
        let output_directory = self
            .config
            .tls
            .certificate_file
            .parent()
            .ok_or_else(|| anyhow::anyhow!("certificate file has no parent directory"))?
            .to_path_buf();
        let result = crate::enroll::enroll(crate::enroll::EnrollmentOptions {
            controller_url,
            token,
            agent_id: self.config.agent_id.clone(),
            output_directory,
            controller_ca_file: self.config.tls.ca_file.clone(),
        })
        .await?;
        if result.target_id != self.config.target_id {
            anyhow::bail!("renewed certificate was issued for a different target");
        }
        Ok(result.certificate_expires_at)
    }
}

pub fn decode_verifying_key(encoded: &str) -> anyhow::Result<ed25519_dalek::VerifyingKey> {
    let bytes = BASE64.decode(encoded)?;
    let bytes: [u8; 32] = bytes
        .try_into()
        .map_err(|_| anyhow::anyhow!("controller signing key must contain 32 bytes"))?;
    Ok(ed25519_dalek::VerifyingKey::from_bytes(&bytes)?)
}

fn load_tls_config(config: &crate::TlsClientConfig) -> anyhow::Result<ClientConfig> {
    let certs = read_certificates(&config.certificate_file)?;
    let key = read_private_key(&config.private_key_file)?;
    let mut roots = RootCertStore::empty();
    if let Some(ca_file) = &config.ca_file {
        for certificate in read_certificates(ca_file)? {
            roots.add(certificate)?;
        }
    } else {
        let native = rustls_native_certs::load_native_certs();
        for certificate in native.certs {
            roots.add(certificate)?;
        }
    }
    Ok(ClientConfig::builder()
        .with_root_certificates(roots)
        .with_client_auth_cert(certs, key)?)
}

fn read_certificates(path: &std::path::Path) -> anyhow::Result<Vec<CertificateDer<'static>>> {
    let reader = BufReader::new(File::open(path)?);
    CertificateDer::pem_reader_iter(reader)
        .collect::<Result<Vec<_>, _>>()
        .map_err(Into::into)
}

fn read_private_key(path: &std::path::Path) -> anyhow::Result<PrivateKeyDer<'static>> {
    let reader = BufReader::new(File::open(path)?);
    PrivateKeyDer::from_pem_reader(reader).map_err(Into::into)
}

fn now_unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ActiveRelease, ComposeConfig, Driver, DriverError, PlatformConfig, StateStore,
        TlsClientConfig,
    };
    use cognia_deployment::agent_protocol::{
        AgentOperation, AgentRelease, CollectStatusParameters, LogCursor, RestoreSource,
        SignedOperation,
    };
    use cognia_deployment::DeploymentTarget;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::{json, Value};
    use url::Url;

    /// Its only operation takes a while.
    struct SlowStatus;

    #[async_trait::async_trait]
    impl Driver for SlowStatus {
        fn check_target(&self, _: &DeploymentTarget) -> Result<(), DriverError> {
            unreachable!()
        }
        async fn preflight(&self, _: i64, _: &DeploymentTarget) -> Result<Value, DriverError> {
            unreachable!()
        }
        async fn activate_release(
            &self,
            _: &AgentRelease,
            _: &DeploymentTarget,
        ) -> Result<(), DriverError> {
            unreachable!()
        }
        async fn strict_smoke(&self, _: &AgentRelease) -> Result<Value, DriverError> {
            unreachable!()
        }
        async fn backup(&self, _: &str) -> Result<Value, DriverError> {
            unreachable!()
        }
        async fn restore(
            &self,
            _: &str,
            _: &str,
            _: RestoreSource,
            _: Option<ActiveRelease<'_>>,
        ) -> Result<Value, DriverError> {
            unreachable!()
        }
        async fn rotate_key(&self, _: &str) -> Result<Value, DriverError> {
            unreachable!()
        }
        async fn collect_status(&self, _: bool) -> Result<Value, DriverError> {
            tokio::time::sleep(Duration::from_secs(50)).await;
            Ok(json!({ "ok": true }))
        }
        async fn collect_logs(&self, _: Option<&LogCursor>, _: u16) -> Result<Value, DriverError> {
            unreachable!()
        }
    }

    /// The controller keeps an operation's lease only while the agent says it
    /// is running that operation, so every heartbeat of a long one names it.
    #[tokio::test(start_paused = true)]
    async fn heartbeats_name_the_operation_while_it_runs() {
        crate::ensure_crypto_provider();
        let directory = tempfile::tempdir().unwrap();
        let certified = rcgen::generate_simple_self_signed(vec!["agent".into()]).unwrap();
        let certificate_file = directory.path().join("agent.crt");
        let private_key_file = directory.path().join("agent.key");
        std::fs::write(&certificate_file, certified.cert.pem()).unwrap();
        std::fs::write(&private_key_file, certified.signing_key.serialize_pem()).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let signing_key = SigningKey::from_bytes(&[3; 32]);
        let executor = AgentExecutor::new(
            "staging".into(),
            signing_key.verifying_key(),
            StateStore::new(directory.path().join("state.json")),
            Arc::new(SlowStatus),
        );
        let runtime = AgentRuntime::new(
            AgentConfig {
                api_version: String::new(),
                agent_id: "agent-1".into(),
                target_id: "staging".into(),
                controller_url: Url::parse(&format!("ws://{}", listener.local_addr().unwrap()))
                    .unwrap(),
                controller_signing_key: String::new(),
                controller_signing_key_id: String::new(),
                certificate_expires_at: 0,
                state_file: directory.path().join("state.json"),
                tls: TlsClientConfig {
                    ca_file: Some(certificate_file.clone()),
                    certificate_file,
                    private_key_file,
                },
                platform: PlatformConfig::Compose(ComposeConfig {
                    deployment_root: directory.path().into(),
                    runtime_override_file: directory.path().join("override.json"),
                    snapshot_adapter: None,
                    public_url: Url::parse("http://127.0.0.1:1").unwrap(),
                    docker_binary: "docker".into(),
                    project_name: "cognia".into(),
                }),
            },
            Arc::new(executor),
        );
        let controller = async {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let now = now_unix_seconds();
            let mut operation = SignedOperation {
                api_version: AGENT_PROTOCOL_VERSION.into(),
                operation_id: "status-1".into(),
                target_id: "staging".into(),
                issued_at: now,
                expires_at: now + 60,
                key_id: "controller-1".into(),
                payload: AgentOperation::CollectStatus(CollectStatusParameters {
                    include_runtime_usage: false,
                }),
                signature: String::new(),
            };
            let signature = signing_key.sign(&operation.signing_bytes().unwrap());
            operation.signature = BASE64.encode(signature.to_bytes());
            let message = ControllerToAgentMessage::Operation(Box::new(operation));
            socket
                .send(Message::Text(
                    serde_json::to_string(&message).unwrap().into(),
                ))
                .await
                .unwrap();
            let (mut running, mut settled) = (0, false);
            loop {
                let Message::Text(text) = socket.next().await.unwrap().unwrap() else {
                    continue;
                };
                match serde_json::from_str(&text).unwrap() {
                    AgentToControllerMessage::Heartbeat(heartbeat) => {
                        match heartbeat.operation_id.as_deref() {
                            Some("status-1") if !settled => running += 1,
                            None if settled => return running,
                            // The one sent on connect, before the operation came.
                            None if running == 0 => {}
                            other => panic!("unexpected heartbeat for {other:?}"),
                        }
                    }
                    AgentToControllerMessage::Transition(transition) => {
                        assert_eq!(transition.operation_id, "status-1");
                        settled = true;
                    }
                    _ => {}
                }
            }
        };
        let running = tokio::select! {
            ended = runtime.run_connection() => panic!("the agent disconnected: {ended:?}"),
            running = controller => running,
        };
        // At 20 s and 40 s, and the one on connect when the operation beat it.
        assert!((2..=3).contains(&running), "{running}");
    }
}
