// Remote folders in the trust file: the lightweight SSH workspace (ADR-0082
// D1.2, amended by ADR-0235).
//
// A folder on a machine reached over SSH has no real path here, so it never
// goes through `canonical_path`. Its key names the SSH profile it is reached
// through, the host keys that server presented, and the folder's normalized
// POSIX path:
//
//   ssh-remote://<profile>/<fingerprints>/<path below />
//
// `<profile>` and `<fingerprints>` are percent-encoded (`%` and `/`), and
// `<fingerprints>` is the sorted, comma-joined set of the server's pinned
// host-key fingerprints. A changed host key therefore spells a different key,
// and the grant made under the old one no longer covers the folder: the person
// is asked again. An entry covers a folder reached through the same profile
// and the same keys, at the entry's path or below it.
//
// Entries are stored in the file's `remotes` list, apart from `folders`, so a
// reader that only knows local paths never resolves one against its working
// directory as a relative path.

/// The prefix every remote key starts with.
pub const SCHEME: &str = "ssh-remote://";

/// One remote folder, parsed and normalized.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteKey {
    pub profile: String,
    pub fingerprints: String,
    /// Absolute and normalized: `/`, or `/a/b` with no trailing slash.
    pub root: String,
}

impl RemoteKey {
    /// `None` when `text` is not a remote key at all; `Some(Err)` when it
    /// uses the scheme but cannot be read, which restricts the folder.
    pub fn parse(text: &str) -> Option<Result<RemoteKey, String>> {
        let rest = text.strip_prefix(SCHEME)?;
        Some(parse_rest(rest))
    }

    /// The key as stored and as every status reports it.
    pub fn spelling(&self) -> String {
        let below = self.root.trim_start_matches('/');
        format!(
            "{SCHEME}{}/{}/{below}",
            encode(&self.profile),
            encode(&self.fingerprints)
        )
    }

    /// Whether this entry covers `other`: same profile, same host keys, and
    /// `other` is this folder or below it.
    pub fn covers(&self, other: &RemoteKey) -> bool {
        if self.profile != other.profile || self.fingerprints != other.fingerprints {
            return false;
        }
        self.root == "/"
            || other.root == self.root
            || other
                .root
                .strip_prefix(&self.root)
                .is_some_and(|tail| tail.starts_with('/'))
    }
}

fn parse_rest(rest: &str) -> Result<RemoteKey, String> {
    let (profile, rest) = rest
        .split_once('/')
        .ok_or_else(|| "a remote workspace key names no host keys".to_string())?;
    let (fingerprints, below) = rest
        .split_once('/')
        .ok_or_else(|| "a remote workspace key names no folder".to_string())?;
    let profile = decode(profile)?;
    let fingerprints = decode(fingerprints)?;
    if profile.trim().is_empty() {
        return Err("a remote workspace key names no SSH profile".into());
    }
    if fingerprints.trim().is_empty() {
        return Err("a remote workspace key names no host keys".into());
    }
    if profile.chars().chain(fingerprints.chars()).any(char::is_control) {
        return Err("a remote workspace key carries a control character".into());
    }
    Ok(RemoteKey {
        profile,
        fingerprints,
        root: normalize_root(below)?,
    })
}

/// `below` is the path under `/`. Empty and `.` segments fold away; a `..`
/// segment is refused rather than resolved, because a key is built from a path
/// the remote machine already resolved and a `..` in one means it was not.
fn normalize_root(below: &str) -> Result<String, String> {
    let mut parts: Vec<&str> = Vec::new();
    for segment in below.split('/') {
        match segment {
            "" | "." => {}
            ".." => return Err("a remote workspace path may not contain `..`".into()),
            other if other.chars().any(char::is_control) => {
                return Err("a remote workspace path carries a control character".into())
            }
            other => parts.push(other),
        }
    }
    Ok(format!("/{}", parts.join("/")))
}

fn encode(component: &str) -> String {
    component.replace('%', "%25").replace('/', "%2F")
}

