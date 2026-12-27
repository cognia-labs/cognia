//! Selection actions, handoff decisions and launch targets shared by hosts.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SelectionToolbarAction {
    Copy,
    Explain,
    Translate {
        target_locale: String,
    },
    Ask,
    Remember,
    Speak,
    /// Contextual. The renderer's classifier decided the selection was a link
    /// — but this payload is a UX hint, not authority. `open_target` re-parses
    /// it and refuses anything that is not http(s).
    OpenLink {
        url: String,
    },
    ComposeEmail {
        address: String,
    },
    /// Only the engine id crosses the boundary; the query is the live
    /// candidate's text, which Rust already owns, and the URL template lives
    /// here so a renderer string never reaches the OS opener uninspected.
    SearchWeb {
        engine: String,
    },
    ConvertUnit,
}

/// Search endpoints as `(id, base, query parameter)`.
///
/// Kept in Rust so the renderer names an engine rather than handing over a
/// URL, and split into base + parameter rather than a string template so the
/// query goes through `url`'s encoder instead of being concatenated.
const SEARCH_ENGINES: &[(&str, &str, &str)] = &[
    ("google", "https://www.google.com/search", "q"),
    ("bing", "https://www.bing.com/search", "q"),
    ("duckduckgo", "https://duckduckgo.com/", "q"),
    ("baidu", "https://www.baidu.com/s", "wd"),
];

/// Split a plain address into its local part and domain, or refuse it.
///
/// The renderer offers "Send email" under the same rule, and
/// `email-cases.json` holds both sides to it: anything offered must be sendable.
/// Letters and digits of any script are allowed, because addresses are not
/// limited to ASCII. Quoted local parts and comments are not addresses anybody
/// selects.
fn email_parts(address: &str) -> Option<(&str, &str)> {
    let (local, domain) = address.split_once('@')?;
    let local_ok = !local.is_empty()
        && local
            .chars()
            .all(|c| c.is_alphanumeric() || "!#$%&'*+-/=?^_`{|}~.".contains(c));
    let domain_ok = domain.contains('.')
        && domain.split('.').all(|label| {
            !label.is_empty() && label.chars().all(|c| c.is_alphanumeric() || c == '-')
        });
    (local_ok && domain_ok).then_some((local, domain))
}

impl SelectionToolbarAction {
    /// Whether this action hands off to something outside Cognia entirely.
    ///
    /// These raise the *browser* or the mail client, so neither the main
    /// window nor the toolbar should linger.
    pub fn launches_externally(&self) -> bool {
        matches!(
            self,
            SelectionToolbarAction::OpenLink { .. }
                | SelectionToolbarAction::ComposeEmail { .. }
                | SelectionToolbarAction::SearchWeb { .. }
        )
    }

    /// Renderer acknowledgements settle local actions and composer handoffs.
    pub fn holds_toolbar(&self) -> bool {
        !self.launches_externally()
    }

