//! Read-only cross-application text selection primitives.
//!
//! Platform backends materialize the currently focused selection into the
//! bounded snapshot defined here. The snapshot deliberately contains no live
//! accessibility handles: selection-toolbar candidates cross async and window
//! boundaries, so retaining an AX/UIA object would be both unsafe and stale.

use serde::{Deserialize, Serialize};

use super::backend::SelectionPreflight;
use super::types::Rect;

pub mod actions;
pub mod gestures;
pub mod ocr;
pub mod placement;

pub const MAX_SELECTION_CHARS: usize = 20_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSelectionSnapshot {
    pub text: String,
    pub source_app: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor_rect: Option<Rect>,
    pub truncated: bool,
    /// Native provenance captured from the same element as the selected range.
    #[serde(skip)]
    pub source_pid: Option<u32>,
    #[serde(skip)]
    pub source_url: Option<String>,
}

pub fn build_text_selection(
    text: &str,
    source_app: &str,
    source_title: Option<&str>,
    anchor_rect: Option<Rect>,
) -> Option<TextSelectionSnapshot> {
    if text.trim().is_empty() {
        return None;
    }

    let mut chars = text.chars();
    let bounded: String = chars.by_ref().take(MAX_SELECTION_CHARS).collect();
    let truncated = chars.next().is_some();

    Some(TextSelectionSnapshot {
        text: bounded,
        source_app: source_app.to_string(),
        source_title: source_title
            .map(str::to_string)
            .filter(|title| !title.is_empty()),
        anchor_rect,
        truncated,
        source_pid: None,
        source_url: None,
    })
}

/// Reduce a page URL to `scheme://host/path`.
///
/// The query string, fragment and userinfo are dropped before the URL leaves
/// Rust. This is the likeliest PII leak on the whole path — session tokens,
/// search terms and email addresses live in query parameters, and the redaction
/// gate downstream only recognizes the `user:pass@host` shape. Dropping them
/// here means the model still learns *which page* the text came from without
/// any of that riding along.
pub fn trim_source_url(raw: Option<&str>) -> Option<String> {
    let mut parsed = url::Url::parse(raw?).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    parsed.set_query(None);
    parsed.set_fragment(None);
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    Some(parsed.to_string())
}

pub fn normalize_hostname_rule(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let (wildcard, host) = trimmed
        .strip_prefix("*.")
        .map_or((false, trimmed.as_str()), |host| (true, host));
    let parsed = url::Url::parse(&format!("https://{host}")).ok()?;
    let hostname = parsed.host_str()?;
    if parsed.port().is_some() || parsed.path() != "/" || parsed.query().is_some() {
        return None;
    }
    Some(format!("{}{hostname}", if wildcard { "*." } else { "" }))
}

pub fn hostname_is_disabled(raw_url: &str, rules: &[String]) -> bool {
    let Ok(parsed) = url::Url::parse(raw_url) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = parsed.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };
    rules.iter().any(|rule| {
        let normalized = rule.to_ascii_lowercase();
        normalized
            .strip_prefix("*.")
            .is_some_and(|suffix| host != suffix && host.ends_with(&format!(".{suffix}")))
            || normalized == host
    })
}

pub fn snapshot_matches_source(
    snapshot: &TextSelectionSnapshot,
    preflight: &SelectionPreflight,
) -> bool {
    snapshot.source_pid == preflight.pid
        && snapshot.source_url == preflight.source_url
        && preflight
            .process_name
            .as_deref()
            .is_some_and(|name| name.eq_ignore_ascii_case(&snapshot.source_app))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_preserves_text_and_source_metadata() {
        let snapshot = build_text_selection("  selected text\n", "TextEdit", Some("Notes"), None)
            .expect("non-blank selection");

        assert_eq!(snapshot.text, "  selected text\n");
        assert_eq!(snapshot.source_app, "TextEdit");
        assert_eq!(snapshot.source_title.as_deref(), Some("Notes"));
        assert!(!snapshot.truncated);
    }

    #[test]
    fn snapshot_rejects_blank_text() {
        assert!(build_text_selection(" \n\t", "TextEdit", None, None).is_none());
    }

    #[test]
    fn snapshot_caps_text_and_marks_truncation() {
        let text = "界".repeat(MAX_SELECTION_CHARS + 7);
        let snapshot =
            build_text_selection(&text, "Preview", Some("Long PDF"), None).expect("selection");

        assert_eq!(snapshot.text.chars().count(), MAX_SELECTION_CHARS);
        assert!(snapshot.truncated);
    }

    #[test]
    fn normalization_preserves_exact_and_subdomain_rule_boundaries() {
        assert_eq!(
            normalize_hostname_rule("  *.Docs.Example  ").as_deref(),
            Some("*.docs.example")
        );
        assert_eq!(normalize_hostname_rule("host.example/path"), None);
        let rules = [normalize_hostname_rule("*.DOCS.EXAMPLE").unwrap()];
        assert!(!hostname_is_disabled("https://docs.example/", &rules));
        assert!(hostname_is_disabled("https://a.docs.example/", &rules));
    }

    /// Query strings are where session tokens, search terms and email
    /// addresses live, and the redaction gate downstream only recognizes the
    /// `user:pass@host` shape — so they have to be dropped here, before the
    /// URL ever becomes model input.
    #[test]
    fn source_url_keeps_the_page_but_drops_everything_sensitive() {
        assert_eq!(
            trim_source_url(Some(
                "https://example.com/docs/a?token=secret&q=my+search#frag"
            )),
            Some("https://example.com/docs/a".to_string())
        );
        assert_eq!(
            trim_source_url(Some("https://user:pw@example.com/x")),
            Some("https://example.com/x".to_string())
        );
        // Non-web schemes carry no page context worth the risk.
        assert_eq!(trim_source_url(Some("file:///Users/me/secret.txt")), None);
        assert_eq!(trim_source_url(Some("javascript:alert(1)")), None);
        assert_eq!(trim_source_url(Some("not a url")), None);
        assert_eq!(trim_source_url(None), None);
    }

    #[test]
    fn hostname_rules_match_exact_hosts_and_explicit_subdomain_wildcards() {
        assert!(hostname_is_disabled(
            "https://example.com/private?token=secret",
            &["example.com".into()]
        ));
        assert!(!hostname_is_disabled(
            "https://docs.example.com/",
            &["example.com".into()]
        ));
        assert!(hostname_is_disabled(
            "https://docs.example.com/",
            &["*.example.com".into()]
        ));
        assert!(!hostname_is_disabled(
            "https://notexample.com/",
            &["*.example.com".into()]
        ));
        assert!(!hostname_is_disabled(
            "file:///tmp/private",
            &["*.example.com".into()]
        ));
    }

    #[test]
    fn snapshot_source_must_match_the_authorized_process_and_site() {
        let mut snapshot = build_text_selection("text", "Browser", None, None).unwrap();
        snapshot.source_pid = Some(42);
        snapshot.source_url = Some("https://example.com/doc".into());
        let mut source = SelectionPreflight {
            pid: Some(42),
            process_name: Some("Browser".into()),
            source_url: snapshot.source_url.clone(),
            trusted: true,
            ..SelectionPreflight::default()
        };
        assert!(snapshot_matches_source(&snapshot, &source));
        source.source_url = Some("https://other.example/doc".into());
        assert!(!snapshot_matches_source(&snapshot, &source));
        source.source_url = snapshot.source_url.clone();
        source.pid = Some(43);
        assert!(!snapshot_matches_source(&snapshot, &source));
    }
}
