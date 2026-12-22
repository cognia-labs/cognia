//! The operator's configuration, from the environment Compose sets.

use std::path::PathBuf;

/// Where `cognia-server` connects.
pub const SOCKET_ENV: &str = "COGNIA_MEMBER_VOLUMES_SOCKET";
/// Where volumes live. The path must be the same inside this service and on
/// the Host, because the Docker daemon mounts what this service reports.
pub const DIR_ENV: &str = "COGNIA_MEMBER_VOLUMES_DIR";
/// The uids allowed to connect.
pub const ALLOWED_UIDS_ENV: &str = "COGNIA_MEMBER_VOLUMES_ALLOWED_UIDS";
/// The size of a new volume.
pub const SIZE_ENV: &str = "COGNIA_MEMBER_VOLUME_SIZE_MIB";
/// Disk the Host keeps free after a new volume took its space.
pub const RESERVE_ENV: &str = "COGNIA_MEMBER_VOLUMES_RESERVE_MIB";
/// The desktop user that owns the files (`cua` in the desktop image).
pub const OWNER_UID_ENV: &str = "COGNIA_MEMBER_VOLUME_OWNER_UID";
/// `rekey` only: a file holding the new master key.
pub const NEW_MASTER_KEY_FILE_ENV: &str = "COGNIA_MEMBER_VOLUMES_NEW_MASTER_KEY_FILE";

/// LUKS2 needs 16 MiB for its header; ext4 needs room for its journal.
pub const MIN_SIZE_MIB: u64 = 64;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub socket: PathBuf,
    pub dir: PathBuf,
    pub allowed_uids: Vec<u32>,
    pub size_mib: u64,
    pub reserve_mib: u64,
    pub owner_uid: u32,
}

impl Config {
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let set = |key: &str| {
            lookup(key)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        };
        let number = |key: &str, default: u64| match set(key) {
            Some(raw) => raw
                .parse::<u64>()
                .map_err(|e| format!("invalid {key}={raw:?}: {e}")),
            None => Ok(default),
        };
        let path = |key: &str, default: &str| {
            let raw = set(key).unwrap_or_else(|| default.to_string());
            let path = PathBuf::from(&raw);
            // The kernel lists mount points with whitespace escaped, and this
            // service compares them as they are.
            if !path.is_absolute() || raw.contains(|c: char| c.is_whitespace() || c == '\\') {
                return Err(format!(
                    "{key}={raw:?} must be an absolute path without spaces"
                ));
            }
            Ok(path)
        };
        let uids = set(ALLOWED_UIDS_ENV)
            .ok_or_else(|| format!("{ALLOWED_UIDS_ENV} is required: name cognia-server's uid"))?;
        let size_mib = number(SIZE_ENV, 10_240)?;
        if size_mib < MIN_SIZE_MIB {
            return Err(format!("{SIZE_ENV} must be at least {MIN_SIZE_MIB}"));
        }
        let owner_uid = u32::try_from(number(OWNER_UID_ENV, 1000)?)
            .map_err(|_| format!("{OWNER_UID_ENV} is not a uid"))?;
        Ok(Self {
            socket: path(SOCKET_ENV, "/run/cognia-member-volumes/service.sock")?,
            dir: path(DIR_ENV, "/var/lib/cognia-member-volumes")?,
            allowed_uids: cognia_host_service::local_socket::parse_uids(&uids)
                .map_err(|e| format!("{ALLOWED_UIDS_ENV}: {e}"))?,
            size_mib,
            reserve_mib: number(RESERVE_ENV, 10_240)?,
            owner_uid,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(pairs: &[(&str, &str)]) -> Result<Config, String> {
        Config::from_lookup(|key| {
            pairs
                .iter()
                .find(|(name, _)| *name == key)
                .map(|(_, value)| value.to_string())
        })
    }

    #[test]
    fn only_the_caller_has_to_be_named() {
        let config = read(&[(ALLOWED_UIDS_ENV, "10001")]).unwrap();
        assert_eq!(config.allowed_uids, [10001]);
        assert_eq!(config.size_mib, 10_240);
        assert_eq!(config.owner_uid, 1000);
        assert!(read(&[]).unwrap_err().contains(ALLOWED_UIDS_ENV));
    }

    #[test]
    fn unusable_values_are_refused() {
        for (key, value) in [
            (SIZE_ENV, "63"),
            (SIZE_ENV, "ten"),
            (DIR_ENV, "relative"),
            (DIR_ENV, "/with space"),
            (OWNER_UID_ENV, "4294967296"),
        ] {
            let error = read(&[(ALLOWED_UIDS_ENV, "1"), (key, value)]).unwrap_err();
            assert!(error.contains(key), "{error}");
        }
    }
}
