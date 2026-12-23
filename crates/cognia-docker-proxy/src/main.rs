//! `cognia-docker-proxy`: the always-on host's only door to the Docker daemon
//! (ADR-0224), for the sandbox pool and, in instances of their own, for the
//! host-updates agent (ADR-0265) and member desktops (ADR-0276). Configuration is in
//! [`cognia_docker_proxy::config`].

use cognia_docker_proxy::config::{Listen, ProxyConfig};
use cognia_docker_proxy::proxy::Proxy;
use cognia_docker_proxy::Role;
use cognia_host_service::local_socket;
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> Result<(), String> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();
    let config = ProxyConfig::from_lookup(|key| std::env::var(key).ok())?;
    let proxy = Proxy::with_max_concurrent(
        config.role.clone(),
        config.upstream.clone(),
        config.max_concurrent,
    );
    match &config.role {
        Role::Pool(policy) => tracing::info!(
            role = "pool",
            deployment = %policy.deployment_id,
            workspaces = %policy.workspaces_volume,
            upstream = %config.upstream.display(),
            "cognia-docker-proxy starting"
        ),
        Role::ComposeService(policy) => tracing::info!(
            role = "compose-service",
            project = %policy.project,
            service = %policy.service,
            upstream = %config.upstream.display(),
            "cognia-docker-proxy starting"
        ),
        Role::Desktop(policy) => tracing::info!(
            role = "desktop",
            deployment = %policy.shape.deployment,
            image = %policy.shape.image,
            upstream = %config.upstream.display(),
            "cognia-docker-proxy starting"
        ),
    }
    match config.listen {
        Listen::Tcp(addr) => {
            let listener = TcpListener::bind(addr)
                .await
                .map_err(|e| format!("cannot listen on {addr}: {e}"))?;
            tracing::info!(%addr, "listening");
            loop {
                let (stream, _) = listener
                    .accept()
                    .await
                    .map_err(|e| format!("accept failed: {e}"))?;
                let proxy = proxy.clone();
                tokio::spawn(async move {
                    if let Err(error) = proxy.serve_connection(stream).await {
                        tracing::debug!(%error, "client connection ended");
                    }
                });
            }
        }
        Listen::Unix(path) => {
            let listener = local_socket::bind(&path, config.socket_mode)?;
            let allowed_uids = std::sync::Arc::new(config.allowed_uids.clone());
            tracing::info!(
                path = %path.display(),
                allowed_uids = ?allowed_uids,
                socket_mode = format_args!("{:#o}", config.socket_mode),
                "listening"
            );
            loop {
                let (stream, _) = listener
                    .accept()
                    .await
                    .map_err(|e| format!("accept failed: {e}"))?;
                // No list disables the check, which only a single-user Host may do.
                if !allowed_uids.is_empty() {
                    if let Err(reason) = local_socket::check_peer(&stream, &allowed_uids) {
                        tracing::warn!(%reason, "rejected unauthorized Unix socket peer");
                        continue;
                    }
                }
                let proxy = proxy.clone();
                tokio::spawn(async move {
                    if let Err(error) = proxy.serve_connection(stream).await {
                        tracing::debug!(%error, "client connection ended");
                    }
                });
            }
        }
    }
}
