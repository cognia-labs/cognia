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

impl SelectionToolbarAction {
    /// Whether handing this action to the main window should also raise it.
    ///
    /// Explain / translate / ask put a prompt in the composer and the answer is
    /// only readable there, so the window has to come forward. Remember and
    /// speak complete without the user ever looking at the app — raising it
    /// would interrupt whatever they were doing, which is the entire value of
    /// "just stash this" / "just read this out".
    #[cfg(test)]
    pub fn focuses_main(&self) -> bool {
        matches!(
            self,
            SelectionToolbarAction::Explain
                | SelectionToolbarAction::Translate { .. }
                | SelectionToolbarAction::Ask
                // Same shape as the three above: it stages a prompt whose
                // answer is only readable in the composer.
                | SelectionToolbarAction::ConvertUnit
        )
    }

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
                // of it is renderer-controlled beyond the address itself — and
                // an address carrying a header injection (`?bcc=`, newlines)
                // never survives the shape check.
                let trimmed = address.trim();
                let valid = !trimmed.is_empty()
                    && !trimmed.contains(char::is_whitespace)
                    && !trimmed.contains(['?', '&', '\n', '\r'])
                    && trimmed.matches('@').count() == 1
                    && trimmed.split('@').all(|part| !part.is_empty());
                valid.then(|| format!("mailto:{trimmed}"))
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
    fn handoff_actions_raise_the_main_window_but_background_ones_do_not() {
        assert!(SelectionToolbarAction::Explain.focuses_main());
        assert!(SelectionToolbarAction::Ask.focuses_main());
        assert!(SelectionToolbarAction::Translate {
            target_locale: "ja".into()
        }
        .focuses_main());
        // Stashing a note or reading text aloud must not yank the app forward.
        assert!(!SelectionToolbarAction::Remember.focuses_main());
        assert!(!SelectionToolbarAction::Speak.focuses_main());
        assert!(!SelectionToolbarAction::Copy.focuses_main());
    }

    #[test]
    fn actions_that_finish_locally_hold_the_toolbar_open() {
        // Copy has to outlive its own checkmark; remember has to be able to
        // report a PII block; speak owns the player.
        assert!(SelectionToolbarAction::Copy.holds_toolbar());
        assert!(SelectionToolbarAction::Remember.holds_toolbar());
        assert!(SelectionToolbarAction::Speak.holds_toolbar());
        // Handing off and raising the main window are the same set: once the
        // app is in front, keeping a floating pill over it is just clutter.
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
    fn launch_actions_leave_the_toolbar_and_never_raise_the_main_window() {
        // `holds_toolbar` used to be `!focuses_main()`. `launch` answers no to
        // both, so leaving that identity in place would have parked an
        // always-on-top pill beside a browser already in front.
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
            assert!(!action.focuses_main());
            assert!(!action.holds_toolbar());
        }
    }

    /// Guards the TS/Rust mirror. `convertUnit` is a `handoff` on the renderer
    /// side, so it stages a prompt whose answer is only readable in the
    /// composer — if Rust did not raise the main window, that answer would
    /// arrive somewhere the user never sees.
    #[test]
    fn convert_unit_behaves_like_the_other_composer_handoffs() {
        let action = SelectionToolbarAction::ConvertUnit;
        assert!(!action.launches_externally());
        assert!(action.focuses_main());
        assert!(action.holds_toolbar());
        assert_eq!(action.open_target("38°C"), None);
    }
}
