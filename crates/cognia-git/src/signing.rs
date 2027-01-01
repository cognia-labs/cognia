//! Who a commit is from, whether it is signed, and as whom it is pushed.
//!
//! Three different answers that are easily taken for one: the author is a name
//! anybody can write, the signature is what proves it, and the remote only
//! looks at the credentials of the push. Each is reported with the
//! configuration it comes from, and never with a secret: a helper is named, not
//! quoted, and urls lose their passwords.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use super::error::{GitError, Result};
use super::exec;
use super::operation::Tracked;
use super::read::{open_repo, validate_oid};
use super::remote::{push_target, GitPushTarget};

/// Long enough to type a passphrase into the window the agent opens.
const SIGNING_TEST_BUDGET: Duration = Duration::from_secs(90);
const VERIFY_BUDGET: Duration = Duration::from_secs(20);
const PUSH_CHECK_BUDGET: Duration = Duration::from_secs(60);

/// One effective setting and where it was set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigValue {
    /// `None` when it is set outside the repository and the caller is a device
    /// that is only let into the repository.
    pub value: Option<String>,
    /// Git's own name for the level (`system`, `global`, `local`, `worktree`,
    /// `command`), or `environment`.
    pub scope: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SigningFormat {
    Openpgp,
    Ssh,
    X509,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigningConfig {
    pub enabled: bool,
    /// Where `commit.gpgSign` is set; `None` while it is git's default.
    pub enabled_by: Option<String>,
    pub format: SigningFormat,
    /// What signs: a key id, a file name, or the type of a key that is written
    /// out in the configuration.
    pub key: Option<ConfigValue>,
    /// The key is a file, and it is not there.
    pub key_file_missing: bool,
    /// Without it git can sign with SSH but cannot tell who signed.
    pub allowed_signers: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteIdentity {
    pub name: String,
    /// Where it pushes to, without credentials.
    pub url: String,
    pub protocol: String,
    pub host: Option<String>,
    /// The user named in the url. Over SSH that is the account on the server
    /// (`git`), not the person.
    pub user: Option<String>,
    /// The url itself carries a password or token.
    pub has_embedded_secret: bool,
    /// Programs git asks for credentials, in order. Empty over SSH.
    pub credential_helpers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityReport {
    pub author_name: Option<ConfigValue>,
    pub author_email: Option<ConfigValue>,
    /// The committer, when it is set to differ from the author.
    pub committer_name: Option<ConfigValue>,
    pub committer_email: Option<ConfigValue>,
    pub signing: SigningConfig,
    pub remotes: Vec<RemoteIdentity>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SignatureState {
    None,
    Good,
    /// Valid, by a key that is not marked as trusted.
    Untrusted,
    /// Valid when made; the signature or its key has expired since.
    Expired,
    Revoked,
    Bad,
    /// Signed, but this machine cannot check it: the key or the list of allowed
    /// signers is missing.
    Unverifiable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSignature {
    pub state: SignatureState,
    pub format: Option<SigningFormat>,
    /// Who the key belongs to, as the key says.
    pub signer: Option<String>,
    pub key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushCheck {
    pub target: GitPushTarget,
    pub up_to_date: bool,
    /// The credentials were accepted, and the push would still be turned down:
    /// the remote has commits this branch does not.
    pub behind_remote: bool,
}

struct Setting {
    scope: String,
    key: String,
    value: String,
}

async fn settings(cwd: &Path) -> Result<Vec<Setting>> {
    let pattern = r"^(user|author|committer|commit|gpg|credential)\.";
    let (found, out, stderr) = exec::capture_output(
        cwd,
        ["config", "-z", "--show-scope", "--get-regexp", pattern],
    )
    .await?;
    // Nothing set is an exit code of its own, and says nothing.
    if !found && !stderr.trim().is_empty() {
        return Err(exec::classify_failure(&stderr));
    }
    Ok(parse_settings(&out))
}

/// `scope NUL key LF value NUL`, repeated. A key without `=` has no value and
/// means true.
fn parse_settings(out: &str) -> Vec<Setting> {
    let mut fields = out.split('\0');
    let mut settings = Vec::new();
    while let (Some(scope), Some(entry)) = (fields.next(), fields.next()) {
        let (key, value) = entry.split_once('\n').unwrap_or((entry, "true"));
        settings.push(Setting {
            scope: scope.to_string(),
            key: key.to_string(),
            value: value.trim().to_string(),
        });
    }
    settings
}

/// The last one written wins, as it does for git. Section and variable names
/// come lower case.
fn effective(settings: &[Setting], key: &str) -> Option<ConfigValue> {
    settings
        .iter()
        .rev()
        .find(|setting| setting.key == key)
        .filter(|setting| !setting.value.is_empty())
        .map(|setting| ConfigValue {
            value: Some(setting.value.clone()),
            scope: setting.scope.clone(),
        })
}

fn from_environment(name: &str) -> Option<ConfigValue> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(|value| ConfigValue {
            value: Some(value),
            scope: "environment".into(),
        })
}

fn is_true(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "true" | "yes" | "on" | "1"
    )
}

fn signing_config(settings: &[Setting]) -> SigningConfig {
    let enabled = effective(settings, "commit.gpgsign");
    let value = |found: &Option<ConfigValue>| {
        let value = found.as_ref().and_then(|found| found.value.clone());
        value.unwrap_or_default()
    };
    let format = match value(&effective(settings, "gpg.format")).as_str() {
        "ssh" => SigningFormat::Ssh,
        "x509" => SigningFormat::X509,
        _ => SigningFormat::Openpgp,
    };
    let configured = effective(settings, "user.signingkey");
    let key = value(&configured);
    let file = (format == SigningFormat::Ssh && !key.is_empty())
        .then(|| key_file(&key))
        .flatten();
    SigningConfig {
        enabled: is_true(&value(&enabled)),
        enabled_by: enabled.map(|found| found.scope),
        format,
        key_file_missing: file.as_ref().is_some_and(|path| !path.exists()),
        key: configured.map(|found| ConfigValue {
            value: Some(key_label(&key, format, file.as_deref())),
            scope: found.scope,
        }),
        allowed_signers: effective(settings, "gpg.ssh.allowedsignersfile").is_some(),
    }
}

/// The file an SSH signing key names, or `None` when the key itself is there.
fn key_file(value: &str) -> Option<PathBuf> {
    if value.starts_with("key::") || value.starts_with("ssh-") || value.starts_with("ecdsa-") {
        return None;
    }
    Some(match value.strip_prefix("~/") {
        Some(rest) => dirs_home()?.join(rest),
        None => PathBuf::from(value),
    })
}

fn dirs_home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn key_label(value: &str, format: SigningFormat, file: Option<&Path>) -> String {
    if format != SigningFormat::Ssh {
        return value.to_string();
    }
    if let Some(file) = file {
        return file
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| value.to_string());
    }
    let mut words = value.trim_start_matches("key::").split_whitespace();
    let kind = words.next().unwrap_or("ssh");
    match words.nth(1) {
        Some(comment) => format!("{kind} {comment}"),
        None => kind.to_string(),
    }
}

/// What a helper is called. The rest of its command line can hold a secret.
fn helper_name(value: &str) -> String {
    let (command, is_shell) = match value.strip_prefix('!') {
        Some(command) => (command.trim_start(), true),
        None => (value, false),
    };
    let word = command.split_whitespace().next().unwrap_or("");
    let plain = |c: char| c.is_ascii_alphanumeric() || "./\\-_:~".contains(c);
    if word.is_empty() || (is_shell && !word.chars().all(plain)) {
        return "custom".into();
    }
    let name = word.rsplit(['/', '\\']).next().unwrap_or(word);
    name.strip_prefix("git-credential-")
        .unwrap_or(name)
        .trim_end_matches(".exe")
        .to_string()
}

/// The helpers asked about a url. One without a url is asked about every one,
/// and an empty value forgets those before it.
fn credential_helpers(settings: &[Setting], protocol: &str, host: &str) -> Vec<String> {
    let mut helpers = Vec::new();
    for setting in settings {
        let Some(rest) = setting.key.strip_prefix("credential.") else {
            continue;
        };
        let applies = match rest.strip_suffix("helper") {
            Some("") => true,
            Some(scope) => {
                let scope = scope.trim_end_matches('.');
                match scope.split_once("://") {
                    Some((scheme, rest)) => {
                        scheme == protocol
                            && rest.split(['/', '?']).next().is_some_and(|found| {
                                found
                                    .rsplit('@')
                                    .next()
                                    .is_some_and(|found| found.eq_ignore_ascii_case(host))
                            })
                    }
                    None => scope.eq_ignore_ascii_case(host),
                }
            }
            None => false,
        };
        if !applies {
            continue;
        }
        if setting.value.is_empty() {
            helpers.clear();
        } else {
            let name = helper_name(&setting.value);
            if !helpers.contains(&name) {
                helpers.push(name);
            }
        }
    }
    helpers
}

struct ParsedUrl {
    protocol: String,
    host: Option<String>,
    user: Option<String>,
    has_secret: bool,
}

fn parse_url(url: &str) -> ParsedUrl {
    if let Some((scheme, rest)) = url.split_once("://") {
        let authority = rest.split(['/', '?']).next().unwrap_or("");
        let (credentials, host) = match authority.rsplit_once('@') {
            Some((credentials, host)) => (Some(credentials), host),
            None => (None, authority),
        };
        let (user, secret) = match credentials.map(|c| c.split_once(':').unwrap_or((c, ""))) {
            Some((user, secret)) => (Some(user.to_string()), !secret.is_empty()),
            None => (None, false),
        };
        // Over https a lone user name is how tokens are often written.
        let token_as_user =
            scheme.starts_with("http") && !secret && user.as_ref().is_some_and(|u| u.len() >= 20);
        return ParsedUrl {
            protocol: scheme.to_ascii_lowercase(),
            host: (!host.is_empty()).then(|| host.to_string()),
            user: user.filter(|user| !user.is_empty() && !token_as_user),
            has_secret: secret || token_as_user,
        };
    }
    // `user@host:path`. A drive letter is a path, and so is anything with a
    // slash before the colon.
    if let Some((place, _)) = url.split_once(':') {
        if place.len() > 1 && !place.contains(['/', '\\']) {
            let (user, host) = match place.rsplit_once('@') {
                Some((user, host)) => (Some(user.to_string()), host),
                None => (None, place),
            };
            return ParsedUrl {
                protocol: "ssh".into(),
                host: Some(host.to_string()),
                user,
                has_secret: false,
            };
        }
    }
    ParsedUrl {
        protocol: "file".into(),
        host: None,
        user: None,
        has_secret: false,
    }
}

/// `local_only` leaves out the values that are set for the whole account or
/// machine, as [`super::repo::identity_local`] does; that they are set, and
/// where, is still said.
pub async fn identity_report(repo_path: &str, local_only: bool) -> Result<IdentityReport> {
    let root = PathBuf::from(repo_path);
    let names: Vec<String> = {
        let repo = open_repo(repo_path)?;
        let remotes = repo.remotes()?;
        let mut names: Vec<String> = remotes
            .iter()
            .filter_map(|entry| entry.ok().flatten())
            .map(str::to_string)
            .collect();
        names.sort();
        names
    };
    let settings = settings(&root).await?;
    let mut remotes = Vec::new();
    for name in names {
        // Asked of git, which rewrites urls by `insteadOf` rules.
        let url = exec::capture(&root, ["remote", "get-url", "--push", "--", &name]).await?;
        let url = url.lines().next().unwrap_or("").trim();
        let parsed = parse_url(url);
        let uses_helpers = parsed.protocol.starts_with("http");
        remotes.push(RemoteIdentity {
            name,
            credential_helpers: match &parsed.host {
                Some(host) if uses_helpers => credential_helpers(&settings, &parsed.protocol, host),
                _ => Vec::new(),
            },
            url: exec::redact(url),
            protocol: parsed.protocol,
            host: parsed.host,
            user: parsed.user,
            has_embedded_secret: parsed.has_secret,
        });
    }
    let person = |role: &str, field: &str| {
        from_environment(&format!(
            "GIT_{}_{}",
            role.to_ascii_uppercase(),
            field.to_ascii_uppercase()
        ))
        .or_else(|| effective(&settings, &format!("{role}.{field}")))
    };
    let shared = |field: &str| effective(&settings, &format!("user.{field}"));
    let mut report = IdentityReport {
        author_name: person("author", "name").or_else(|| shared("name")),
        author_email: person("author", "email").or_else(|| shared("email")),
        committer_name: person("committer", "name"),
        committer_email: person("committer", "email"),
        signing: signing_config(&settings),
        remotes,
    };
    if local_only {
        for found in [
            &mut report.author_name,
            &mut report.author_email,
            &mut report.committer_name,
            &mut report.committer_email,
            &mut report.signing.key,
        ]
        .into_iter()
        .flatten()
        {
            if !matches!(found.scope.as_str(), "local" | "worktree") {
                found.value = None;
            }
        }
        for remote in &mut report.remotes {
            remote.credential_helpers.clear();
        }
    }
    Ok(report)
}

/// Sign something the way a commit is signed, and read the signature back.
///
/// The commit made for it is on no branch, so nothing in the repository
/// changes; git clears it away with its other loose objects.
pub async fn test_signing(repo_path: &str, operation: Option<&str>) -> Result<CommitSignature> {
    let root = PathBuf::from(repo_path);
    let tracked = Tracked::begin(repo_path, operation)?;
    let (has_head, tree, _) =
        exec::capture_output(&root, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"]).await?;
    let tree = if has_head {
        tree.trim().to_string()
    } else {
        open_repo(repo_path)?
            .treebuilder(None)?
            .write()?
            .to_string()
    };
    let args = ["commit-tree", "-S", "-m", "Signing test", &tree].map(str::to_string);
    let oid = tracked
        .run_within(&root, &args, SIGNING_TEST_BUDGET)
        .await?;
    signature(repo_path, oid.trim()).await
}

/// What is known about the signature of a commit.
pub async fn signature(repo_path: &str, oid: &str) -> Result<CommitSignature> {
    validate_oid(oid)?;
    let header = {
        let repo = open_repo(repo_path)?;
        let commit = repo.find_commit(git2::Oid::from_str(oid)?)?;
        let header = commit
            .header_field_bytes("gpgsig")
            .or_else(|_| commit.header_field_bytes("gpgsig-sha256"));
        header
            .ok()
            .map(|found| String::from_utf8_lossy(&found).into_owned())
    };
    let Some(header) = header else {
        return Ok(CommitSignature {
            state: SignatureState::None,
            format: None,
            signer: None,
            key: None,
        });
    };
    let format = if header.contains("BEGIN SSH SIGNATURE") {
        SigningFormat::Ssh
    } else if header.contains("BEGIN SIGNED MESSAGE") {
        SigningFormat::X509
    } else {
        SigningFormat::Openpgp
    };
    let args = ["log", "-1", "--format=%G?%x00%GS%x00%GK", oid].map(str::to_string);
    let answer = Tracked::begin(repo_path, None)?
        .run_within(Path::new(repo_path), &args, VERIFY_BUDGET)
        .await?;
    let mut fields = answer.trim_end().split('\0');
    let mut next = || {
        fields
            .next()
            .map(str::trim)
            .filter(|field| !field.is_empty())
            .map(str::to_string)
    };
    let state = match next().as_deref() {
        Some("G") => SignatureState::Good,
        Some("U") => SignatureState::Untrusted,
        Some("X" | "Y") => SignatureState::Expired,
        Some("R") => SignatureState::Revoked,
        Some("B") => SignatureState::Bad,
        // `N` with a signature in the commit: git had nothing to check it with.
        _ => SignatureState::Unverifiable,
    };
    Ok(CommitSignature {
        state,
        format: Some(format),
        signer: next(),
        key: next(),
    })
}

/// Ask the remote whether a push would be let in, without sending one. The
/// repository's push hook is left out, since nothing is pushed.
pub async fn check_push(
    repo_path: &str,
    remote: Option<&str>,
    branch: Option<&str>,
    operation: Option<&str>,
) -> Result<GitPushCheck> {
    let target = push_target(repo_path, remote, branch, true)?;
    let args = [
        "push",
        "--dry-run",
        "--no-verify",
        "--porcelain",
        "--",
        &target.remote,
        &format!("{}:{}", target.source_oid, target.target_ref),
    ]
    .map(str::to_string);
    let report = Tracked::begin(repo_path, operation)?
        .run_within(Path::new(repo_path), &args, PUSH_CHECK_BUDGET)
        .await;
    match report {
        Ok(report) => Ok(GitPushCheck {
            up_to_date: report.lines().any(|line| line.starts_with("=\t")),
            target,
            behind_remote: false,
        }),
        // Git compares refs only after the remote has let it in.
        Err(GitError::CommandFailed(detail)) => {
            let text = detail.to_string();
            let compared = ["Updates were rejected", "non-fast-forward", "fetch first"];
            if !compared.iter().any(|said| text.contains(said)) {
                return Err(GitError::CommandFailed(detail));
            }
            Ok(GitPushCheck {
                target,
                up_to_date: false,
                behind_remote: true,
            })
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;
    use tempfile::TempDir;

    fn run(cwd: &Path, program: &str, args: &[&str]) -> (bool, String) {
        let output = Command::new(program)
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        (
            output.status.success(),
            format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            ),
        )
    }

    fn git(cwd: &Path, args: &[&str]) -> String {
        let (ok, out) = run(cwd, "git", args);
        assert!(ok, "git {args:?}: {out}");
        out.trim().to_string()
    }

    fn init() -> (TempDir, String) {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("repo");
        fs::create_dir_all(&root).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        for (key, value) in [
            ("user.email", "local@example.com"),
            ("user.name", "Local"),
            ("commit.gpgsign", "false"),
        ] {
            git(&root, &["config", key, value]);
        }
        fs::write(root.join("a.txt"), "one\n").unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "init"]);
        let path = root.to_string_lossy().into_owned();
        (tmp, path)
    }

    fn setting(key: &str, value: &str) -> Setting {
        Setting {
            scope: "global".into(),
            key: key.into(),
            value: value.into(),
        }
    }

    #[test]
    fn settings_keep_their_scope_and_the_last_one_wins() {
        let found =
            parse_settings("global\0user.name\nA\0local\0user.name\nB\0global\0commit.gpgsign\0");
        let name = effective(&found, "user.name").unwrap();
        assert_eq!(
            (name.value.as_deref(), name.scope.as_str()),
            (Some("B"), "local")
        );
        assert!(signing_config(&found).enabled);
        assert_eq!(effective(&found, "user.email"), None);
    }

    #[test]
    fn a_helper_is_named_and_never_quoted() {
        assert_eq!(helper_name("osxkeychain"), "osxkeychain");
        assert_eq!(
            helper_name("/opt/bin/git-credential-manager.exe --x"),
            "manager"
        );
        assert_eq!(helper_name("!/usr/bin/gh auth git-credential"), "gh");
        assert_eq!(helper_name("!f() { echo password=secret; }; f"), "custom");
        assert_eq!(helper_name("store --file /home/me/secret"), "store");
    }

    #[test]
    fn helpers_follow_the_url_and_an_empty_one_forgets_the_rest() {
        let settings = [
            setting("credential.helper", "osxkeychain"),
            setting("credential.https://github.com.helper", ""),
            setting(
                "credential.https://github.com.helper",
                "!gh auth git-credential",
            ),
            setting("credential.https://example.com.helper", "store"),
            setting("credential.usehttppath", "true"),
        ];
        assert_eq!(credential_helpers(&settings, "https", "github.com"), ["gh"]);
        assert_eq!(
            credential_helpers(&settings, "https", "example.com"),
            ["osxkeychain", "store"]
        );
        assert_eq!(
            credential_helpers(&settings, "https", "gitlab.com"),
            ["osxkeychain"]
        );
    }

    #[test]
    fn urls_say_who_and_where_without_the_secret() {
        let parsed = |url: &str| {
            let found = parse_url(url);
            (found.protocol, found.host, found.user, found.has_secret)
        };
        let some = |text: &str| Some(text.to_string());
        assert_eq!(
            parsed("git@github.com:me/repo.git"),
            ("ssh".into(), some("github.com"), some("git"), false)
        );
        assert_eq!(
            parsed("https://me:token@github.com/me/repo.git"),
            ("https".into(), some("github.com"), some("me"), true)
        );
        assert_eq!(
            parsed("https://ghp_0123456789abcdefghij@github.com/me/repo.git"),
            ("https".into(), some("github.com"), None, true)
        );
        assert_eq!(parsed("/srv/repo.git"), ("file".into(), None, None, false));
        assert_eq!(parsed(r"C:\srv\repo"), ("file".into(), None, None, false));
    }

    #[tokio::test]
    async fn the_report_names_scope_and_remote_but_no_secret() {
        let (_tmp, repo) = init();
        let root = Path::new(&repo);
        git(
            root,
            &[
                "remote",
                "add",
                "origin",
                "https://me:hunter2secret@example.com/r.git",
            ],
        );
        let report = identity_report(&repo, false).await.unwrap();
        let name = report.author_name.as_ref().unwrap();
        assert_eq!(
            (name.value.as_deref(), name.scope.as_str()),
            (Some("Local"), "local")
        );
        assert!(!report.signing.enabled);
        assert_eq!(report.signing.enabled_by.as_deref(), Some("local"));
        let remote = &report.remotes[0];
        assert!(remote.has_embedded_secret);
        assert_eq!(remote.host.as_deref(), Some("example.com"));
        assert!(!serde_json::to_string(&report)
            .unwrap()
            .contains("hunter2secret"));
    }

    #[test]
    fn a_literal_key_is_named_by_type_and_owner() {
        let config = |value: &str| {
            signing_config(&[
                setting("gpg.format", "ssh"),
                setting("user.signingkey", value),
            ])
        };
        let literal = config("key::ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 me@host");
        assert_eq!(
            literal.key.unwrap().value.as_deref(),
            Some("ssh-ed25519 me@host")
        );
        assert!(!literal.key_file_missing);
        assert!(config("/nowhere/id.pub").key_file_missing);
        assert!(!config("").key_file_missing);
    }

    #[tokio::test]
    async fn a_device_let_into_the_repository_sees_only_what_is_set_in_it() {
        let (tmp, repo) = init();
        let root = Path::new(&repo);
        // An included file is part of the repository's own configuration.
        let shared = tmp.path().join("shared.cfg");
        fs::write(&shared, "[user]\n\tsigningkey = ABCD\n").unwrap();
        git(root, &["config", "include.path", shared.to_str().unwrap()]);
        let report = identity_report(&repo, true).await.unwrap();
        assert_eq!(report.author_name.unwrap().value.as_deref(), Some("Local"));
        assert_eq!(report.signing.key.unwrap().value.as_deref(), Some("ABCD"));

        // What the account sets is hidden, and it is still said to be set.
        git(root, &["config", "--unset", "user.name"]);
        let everything = identity_report(&repo, false).await.unwrap();
        let outside = identity_report(&repo, true).await.unwrap();
        assert_eq!(
            everything.author_name.is_some(),
            outside.author_name.is_some()
        );
        assert!(outside.author_name.is_none_or(|name| name.value.is_none()));
    }

    #[tokio::test]
    async fn signs_with_ssh_and_says_why_it_cannot() {
        let (tmp, repo) = init();
        let root = Path::new(&repo);
        let key = tmp.path().join("key");
        let made = Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-f"])
            .arg(&key)
            .status();
        if !made.is_ok_and(|status| status.success()) {
            eprintln!("skipped: ssh-keygen is not installed");
            return;
        }
        git(root, &["config", "gpg.format", "ssh"]);
        git(root, &["config", "user.signingkey", "/nowhere/key.pub"]);
        assert!(
            identity_report(&repo, false)
                .await
                .unwrap()
                .signing
                .key_file_missing
        );
        let error = test_signing(&repo, None).await.unwrap_err();
        assert!(matches!(error, GitError::SigningFailed(_)), "{error:?}");

        let public = format!("{}.pub", key.display());
        git(root, &["config", "user.signingkey", &public]);
        let head = git(root, &["rev-parse", "HEAD"]);
        assert_eq!(
            signature(&repo, &head).await.unwrap().state,
            SignatureState::None
        );

        // Signed, and nobody has said whose key it is.
        let found = test_signing(&repo, None).await.unwrap();
        assert_eq!(found.state, SignatureState::Unverifiable);
        assert_eq!(found.format, Some(SigningFormat::Ssh));
        let signing = identity_report(&repo, false).await.unwrap().signing;
        assert!(!signing.key_file_missing && !signing.allowed_signers);
        assert_eq!(signing.key.unwrap().value.as_deref(), Some("key.pub"));

        let signers = tmp.path().join("signers");
        let public_key = fs::read_to_string(&public).unwrap();
        fs::write(&signers, format!("local@example.com {public_key}")).unwrap();
        git(
            root,
            &[
                "config",
                "gpg.ssh.allowedSignersFile",
                signers.to_str().unwrap(),
            ],
        );
        let found = test_signing(&repo, None).await.unwrap();
        assert_eq!(found.state, SignatureState::Good);
        assert_eq!(found.signer.as_deref(), Some("local@example.com"));
        // The test left the branch where it was.
        assert_eq!(git(root, &["rev-parse", "HEAD"]), head);
    }

    #[tokio::test]
    async fn a_push_check_sends_nothing() {
        let (tmp, repo) = init();
        let root = Path::new(&repo);
        git(tmp.path(), &["init", "-q", "--bare", "remote.git"]);
        let remote = tmp.path().join("remote.git");
        git(root, &["remote", "add", "origin", remote.to_str().unwrap()]);
        let check = check_push(&repo, None, None, None).await.unwrap();
        assert_eq!(check.target.target_ref, "refs/heads/main");
        assert!(!check.up_to_date && !check.behind_remote);
        assert_eq!(git(&remote, &["for-each-ref"]), "");

        // Accepted by the remote, and behind it.
        git(root, &["push", "-q", "origin", "main"]);
        git(root, &["commit", "-q", "--amend", "-m", "other"]);
        let check = check_push(&repo, None, None, None).await.unwrap();
        assert!(check.behind_remote);

        git(root, &["remote", "set-url", "origin", "/nowhere.git"]);
        assert!(check_push(&repo, None, None, None).await.is_err());
    }
}