    /// The URL this action should hand to the OS, if any.
    ///
    /// The single choke point for everything that reaches `tauri_plugin_opener`.
    /// The renderer's classifier already filtered these, but it is a UX filter,
    /// not a security boundary — a compromised or simply buggy overlay must not
    /// be able to route `file:///` or `javascript:` to the shell.
    pub fn open_target(&self, selection: &str) -> Option<String> {
        match self {
            SelectionToolbarAction::OpenLink { url } => {
                let parsed = url::Url::parse(url).ok()?;
                // Allowlist, not denylist: a scheme nobody anticipated is
                // refused rather than forwarded.
                matches!(parsed.scheme(), "http" | "https").then(|| parsed.to_string())
            }
            SelectionToolbarAction::ComposeEmail { address } => {
                // Built here rather than accepting a `mailto:` URI, so no part
                // of it is renderer-controlled beyond the address itself.
                let (local, domain) = email_parts(address.trim())?;
                // `?` and `&` are legal in a local part and are what separates
                // the headers of a mailto URI. Encoded, they stay part of the
                // address and cannot add a recipient or a body.
                let encode = |part: &str| {
                    url::form_urlencoded::byte_serialize(part.as_bytes()).collect::<String>()
                };
                Some(format!("mailto:{}@{}", encode(local), encode(domain)))
            }
            SelectionToolbarAction::SearchWeb { engine } => {
                let (_, base, param) = SEARCH_ENGINES.iter().find(|(id, _, _)| id == engine)?;
                let query = selection.trim();
                if query.is_empty() {
                    return None;
                }
                let mut url = url::Url::parse(base).ok()?;
                // Encoded by `url`, so a selection containing `&`, `#` or a
                // newline cannot restructure the request.
                url.query_pairs_mut().append_pair(param, query);
                Some(url.to_string())
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_that_finish_locally_hold_the_toolbar_open() {
        // Copy has to outlive its own checkmark; remember has to be able to
        // report a PII block; speak owns the player.
        assert!(SelectionToolbarAction::Copy.holds_toolbar());
        assert!(SelectionToolbarAction::Remember.holds_toolbar());
        assert!(SelectionToolbarAction::Speak.holds_toolbar());
        // A handoff can still fail, and then the toolbar is where that is said.
        assert!(SelectionToolbarAction::Explain.holds_toolbar());
        assert!(SelectionToolbarAction::Ask.holds_toolbar());
        assert!(SelectionToolbarAction::Translate {
            target_locale: "de".into()
        }
        .holds_toolbar());
    }

    #[test]
    fn action_wire_shape_is_tagged_and_camel_case() {
        let action = SelectionToolbarAction::Translate {
            target_locale: "zh-CN".into(),
        };
        assert_eq!(
            serde_json::to_value(action).unwrap(),
            serde_json::json!({"kind": "translate", "targetLocale": "zh-CN"})
        );
    }

    /// The renderer's classifier is a UX filter, not a security boundary. A
    /// compromised — or merely buggy — overlay must not be able to route an
    /// arbitrary scheme to the OS opener.
    #[test]
    fn open_link_refuses_every_scheme_but_http_and_https() {
        for hostile in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox",
            "not a url at all",
            "",
        ] {
            let action = SelectionToolbarAction::OpenLink {
                url: hostile.to_string(),
            };
            assert_eq!(
                action.open_target("ignored"),
                None,
                "{hostile} must never reach the opener"
            );
        }
        let ok = SelectionToolbarAction::OpenLink {
            url: "https://example.com/a".into(),
        };
        assert_eq!(
            ok.open_target("ignored").as_deref(),
            Some("https://example.com/a")
        );
    }

    /// The renderer's classifier runs the same file, so neither side can offer
    /// what the other refuses.
    #[test]
    fn compose_email_accepts_exactly_the_shared_address_cases() {
        #[derive(Deserialize)]
        struct Case {
            input: String,
            accepted: bool,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!("email-cases.json")).unwrap();
        assert!(cases.iter().any(|case| case.accepted));
        for Case { input, accepted } in cases {
            let target = SelectionToolbarAction::ComposeEmail {
                address: input.clone(),
            }
            .open_target("ignored");
            assert_eq!(target.is_some(), accepted, "{input:?}");
            let Some(target) = target else { continue };
            let parsed = url::Url::parse(&target).unwrap();
            assert_eq!(parsed.scheme(), "mailto", "{input:?}");
            assert_eq!(parsed.query(), None, "{input:?} added mail headers");
            assert_eq!(parsed.fragment(), None, "{input:?} lost its tail");
            assert_eq!(target.matches('@').count(), 1, "{input:?}");
        }
    }

    #[test]
    fn compose_email_keeps_header_separators_inside_the_address() {
        let target = |address: &str| {
            SelectionToolbarAction::ComposeEmail {
                address: address.into(),
            }
            .open_target("ignored")
        };
        assert_eq!(
            target("cost&tax@example.org").as_deref(),
            Some("mailto:cost%26tax@example.org")
        );
        assert_eq!(
            target("a?bcc=b@example.org").as_deref(),
            Some("mailto:a%3Fbcc%3Db@example.org")
        );
        assert_eq!(
            target("100%25@example.com").as_deref(),
            Some("mailto:100%2525@example.com")
        );
    }

    #[test]
    fn compose_email_builds_its_own_uri_and_rejects_header_injection() {
        let good = SelectionToolbarAction::ComposeEmail {
            address: "someone@example.com".into(),
        };
        assert_eq!(
            good.open_target("ignored").as_deref(),
            Some("mailto:someone@example.com")
        );
        // Anything that could smuggle extra headers or a second recipient.
        for hostile in [
            "someone@example.com?bcc=attacker@evil.com",
            "someone@example.com\nBcc: attacker@evil.com",
            "someone@example.com&subject=x",
            "two@@example.com",
            "no-at-sign",
            "@example.com",
            "someone@",
            "",
        ] {
            let action = SelectionToolbarAction::ComposeEmail {
                address: hostile.to_string(),
            };
            assert_eq!(
                action.open_target("ignored"),
                None,
                "{hostile} must be refused"
            );
        }
    }

    #[test]
    fn search_uses_the_rust_engine_table_and_encodes_the_query() {
        let action = SelectionToolbarAction::SearchWeb {
            engine: "duckduckgo".into(),
        };
        let target = action.open_target("rust & c++ #1").unwrap();
        assert!(target.starts_with("https://duckduckgo.com/?q="));
        // `&` and `#` must not be able to restructure the request.
        assert!(!target.contains(" & "));
        assert!(!target.trim_end_matches(|c: char| c != '#').contains("#1"));

        // An engine id the table does not know is refused, not concatenated.
        let unknown = SelectionToolbarAction::SearchWeb {
            engine: "attacker-controlled".into(),
        };
        assert_eq!(unknown.open_target("hello"), None);
        // Nothing to search for.
        assert_eq!(
            SelectionToolbarAction::SearchWeb {
                engine: "google".into()
            }
            .open_target("   "),
            None
        );
    }

    #[test]
    fn launch_actions_leave_the_toolbar() {
        // Otherwise an always-on-top pill stays beside a browser in front.
        for action in [
            SelectionToolbarAction::OpenLink {
                url: "https://example.com".into(),
            },
            SelectionToolbarAction::ComposeEmail {
                address: "a@b.com".into(),
            },
            SelectionToolbarAction::SearchWeb {
                engine: "google".into(),
            },
        ] {
            assert!(action.launches_externally());
            assert!(!action.holds_toolbar());
        }
    }

    /// Guards the TS/Rust mirror: `convertUnit` is a `handoff` on the renderer
    /// side, so the main window stages its prompt and answers for it.
    #[test]
    fn convert_unit_behaves_like_the_other_composer_handoffs() {
        let action = SelectionToolbarAction::ConvertUnit;
        assert!(!action.launches_externally());
        assert!(action.holds_toolbar());
        assert_eq!(action.open_target("38°C"), None);
    }
}
