// Webhook hook handler — HTTP POST the JSON event payload to a configured URL
// and interpret the response with the SAME decision protocol as command
// handlers (`super::command::parse_zero_exit_output`):
//
//   2xx + JSON body  → permissionDecision / additionalContext drive the outcome
//   2xx + plain text → AllowWithContext (the text becomes additional context)
//   2xx + empty      → Allow
//   non-2xx          → a failure naming the status
//   timeout / error  → a timeout or unreachable-endpoint failure
//
// Whether a failure blocks is the entry's policy (`apply_failure_contract`);
// the texts match the TypeScript kernel's (`hooks/failure-contract-conformance.json`).
//
// Timeouts honour the per-hook `timeout` (seconds) capped at the shared hard
// cap, defaulting to 5s — identical to command handlers.

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;

use super::types::HookOutcome;

const DEFAULT_TIMEOUT_SECS: u64 = 5;
const HARD_TIMEOUT_CAP_SECS: u64 = 30;
pub const HOOK_PII_BLOCK_REASON: &str = "Hook data blocked by the PII redaction gate";

fn contains_sensitive_data(value: &str) -> bool {
    static SENSITIVE: OnceLock<Regex> = OnceLock::new();
    SENSITIVE
        .get_or_init(|| {
            Regex::new(concat!(
                r"(?i)(?:",
                r"[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}",
                r"|\b\d{3}-\d{2}-\d{4}\b",
                r"|\b\d{17}[0-9x]\b",
                r"|\b(?:sk-(?:ant-|proj-)?[a-z0-9_-]{16,}|gh[ops]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|xox[abprs]-[a-z0-9-]{10,}|akia[a-z0-9]{16})\b",
                r"|\beyj[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b",
                r"|-----begin (?:[a-z0-9]+ )*private key-----",
                r#"|\b(?:api[_-]?key|apikey|secret|token|bearer|password)\b\s*[:=]\s*["']?[^\s"']{20,}"#,
                r")"
            ))
            .expect("static hook PII regex")
        })
        .is_match(value)
}

/// POST `payload_json` to `url` with the configured `headers` and `timeout`,
/// returning the merged hook outcome.
pub async fn run_webhook_handler(
    url: &str,
    headers: &HashMap<String, String>,
    configured_timeout: Option<u64>,
    payload_json: &str,
) -> HookOutcome {
    // Rust-hosted external-agent hooks must enforce the same fail-closed
    // outbound boundary as the SDK-native sidecar runner. The payload is the
    // complete serialized JSON tree, so scanning it covers every string leaf.
    if contains_sensitive_data(payload_json) {
        return HookOutcome::Block {
            reason: HOOK_PII_BLOCK_REASON.to_string(),
        };
    }

    let timeout_secs = configured_timeout
        .unwrap_or(DEFAULT_TIMEOUT_SECS)
        .min(HARD_TIMEOUT_CAP_SECS);

    let timeout = Duration::from_secs(timeout_secs);
    let client = match cognia_net::proxy_config::managed_client(reqwest::Client::builder(), url) {
        Ok(client) => client,
        Err(error) => return HookOutcome::network(error),
    };
    let mut request = client
        .post(url)
        .header("content-type", "application/json")
        .body(payload_json.to_owned());
    for (key, value) in headers {
        request = request.header(key, value);
    }

    webhook_outcome(
        cognia_net::guarded_http::send_pinned_public(
            request,
            cognia_net::guarded_http::PublicRedirects::None,
            |_| Ok(reqwest::Client::builder()),
            timeout,
        ),
        timeout_secs,
    )
    .await
}

async fn webhook_outcome(
    send: impl std::future::Future<Output = Result<reqwest::Response, String>>,
    timeout_secs: u64,
) -> HookOutcome {
    let deadline = Duration::from_secs(timeout_secs);
    tokio::time::timeout(deadline, async {
        let resp = match send.await {
            Ok(resp) => resp,
            Err(err) if err == "public_request_timed_out" => {
                return HookOutcome::timeout(timeout_secs * 1000)
            }
            Err(err) => return HookOutcome::network(err),
        };
        parse_webhook_response(resp).await
    })
    .await
    .unwrap_or_else(|_| HookOutcome::timeout(timeout_secs * 1000))
}