fn decode(component: &str) -> Result<String, String> {
    let mut out = String::with_capacity(component.len());
    let mut rest = component;
    while let Some(at) = rest.find('%') {
        out.push_str(&rest[..at]);
        let code = rest.get(at + 1..at + 3);
        match code {
            Some("25") => out.push('%'),
            Some(c) if c.eq_ignore_ascii_case("2f") => out.push('/'),
            _ => return Err("a remote workspace key has a malformed escape".into()),
        }
        rest = &rest[at + 3..];
    }
    out.push_str(rest);
    Ok(out)
}

/// The stored entries that cover `key`, as stored, in file order.
pub fn covering(entries: &[String], key: &RemoteKey) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for stored in entries {
        let Some(Ok(entry)) = RemoteKey::parse(stored) else {
            continue;
        };
        if entry.covers(key) && !out.contains(stored) {
            out.push(stored.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(profile: &str, fingerprints: &str, root: &str) -> RemoteKey {
        RemoteKey {
            profile: profile.into(),
            fingerprints: fingerprints.into(),
            root: root.into(),
        }
    }

    #[test]
    fn a_local_path_is_not_a_remote_key() {
        assert_eq!(RemoteKey::parse("/srv/app"), None);
        assert_eq!(RemoteKey::parse("ssh-remote:/srv"), None);
        assert_eq!(RemoteKey::parse("C:\\work"), None);
    }

    #[test]
    fn a_key_round_trips_through_its_spelling() {
        let original = key("ssh-1", "SHA256:ab/c+d=,SHA256:x%y", "/srv/app");
        let spelled = original.spelling();
        assert_eq!(
            spelled,
            "ssh-remote://ssh-1/SHA256:ab%2Fc+d=,SHA256:x%25y/srv/app"
        );
        assert_eq!(RemoteKey::parse(&spelled), Some(Ok(original)));
        assert_eq!(
            RemoteKey::parse(&key("p", "f", "/").spelling()),
            Some(Ok(key("p", "f", "/")))
        );
    }

    #[test]
    fn the_folder_path_is_normalized_and_parent_segments_are_refused() {
        assert_eq!(
            RemoteKey::parse("ssh-remote://p/f//srv/./app/"),
            Some(Ok(key("p", "f", "/srv/app")))
        );
        assert!(matches!(
            RemoteKey::parse("ssh-remote://p/f/srv/../etc"),
            Some(Err(_))
        ));
    }

    #[test]
    fn a_malformed_key_is_an_error_not_a_local_path() {
        for text in [
            "ssh-remote://",
            "ssh-remote://p",
            "ssh-remote://p/f",
            "ssh-remote:///f/srv",
            "ssh-remote://p//srv",
            "ssh-remote://p%zz/f/srv",
            "ssh-remote://p/f\u{7}/srv",
        ] {
            assert!(matches!(RemoteKey::parse(text), Some(Err(_))), "{text}");
        }
    }

    #[test]
    fn a_grant_covers_its_folder_and_everything_below_it_only() {
        let grant = key("p", "f", "/srv/app");
        assert!(grant.covers(&key("p", "f", "/srv/app")));
        assert!(grant.covers(&key("p", "f", "/srv/app/src/lib")));
        assert!(!grant.covers(&key("p", "f", "/srv/application")));
        assert!(!grant.covers(&key("p", "f", "/srv")));
        assert!(key("p", "f", "/").covers(&key("p", "f", "/etc")));
    }

    #[test]
    fn another_profile_or_a_changed_host_key_is_not_covered() {
        let grant = key("p", "SHA256:old", "/srv/app");
        assert!(!grant.covers(&key("q", "SHA256:old", "/srv/app")));
        assert!(!grant.covers(&key("p", "SHA256:new", "/srv/app")));
        assert!(!grant.covers(&key("p", "SHA256:new,SHA256:old", "/srv/app")));
    }

    #[test]
    fn covering_skips_unreadable_entries_and_duplicates() {
        let good = key("p", "f", "/srv").spelling();
        let entries = vec![
            "ssh-remote://broken".to_string(),
            good.clone(),
            good.clone(),
            "/a/local/path".to_string(),
        ];
        assert_eq!(covering(&entries, &key("p", "f", "/srv/app")), vec![good]);
    }
}
