//! Whether the selection toolbar may read from what has the focus, and why not.
//!
//! The user's exclusions, the built-in ones and the credential rules are all
//! answered here from one [`SelectionPreflight`], so the capture paths, the
//! action check and the status page cannot disagree about a source.

use std::collections::HashSet;

use serde::Serialize;

use super::{hostname_is_disabled, normalize_hostname_rule};
use crate::automation::backend::SelectionPreflight;
use crate::automation::platform::shared::credential_window;
use crate::automation::types::AutomationError;

/// Applications the toolbar never reads, whatever the user configured, under
/// every name they show. Compared like a user rule: the whole name, not a part
/// of it, because "authy" is also a part of unrelated names.
const BUILTIN_BLOCKED_APPS: &[&str] = &[
    "1password",
    "authenticator",
    "authy",
    "authy desktop",
    "bitwarden",
    "cognia",
    "cognia-next",
    "dashlane",
    "enpass",
    "keepass",
    "keepass password safe",
    "keepassium",
    "keepassxc",
    "keeweb",
    "keychain access",
    "lastpass",
    "macpass",
    "microsoft authenticator",
    "passwords",
    "twilio authy",
    // Keychain Access and Passwords on a Mac set to Chinese.
    "密码",
    "钥匙串访问",
];

/// What stops the toolbar in the application the user is in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SourceBlock {
    Builtin,
    App,
    Site,
    Secure,
}

/// Why an activation the user asked for has nothing to show.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CaptureFailure {
    /// The OS has not granted Cognia access to other applications.
    Permission,
    Unsupported,
    /// An exclusion covers this application or site.
    Blocked,
    /// A password field or a credential window.
    Secure,
    NoText,
    /// The user moved to something else while it was being read.
    SourceChanged,
    /// The application did not answer, or not in a usable way.
    Unreadable,
}

impl From<&AutomationError> for CaptureFailure {
    fn from(error: &AutomationError) -> Self {
        match error {
            AutomationError::UnsupportedPlatform => Self::Unsupported,
            _ => Self::Unreadable,
        }
    }
}

/// The application the user was last in, for the status page. No title and no
/// address: the page only has to say which application, and whether a site rule
/// could apply there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionSource {
    pub app: String,
    pub site_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_by: Option<SourceBlock>,
}

/// The user's exclusions.
#[derive(Debug, Clone, Default)]
pub struct SourceRules {
    apps: HashSet<String>,
    sites: Vec<String>,
}

impl SourceRules {
    pub fn new(
        apps: impl IntoIterator<Item = String>,
        sites: impl IntoIterator<Item = String>,
    ) -> Self {
        Self {
            apps: apps
                .into_iter()
                .map(|app| normalize_app_name(&app))
                .filter(|app| !app.is_empty())
                .collect(),
            sites: sites
                .into_iter()
                .filter_map(|site| normalize_hostname_rule(&site))
                .collect(),
        }
    }

    pub fn app_block(&self, app: &str) -> Option<SourceBlock> {
        let name = normalize_app_name(app);
        if BUILTIN_BLOCKED_APPS.contains(&name.as_str()) {
            Some(SourceBlock::Builtin)
        } else {
            self.apps.contains(&name).then_some(SourceBlock::App)
        }
    }

    pub fn site_is_disabled(&self, url: &str) -> bool {
        hostname_is_disabled(url, &self.sites)
    }

    /// Why this source may not be read, or `None` when it may.
    pub fn refusal(&self, source: &SelectionPreflight) -> Option<CaptureFailure> {
        if !source.trusted {
            return Some(CaptureFailure::Permission);
        }
        if source.secure_field {
            return Some(CaptureFailure::Secure);
        }
        if source.pid.is_none() {
            return Some(CaptureFailure::Unreadable);
        }
        if is_own_process(source.pid) {
            return Some(CaptureFailure::Blocked);
        }
        let Some(app) = source.process_name.as_deref() else {
            return Some(CaptureFailure::Unreadable);
        };
        match self.block(app, source)? {
            SourceBlock::Secure => Some(CaptureFailure::Secure),
            SourceBlock::Builtin | SourceBlock::App | SourceBlock::Site => {
                Some(CaptureFailure::Blocked)
            }
        }
    }

    /// What to say about this source, or `None` when it is Cognia itself or
    /// has no name. The user reads this in Cognia's own window, so recording
    /// that window would always replace the answer they came for.
    pub fn describe(&self, source: &SelectionPreflight) -> Option<SelectionSource> {
        let app = source.process_name.as_deref()?;
        if is_own_process(source.pid) {
            return None;
        }
        Some(SelectionSource {
            app: app.to_string(),
            site_available: source.source_url.as_deref().is_some_and(is_web_page),
            blocked_by: self.block(app, source),
        })
    }

    fn block(&self, app: &str, source: &SelectionPreflight) -> Option<SourceBlock> {
        if let Some(block) = self.app_block(app) {
            return Some(block);
        }
        if credential_window::selection_context_is_sensitive(
            Some(app),
            source.window_title.as_deref(),
            source.secure_field,
        ) {
            return Some(SourceBlock::Secure);
        }
        source
            .source_url
            .as_deref()
            .is_some_and(|url| self.site_is_disabled(url))
            .then_some(SourceBlock::Site)
    }
}

