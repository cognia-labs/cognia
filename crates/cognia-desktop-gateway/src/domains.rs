//! The domains an organization allows its desktops to reach.

use std::io::{self, Write};
use std::net::IpAddr;
use std::path::{Path, PathBuf};

use cognia_net::egress::is_valid_hostname;
use serde::{Deserialize, Serialize};

pub const MAX_DOMAINS: usize = 256;

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AllowedDomains {
    /// Rises with every change, so a late message cannot restore an older list.
    pub revision: u64,
    pub domains: Vec<String>,
}

/// `example.com`, or `*.example.com` for the names below it. An address or a
/// name without a dot is refused: on this network those are the Host's own
/// containers, not the internet.
pub fn normalize(raw: &str) -> Result<String, String> {
    let domain = raw.trim().to_ascii_lowercase();
    let name = domain.strip_prefix("*.").unwrap_or(&domain);
    if name.parse::<IpAddr>().is_ok()
        || !is_valid_hostname(name)
        || name.ends_with('.')
        || !name.contains('.')
        || name.ends_with(".localhost")
    {
        return Err(format!("{raw:?} is not a domain that can be allowed"));
    }
    Ok(domain)
}

impl AllowedDomains {
    /// Check the names and put the list in one order.
    pub fn checked(revision: u64, domains: &[String]) -> Result<Self, String> {
        let mut domains = domains
            .iter()
            .map(|domain| normalize(domain))
            .collect::<Result<Vec<_>, _>>()?;
        domains.sort();
        domains.dedup();
        if domains.len() > MAX_DOMAINS {
            return Err(format!("at most {MAX_DOMAINS} domains may be allowed"));
        }
        Ok(Self { revision, domains })
    }

    /// Whether moving to `next` takes a domain away.
    pub fn withdraws(&self, next: &Self) -> bool {
        self.domains
            .iter()
            .any(|domain| !next.domains.contains(domain))
    }
}

pub struct DomainStore {
    path: PathBuf,
}

impl DomainStore {
    pub fn new(state_dir: &Path) -> Self {
        Self {
            path: state_dir.join("domains.json"),
        }
    }

    /// Absent means none are allowed. An unreadable list stops the gateway
    /// instead: silently falling back to none would hide the damage.
    pub fn load(&self) -> io::Result<AllowedDomains> {
        match std::fs::read(&self.path) {
            Ok(bytes) => {
                let stored: AllowedDomains =
                    serde_json::from_slice(&bytes).map_err(io::Error::other)?;
                AllowedDomains::checked(stored.revision, &stored.domains).map_err(io::Error::other)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(AllowedDomains::default()),
            Err(error) => Err(error),
        }
    }

    pub fn save(&self, domains: &AllowedDomains) -> io::Result<()> {
        let staged = self.path.with_extension("staged");
        let mut file = std::fs::File::create(&staged)?;
        file.write_all(&serde_json::to_vec(domains).map_err(io::Error::other)?)?;
        file.sync_all()?;
        std::fs::rename(&staged, &self.path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_public_looking_name_can_be_allowed() {
        assert_eq!(normalize(" Example.COM ").unwrap(), "example.com");
        assert_eq!(normalize("*.example.com").unwrap(), "*.example.com");
        for raw in [
            "",
            "*",
            "*.com",
            "postgres",
            "localhost",
            "a.localhost",
            "10.0.0.1",
            "8.8.8.8",
            "::1",
            "*.10.0.0.1",
            "example.com.",
            "example.com:443",
            "https://example.com",
            "a.*.com",
            "*.*.example.com",
            "ex ample.com",
        ] {
            assert!(normalize(raw).is_err(), "{raw}");
        }
    }

    #[test]
    fn a_list_is_ordered_bounded_and_survives() {
        let dir = tempfile::tempdir().unwrap();
        let store = DomainStore::new(dir.path());
        assert_eq!(store.load().unwrap(), AllowedDomains::default());
        let names = ["b.test", "a.test", "B.test"].map(String::from);
        let list = AllowedDomains::checked(3, &names).unwrap();
        assert_eq!(list.domains, ["a.test", "b.test"]);
        store.save(&list).unwrap();
        assert_eq!(store.load().unwrap(), list);
        let many: Vec<_> = (0..=MAX_DOMAINS).map(|n| format!("d{n}.test")).collect();
        assert!(AllowedDomains::checked(1, &many).is_err());
        std::fs::write(dir.path().join("domains.json"), b"{").unwrap();
        assert!(store.load().is_err());
    }

    #[test]
    fn only_a_removal_withdraws() {
        let list = |names: &[&str]| {
            AllowedDomains::checked(1, &names.iter().map(|n| n.to_string()).collect::<Vec<_>>())
                .unwrap()
        };
        assert!(!list(&["a.test"]).withdraws(&list(&["a.test", "b.test"])));
        assert!(list(&["a.test", "b.test"]).withdraws(&list(&["a.test"])));
    }
}