async fn parse_webhook_response(resp: reqwest::Response) -> HookOutcome {
    let status = resp.status();
    if !status.is_success() {
        return HookOutcome::http_status(status.as_u16());
    }
    let body = match cognia_net::http_download::read_bounded_response(resp, 1024 * 1024).await {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(e) => return HookOutcome::network(e),
    };

    // Reuse the command-handler body parser so JSON `permissionDecision` /
    // `additionalContext` semantics are identical across handler types.
    super::command::parse_zero_exit_output(&body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn successful_status_requires_a_complete_body_before_the_deadline() {
        use crate::{apply_failure_contract, policy_for_entry, HookFailureKind, HookSource};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        cognia_net::proxy_config::ensure_crypto_provider();
        cognia_net::proxy_config::apply_current(Default::default()).unwrap();
        for (length, stall, expected) in [
            (0, false, None),
            (10, false, Some(HookFailureKind::Network)),
            (1024 * 1024 + 1, true, Some(HookFailureKind::Network)),
            (10, true, Some(HookFailureKind::Timeout)),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n{}") {
                    assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
                }
                let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {length}\r\n\r\n");
                stream.write_all(response.as_bytes()).await.unwrap();
                if stall {
                    // Keep the body open until the client times out.
                    let _ = stream.read_u8().await;
                }
            });
            // Exercise response handling independently of the public-destination guard.
            let client =
                cognia_net::proxy_config::managed_client(reqwest::Client::builder(), &url).unwrap();
            let outcome = webhook_outcome(
                async {
                    client
                        .post(&url)
                        .body("{}")
                        .send()
                        .await
                        .map_err(|e| e.to_string())
                },
                1,
            )
            .await;
            tokio::time::timeout(Duration::from_secs(2), server)
                .await
                .unwrap()
                .unwrap();
            let Some(expected) = expected else {
                assert_eq!(outcome, HookOutcome::Allow);
                continue;
            };
            assert!(
                matches!(outcome, HookOutcome::Failed { kind, .. } if kind == expected),
                "{outcome:?}"
            );
            for (source, closed) in [
                (HookSource::User, false),
                (HookSource::User, true),
                (HookSource::Managed, false),
            ] {
                let applied =
                    apply_failure_contract(policy_for_entry(Some(source), closed), outcome.clone());
                assert_eq!(
                    matches!(applied, HookOutcome::FailedClosed { .. }),
                    closed || source == HookSource::Managed
                );
            }
        }
    }

    #[tokio::test]
    async fn webhook_requires_a_public_https_destination() {
        cognia_net::proxy_config::apply_current(Default::default()).unwrap();
        let local = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", local.local_addr().unwrap());
        let outcome = run_webhook_handler(&url, &HashMap::new(), Some(1), "{}").await;
        assert!(matches!(
            outcome,
            HookOutcome::Failed {
                kind: crate::HookFailureKind::Network,
                ..
            }
        ));
        assert!(
            tokio::time::timeout(Duration::from_millis(10), local.accept())
                .await
                .is_err()
        );
    }

    #[test]
    fn body_parser_reuse_blocks_on_deny() {
        let outcome = super::super::command::parse_zero_exit_output(
            r#"{"permissionDecision":"deny","decisionReason":"nope"}"#,
        );
        assert!(matches!(outcome, HookOutcome::Block { .. }));
    }

    #[test]
    fn body_parser_reuse_plain_text_is_context() {
        let outcome = super::super::command::parse_zero_exit_output("extra ctx");
        match outcome {
            HookOutcome::AllowWithContext { additional_context } => {
                assert_eq!(additional_context, "extra ctx");
            }
            _ => panic!("expected AllowWithContext"),
        }
    }

    #[test]
    fn blocks_sensitive_payload_before_network_io() {
        assert!(contains_sensitive_data(
            r#"{"prompt":"contact alice@example.com"}"#
        ));
        assert!(contains_sensitive_data(
            r#"{"token":"sk-proj-abcdefghijklmnop"}"#
        ));
        assert!(!contains_sensitive_data(
            r#"{"prompt":"summarize the local design"}"#
        ));
    }
}
