//! `cognia-member-volumes`: the root service behind member desktops' encrypted
//! disks (ADR-0276 §5). `cognia-member-volumes rekey` reseals every volume key
//! after the Host's master key changed.

#[cfg(target_os = "linux")]
#[tokio::main]
async fn main() -> Result<(), String> {
    linux::run().await
}

#[cfg(not(target_os = "linux"))]
fn main() -> Result<(), String> {
    Err("cognia-member-volumes needs Linux: it uses LUKS and device-mapper".into())
}

#[cfg(target_os = "linux")]
mod linux {
    use std::path::Path;
    use std::sync::Arc;

    use cognia_host_service::local_socket;
    use cognia_member_volumes::config::{Config, NEW_MASTER_KEY_FILE_ENV};
    use cognia_member_volumes::disk::SystemDisk;
    use cognia_member_volumes::service::VolumeService;
    use cognia_member_volumes::socket;
    use cognia_secrets::secret_store;
    use zeroize::Zeroizing;

    /// Held for the life of the process: a second service, or a `rekey` while
    /// this one runs, would not see its turns.
    fn lock(dir: &Path) -> Result<std::fs::File, String> {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let path = dir.join("service.lock");
        let file = std::fs::File::create(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        file.try_lock()
            .map_err(|_| format!("{} is in use by another process", dir.display()))?;
        Ok(file)
    }

    pub async fn run() -> Result<(), String> {
        tracing_subscriber::fmt()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env()
                    .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
            )
            .init();
        let config = Config::from_lookup(|key| std::env::var(key).ok())?;
        let master = secret_store::resolve_master_key_from_env()?
            .map(Zeroizing::new)
            .ok_or("no master key: set COGNIA_MASTER_KEY_FILE to the Host's master key")?;
        let _lock = lock(&config.dir)?;
        let service = Arc::new(
            VolumeService::new(config.clone(), master, Arc::new(SystemDisk))
                .map_err(|e| format!("{}: {e}", config.dir.display()))?,
        );
        match std::env::args().nth(1).as_deref() {
            None => {}
            Some("rekey") => {
                let path = std::env::var(NEW_MASTER_KEY_FILE_ENV)
                    .map_err(|_| format!("{NEW_MASTER_KEY_FILE_ENV} is required"))?;
                let raw = Zeroizing::new(
                    std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?,
                );
                let new = Zeroizing::new(secret_store::parse_master_key(&raw)?);
                let changed = service
                    .rekey(&new)
                    .map_err(|e| format!("{}: {}", e.code, e.reason))?;
                tracing::info!(changed, "volume keys resealed");
                return Ok(());
            }
            Some(other) => return Err(format!("unknown command {other:?}; the only one is rekey")),
        }
        let starting = service.clone();
        tokio::task::spawn_blocking(move || starting.reconcile())
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("{}: {}", e.code, e.reason))?;
        let listener = local_socket::bind(&config.socket, 0o666)?;
        tracing::info!(
            socket = %config.socket.display(),
            dir = %config.dir.display(),
            allowed_uids = ?config.allowed_uids,
            size_mib = config.size_mib,
            "listening"
        );
        socket::serve(listener, config.allowed_uids, service).await
    }

    #[cfg(test)]
    mod tests {
        use super::lock;

        /// Two services on one directory would each hand out the same disk.
        #[test]
        fn one_process_at_a_time_holds_the_disks() {
            let dir = tempfile::tempdir().unwrap();
            let held = lock(dir.path()).unwrap();
            assert!(lock(dir.path()).unwrap_err().contains("in use"));
            drop(held);
            lock(dir.path()).unwrap();
        }
    }
}