/// One spelling for an application name, so a rule keeps working whatever the
/// platform and version make of it: `1Password`, `1Password.exe` and
/// `1Password 8` are one application.
fn normalize_app_name(raw: &str) -> String {
    let lower = raw.trim().to_lowercase();
    let mut name = [".exe", ".app"]
        .iter()
        .find_map(|suffix| lower.strip_suffix(suffix))
        .unwrap_or(&lower)
        .trim_end();
    while let Some((head, last)) = name.rsplit_once(char::is_whitespace) {
        if !is_version(last) || head.trim().is_empty() {
            break;
        }
        name = head.trim_end();
    }
    name.to_string()
}

fn is_version(token: &str) -> bool {
    let digits = token.strip_prefix('v').unwrap_or(token);
    digits.starts_with(|c: char| c.is_ascii_digit())
        && digits.chars().all(|c| c.is_ascii_digit() || c == '.')
}

fn is_web_page(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|parsed| {
        matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some()
    })
}

/// Whether a focused control belongs to Cognia.
///
/// On Windows the page inside a Cognia window runs in a WebView2 process of its
/// own, so there the window in front decides as well.
pub fn is_own_process(pid: Option<u32>) -> bool {
    let own = Some(std::process::id());
    pid == own || foreground_owner() == own
}

/// The process that owns the foreground window, on the platform where the
/// focused control alone does not say it.
pub fn foreground_owner() -> Option<u32> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId,
        };
        let mut owner = 0u32;
        // SAFETY: both calls are plain queries. Without a foreground window the
        // handle is null and `owner` stays zero.
        unsafe { GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut owner)) };
        (owner != 0).then_some(owner)
    }
    #[cfg(not(target_os = "windows"))]
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(app: &str) -> SelectionPreflight {
        SelectionPreflight {
            pid: Some(u32::MAX),
            process_name: Some(app.into()),
            trusted: true,
            ..SelectionPreflight::default()
        }
    }

    #[test]
    fn one_application_has_one_name() {
        for name in [
            "1Password",
            "1password.exe",
            " 1Password 8 ",
            "1Password.app",
        ] {
            assert_eq!(normalize_app_name(name), "1password", "{name}");
        }
        assert_eq!(normalize_app_name("Photoshop 2026 v27.1"), "photoshop");
        // A number that is the name stays.
        assert_eq!(normalize_app_name("2048"), "2048");
        assert_eq!(normalize_app_name("Studio 3T"), "studio 3t");
        assert_eq!(normalize_app_name("  "), "");
    }

    #[test]
    fn builtin_and_user_rules_match_the_same_way() {
        let rules = SourceRules::new(["Slack.exe".into(), "  ".into()], []);
        for app in ["Bitwarden", "Bitwarden.exe", "KeePassXC", "Authy Desktop"] {
            assert_eq!(rules.app_block(app), Some(SourceBlock::Builtin), "{app}");
        }
        for app in ["Slack", "slack 4.41", "SLACK.EXE"] {
            assert_eq!(rules.app_block(app), Some(SourceBlock::App), "{app}");
        }
        // A blocked name inside another name is another application.
        for app in ["Precognian", "Cognia Atlas", "Slacker", "TextEdit", ""] {
            assert_eq!(rules.app_block(app), None, "{app}");
        }
    }

    #[test]
    fn a_refused_source_says_why() {
        let rules = SourceRules::new(["Slack".into()], ["private.example".into()]);
        assert_eq!(rules.refusal(&source("TextEdit")), None);
        assert_eq!(
            rules.refusal(&source("Slack")),
            Some(CaptureFailure::Blocked)
        );
        assert_eq!(
            rules.refusal(&source("LastPass")),
            Some(CaptureFailure::Blocked)
        );
        assert_eq!(
            rules.refusal(&SelectionPreflight::default()),
            Some(CaptureFailure::Permission)
        );
        let own = SelectionPreflight {
            pid: Some(std::process::id()),
            ..source("anything")
        };
        assert_eq!(rules.refusal(&own), Some(CaptureFailure::Blocked));
        assert_eq!(rules.describe(&own), None);

        let mut page = source("Browser");
        page.source_url = Some("https://private.example/doc?token=1".into());
        assert_eq!(rules.refusal(&page), Some(CaptureFailure::Blocked));
        page.source_url = Some("https://open.example/".into());
        assert_eq!(rules.refusal(&page), None);
        page.window_title = Some("Enter password".into());
        assert_eq!(rules.refusal(&page), Some(CaptureFailure::Secure));
        page.secure_field = true;
        page.process_name = None;
        assert_eq!(rules.refusal(&page), Some(CaptureFailure::Secure));

        for unknown in [
            SelectionPreflight {
                pid: None,
                ..source("TextEdit")
            },
            SelectionPreflight {
                process_name: None,
                ..source("TextEdit")
            },
        ] {
            assert_eq!(rules.refusal(&unknown), Some(CaptureFailure::Unreadable));
        }
    }

    #[test]
    fn the_status_source_names_the_block_but_no_title_or_address() {
        let rules = SourceRules::new([], ["private.example".into()]);
        let mut page = source("Browser");
        page.window_title = Some("Quarterly numbers".into());
        page.source_url = Some("https://private.example/doc".into());
        assert_eq!(
            serde_json::to_value(rules.describe(&page).unwrap()).unwrap(),
            serde_json::json!({
                "app": "Browser",
                "siteAvailable": true,
                "blockedBy": "site"
            })
        );
        assert_eq!(
            serde_json::to_value(rules.describe(&source("TextEdit")).unwrap()).unwrap(),
            serde_json::json!({ "app": "TextEdit", "siteAvailable": false })
        );
    }
}
