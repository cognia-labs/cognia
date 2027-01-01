//! Binary entrypoint for the `cognia-ops-controller` HTTP/WebSocket service.
//!
//! Parses CLI/environment configuration, initializes PostgreSQL storage, OIDC
//! verification, Ed25519 operation signing, and client certificate issuance,
//! then serves the Axum router.

use clap::Parser;
use cognia_ops_controller::{
    enforce_log_retention, router, AppState, OidcAuthenticator, OidcConfig, OperationSigner,
    PgStore, RcgenCertificateIssuer, Store,
};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tracing::info;
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
struct Args {
    #[arg(long, env = "COGNIA_OPS_LISTEN", default_value = "0.0.0.0:8080")]
    listen: SocketAddr,
    #[arg(long, env = "DATABASE_URL", conflicts_with = "database_url_file")]
    database_url: Option<String>,
    #[arg(long, env = "DATABASE_URL_FILE", conflicts_with = "database_url")]
    database_url_file: Option<PathBuf>,
    #[arg(long, env = "COGNIA_OPS_OIDC_ISSUER")]
    oidc_issuer: String,
    #[arg(long, env = "COGNIA_OPS_OIDC_AUDIENCE")]
    oidc_audience: String,
    #[arg(
        long,
        env = "COGNIA_OPS_OIDC_TENANT_CLAIM",
        default_value = "organization_id"
    )]
    oidc_tenant_claim: String,
    #[arg(long, env = "COGNIA_OPS_DATABASE_CONNECTIONS", default_value_t = 16)]
    database_connections: usize,
    #[arg(long, env = "COGNIA_OPS_AGENT_CA_CERT")]
    agent_ca_certificate: PathBuf,
    #[arg(long, env = "COGNIA_OPS_AGENT_CA_KEY")]
    agent_ca_private_key: PathBuf,
    #[arg(long, env = "COGNIA_OPS_SIGNING_KEY_FILE")]
    operation_signing_key_file: PathBuf,
    #[arg(long, env = "COGNIA_OPS_AGENT_PROXY_TOKEN_FILE")]
    agent_proxy_token_file: PathBuf,
    #[arg(
        long,
        env = "COGNIA_OPS_SIGNING_KEY_ID",
        default_value = "controller-primary"
    )]
    operation_signing_key_id: String,
    /// Days a collected server log line is kept, counted from its collection.
    /// 0 keeps them for ever.
    #[arg(
        long,
        env = "COGNIA_OPS_LOG_RETENTION_DAYS",
        default_value_t = 30,
        value_parser = clap::value_parser!(u32).range(..=36_500)
    )]
    log_retention_days: u32,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    // Installed once, before any TLS connector is built: `reqwest` resolves the
    // process-wide provider at `Client` construction.
    rustls::crypto::ring::default_provider()
        .install_default()
        .map_err(|_| anyhow::anyhow!("a rustls crypto provider was already installed"))?;

    let args = Args::parse();
    let database_url =
        read_value(args.database_url, args.database_url_file, "database URL").await?;
    let store = Arc::new(PgStore::connect(&database_url, args.database_connections).await?);
    let auth = Arc::new(OidcAuthenticator::new(OidcConfig {
        issuer: args.oidc_issuer,
        audience: args.oidc_audience,
        tenant_claim: args.oidc_tenant_claim,
        jwks_ttl: Duration::from_secs(600),
    })?);
    let ca_certificate_pem = tokio::fs::read_to_string(args.agent_ca_certificate).await?;
    let ca_private_key_pem = tokio::fs::read_to_string(args.agent_ca_private_key).await?;
    let certificate_issuer = RcgenCertificateIssuer::from_pem(
        ca_certificate_pem,
        &ca_private_key_pem,
        chrono::Duration::hours(24),
    )?;
    let operation_signing_key = tokio::fs::read_to_string(args.operation_signing_key_file).await?;
    let operation_signer =
        OperationSigner::from_base64(args.operation_signing_key_id, operation_signing_key.trim())?;
    let agent_proxy_token = tokio::fs::read(args.agent_proxy_token_file).await?;
    let agent_proxy_token = trim_ascii_whitespace(&agent_proxy_token);
    if agent_proxy_token.is_empty() {
        anyhow::bail!("agent proxy authentication token is empty");
    }
    let listener = TcpListener::bind(args.listen).await?;
    info!(address = %listener.local_addr()?, "cognia ops controller listening");
    let state = AppState::new(store.clone(), auth)
        .with_certificate_issuer(certificate_issuer)
        .with_operation_signer(operation_signer)
        .with_agent_proxy_token(agent_proxy_token.to_vec());
    axum::serve(listener, router(state))
        .with_graceful_shutdown(async move {
            // One sweep per controller, independent of the number of agent connections.
            let recover = async {
                loop {
                    if let Err(error) = store.expire_leases().await {
                        tracing::warn!(%error, "settling expired operation leases failed");
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            };
            tokio::select! {
                () = shutdown_signal() => {},
                () = recover => {},
                never = enforce_log_retention(store.as_ref(), args.log_retention_days) => match never {},
            }
        })
        .await?;
    Ok(())
}

async fn read_value(
    inline: Option<String>,
    file: Option<PathBuf>,
    label: &str,
) -> anyhow::Result<String> {
    let value = match (inline, file) {
        (Some(value), None) => value,
        (None, Some(path)) => tokio::fs::read_to_string(path).await?,
        _ => anyhow::bail!("exactly one {label} source must be configured"),
    };
    let value = value.trim().to_owned();
    if value.is_empty() {
        anyhow::bail!("{label} is empty");
    }
    Ok(value)
}

fn trim_ascii_whitespace(mut value: &[u8]) -> &[u8] {
    while value.first().is_some_and(u8::is_ascii_whitespace) {
        value = &value[1..];
    }
    while value.last().is_some_and(u8::is_ascii_whitespace) {
        value = &value[..value.len() - 1];
    }
    value
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    fn log_retention(value: &[&str]) -> Result<u32, clap::Error> {
        let required = [
            "cognia-ops-controller",
            "--oidc-issuer=https://auth.example.com/oidc",
            "--oidc-audience=https://ops.example.com/api",
            "--agent-ca-certificate=ca.crt",
            "--agent-ca-private-key=ca.key",
            "--operation-signing-key-file=signing-key",
            "--agent-proxy-token-file=proxy-token",
        ];
        Args::try_parse_from(required.iter().chain(value)).map(|args| args.log_retention_days)
    }

    #[test]
    fn log_retention_is_a_number_of_days_and_refuses_anything_else() {
        assert_eq!(log_retention(&[]).unwrap(), 30);
        assert_eq!(log_retention(&["--log-retention-days=0"]).unwrap(), 0);
        assert_eq!(log_retention(&["--log-retention-days=365"]).unwrap(), 365);
        for invalid in ["", "-1", "30d", "1.5", "36501"] {
            let error = log_retention(&[&format!("--log-retention-days={invalid}")])
                .unwrap_err()
                .to_string();
            assert!(error.contains("--log-retention-days"), "{invalid}: {error}");
        }
        let command = Args::command();
        let variable = command
            .get_arguments()
            .find(|argument| argument.get_id() == "log_retention_days")
            .and_then(|argument| argument.get_env());
        assert_eq!(variable, Some("COGNIA_OPS_LOG_RETENTION_DAYS".as_ref()));
    }
}
