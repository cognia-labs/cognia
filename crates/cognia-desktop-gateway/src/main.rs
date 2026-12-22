//! `cognia-desktop-gateway`: the one neighbour of every member desktop
//! (ADR-0276 §6).

#[cfg(unix)]
#[tokio::main]
async fn main() -> Result<(), String> {
    use std::sync::Arc;

    use cognia_desktop_gateway::config::{self, Config};
    use cognia_desktop_gateway::control::{self, Control};
    use cognia_desktop_gateway::domains::DomainStore;
    use cognia_desktop_gateway::ledger::Ledger;
    use cognia_desktop_gateway::outbound::{self, Allowance};
    use cognia_host_service::local_socket;

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();
    config::refuse_forwarding(std::fs::read_to_string(config::IP_FORWARD).ok().as_deref())?;
    let config = Config::from_lookup(|key| std::env::var(key).ok())?;
    // An organization behind its own proxy names it with HTTPS_PROXY.
    cognia_exec_sandbox::net_proxy::install_upstream_policy(None, |key| std::env::var(key).ok())?;
    let state = |e: std::io::Error| format!("{}: {e}", config.state_dir.display());
    std::fs::create_dir_all(&config.state_dir).map_err(state)?;
    let store = DomainStore::new(&config.state_dir);
    let allowance = Arc::new(Allowance::new(store.load().map_err(state)?));
    let ledger = Arc::new(Ledger::open(&config.state_dir).map_err(state)?);
    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .map_err(|e| format!("cannot listen on {}: {e}", config.listen))?;
    let socket = local_socket::bind(&config.socket, 0o666)?;
    let domains = allowance.current();
    tracing::info!(
        listen = %config.listen,
        socket = %config.socket.display(),
        revision = domains.revision,
        domains = domains.domains.len(),
        "listening"
    );
    let control = Arc::new(Control {
        desktops: config.desktops,
        allowance: allowance.clone(),
        ledger: ledger.clone(),
        store,
        changing: Default::default(),
    });
    // Either side ending ends the process, and Compose starts it again.
    tokio::select! {
        ended = outbound::serve(listener, config.desktops, allowance, ledger) => ended,
        ended = control::serve(socket, config.allowed_uids, control) => ended,
    }
}

#[cfg(not(unix))]
fn main() -> Result<(), String> {
    Err("cognia-desktop-gateway needs Unix sockets".into())
}
