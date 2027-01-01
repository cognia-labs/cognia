//! Bounded per-route production latency histograms for the AI Gateway.
//!
//! Uses single-lock snapshots (matching `cognia-companion`'s Prometheus pattern)
//! so concurrent scrapes always observe monotonic cumulative buckets and
//! `+Inf == _count`, with strictly normalized route templates (no raw URLs or IDs).

use std::collections::BTreeMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

pub const GATEWAY_LATENCY_BUCKETS_SECONDS: [f64; 12] = [
    0.01, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 120.0,
];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct GatewayHistogramSnapshot {
    pub buckets: [u64; GATEWAY_LATENCY_BUCKETS_SECONDS.len() + 1],
    pub count: u64,
    pub sum_micros: u64,
    pub overflow_count: u64,
}

impl GatewayHistogramSnapshot {
    fn observe(&mut self, elapsed: Duration) {
        let secs = elapsed.as_secs_f64();
        let micros = elapsed.as_micros().min(u64::MAX as u128) as u64;
        for (index, bound) in GATEWAY_LATENCY_BUCKETS_SECONDS.iter().enumerate() {
            if secs <= *bound {
                self.buckets[index] += 1;
            }
        }
        if secs > *GATEWAY_LATENCY_BUCKETS_SECONDS.last().unwrap() {
            self.overflow_count += 1;
        }
        self.buckets[GATEWAY_LATENCY_BUCKETS_SECONDS.len()] += 1;
        self.count += 1;
        self.sum_micros = self.sum_micros.saturating_add(micros);
    }

    fn render(&self, metric_name: &str, labels: &str, out: &mut String) {
        for (index, bound) in GATEWAY_LATENCY_BUCKETS_SECONDS.iter().enumerate() {
            out.push_str(&format!(
                "{metric_name}_bucket{{{labels},le=\"{bound}\"}} {}\n",
                self.buckets[index]
            ));
        }
        out.push_str(&format!(
            "{metric_name}_bucket{{{labels},le=\"+Inf\"}} {}\n",
            self.buckets[GATEWAY_LATENCY_BUCKETS_SECONDS.len()]
        ));
        out.push_str(&format!(
            "{metric_name}_sum{{{labels}}} {:.6}\n",
            self.sum_micros as f64 / 1_000_000.0
        ));
        out.push_str(&format!(
            "{metric_name}_count{{{labels}}} {}\n",
            self.count
        ));
    }
}

/// Map an inbound path to a strictly bounded route template label.
pub fn normalize_route(path: &str) -> &'static str {
    let path = path.split('?').next().unwrap_or(path);
    match path {
        "/v1/chat/completions" => "/v1/chat/completions",
        "/v1/messages" => "/v1/messages",
        "/v1/messages/count_tokens" => "/v1/messages/count_tokens",
        _ if path.starts_with("/v1/messages/") => "/v1/messages/*",
        "/v1/embeddings" => "/v1/embeddings",
        "/v1/responses" => "/v1/responses",
        "/v1/systemone" => "/v1/systemone",
        "/v1/models" => "/v1/models",
        "/v1/videos" => "/v1/videos",
        "/v1/images/generations" => "/v1/images/generations",
        "/v1/images/edits" => "/v1/images/edits",
        "/v1/rerank" => "/v1/rerank",
        "/v1beta/models" => "/v1beta/models",
        "/api/chat" => "/api/chat",
        "/api/generate" => "/api/generate",
        "/api/tags" => "/api/tags",
        "/api/version" => "/api/version",
        "/api/show" => "/api/show",
        _ if path.starts_with("/v1/models/") => "/v1/models/:model",
        _ if path.starts_with("/v1/videos/") && path.ends_with("/content") => {
            "/v1/videos/:id/content"
        }
        _ if path.starts_with("/v1/videos/") => "/v1/videos/:id",
        _ if path.starts_with("/v1/audio/") => "/v1/audio/:action",
        _ if path.starts_with("/v1beta/models/") && path.ends_with(":countTokens") => {
            "/v1beta/models/:model:countTokens"
        }
        _ if path.starts_with("/v1beta/models/") && path.ends_with(":streamGenerateContent") => {
            "/v1beta/models/:model:streamGenerateContent"
        }
        _ if path.starts_with("/v1beta/models/") && path.ends_with(":generateContent") => {
            "/v1beta/models/:model:generateContent"
        }
        _ if path.starts_with("/v1beta/models/") => "/v1beta/models/:action",
        _ if path.starts_with("/v1alpha/models/") => "/v1alpha/models/:action",
        _ if path.starts_with("/v1/runs") => "/v1/runs",
        _ => "/other",
    }
}

#[derive(Clone, Debug, Default)]
pub struct GatewayMetricsSnapshot {
    pub requests: BTreeMap<(&'static str, &'static str), GatewayHistogramSnapshot>,
    pub queue_wait: BTreeMap<&'static str, GatewayHistogramSnapshot>,
    pub upstream_headers: BTreeMap<(&'static str, &'static str), GatewayHistogramSnapshot>,
    pub first_content: BTreeMap<&'static str, GatewayHistogramSnapshot>,
    pub stream_duration: BTreeMap<(&'static str, &'static str), GatewayHistogramSnapshot>,
}

/// Usage that could not be written is not lost while the process lives, so a
/// failure is only visible here and in the log.
static USAGE_SAVE_FAILURES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static USAGE_UNSAVED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn record_usage_save(saved: bool) {
    use std::sync::atomic::Ordering::Relaxed;
    if !saved {
        USAGE_SAVE_FAILURES.fetch_add(1, Relaxed);
    }
    USAGE_UNSAVED.store(!saved, Relaxed);
}

static GATEWAY_METRICS: LazyLock<Mutex<GatewayMetricsSnapshot>> =
    LazyLock::new(|| Mutex::new(GatewayMetricsSnapshot::default()));

fn lock_metrics() -> std::sync::MutexGuard<'static, GatewayMetricsSnapshot> {
    GATEWAY_METRICS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub fn record_request(route: &str, outcome: &'static str, elapsed: Duration) {
    lock_metrics()
        .requests
        .entry((normalize_route(route), outcome))
        .or_default()
        .observe(elapsed);
}

pub fn record_queue_wait(route: &str, elapsed: Duration) {
    lock_metrics()
        .queue_wait
        .entry(normalize_route(route))
        .or_default()
        .observe(elapsed);
}

pub fn record_upstream_headers(route: &str, outcome: &'static str, elapsed: Duration) {
    lock_metrics()
        .upstream_headers
        .entry((normalize_route(route), outcome))
        .or_default()
        .observe(elapsed);
}

pub fn record_first_content(route: &str, elapsed: Duration) {
    lock_metrics()
        .first_content
        .entry(normalize_route(route))
        .or_default()
        .observe(elapsed);
}

pub fn record_stream_duration(route: &str, outcome: &'static str, elapsed: Duration) {
    lock_metrics()
        .stream_duration
        .entry((normalize_route(route), outcome))
        .or_default()
        .observe(elapsed);
}

pub fn snapshot() -> GatewayMetricsSnapshot {
    lock_metrics().clone()
}

/// Append Gateway production route histograms in Prometheus text exposition format.
pub fn render_prometheus(out: &mut String) {
    let snap = snapshot();
    out.push_str(
        "# HELP cognia_gateway_request_duration_seconds Logical gateway request duration from ingress to final response or stream terminal, by route template and outcome.\n",
    );
    out.push_str("# TYPE cognia_gateway_request_duration_seconds histogram\n");
    for ((route, outcome), hist) in &snap.requests {
        let labels = format!("route=\"{route}\",outcome=\"{outcome}\"");
        hist.render("cognia_gateway_request_duration_seconds", &labels, out);
    }
    out.push_str(
        "# HELP cognia_gateway_request_duration_overflow_total Gateway request observations exceeding the highest finite latency bucket (120s).\n",
    );
    out.push_str("# TYPE cognia_gateway_request_duration_overflow_total counter\n");
    for ((route, outcome), hist) in &snap.requests {
        out.push_str(&format!(
            "cognia_gateway_request_duration_overflow_total{{route=\"{route}\",outcome=\"{outcome}\"}} {}\n",
            hist.overflow_count
        ));
    }

    out.push_str(
        "# HELP cognia_gateway_queue_wait_seconds Candidate concurrency-slot queue wait time per route.\n",
    );
    out.push_str("# TYPE cognia_gateway_queue_wait_seconds histogram\n");
    for (route, hist) in &snap.queue_wait {
        let labels = format!("route=\"{route}\"");
        hist.render("cognia_gateway_queue_wait_seconds", &labels, out);
    }

    out.push_str(
        "# HELP cognia_gateway_upstream_headers_seconds Time until upstream response headers arrive (TTFB) per route and attempt outcome.\n",
    );
    out.push_str("# TYPE cognia_gateway_upstream_headers_seconds histogram\n");
    for ((route, outcome), hist) in &snap.upstream_headers {
        let labels = format!("route=\"{route}\",outcome=\"{outcome}\"");
        hist.render("cognia_gateway_upstream_headers_seconds", &labels, out);
    }

    out.push_str(
        "# HELP cognia_gateway_first_content_seconds Time from gateway ingress to first non-empty content/tool delta chunk (TTFT), ignoring heartbeats and metadata.\n",
    );
    out.push_str("# TYPE cognia_gateway_first_content_seconds histogram\n");
    for (route, hist) in &snap.first_content {
        let labels = format!("route=\"{route}\"");
        hist.render("cognia_gateway_first_content_seconds", &labels, out);
    }

    out.push_str(
        "# HELP cognia_gateway_stream_duration_seconds Full streaming response duration from ingress to stream terminal, by route and terminal outcome.\n",
    );
    out.push_str("# TYPE cognia_gateway_stream_duration_seconds histogram\n");
    for ((route, outcome), hist) in &snap.stream_duration {
        let labels = format!("route=\"{route}\",outcome=\"{outcome}\"");
        hist.render("cognia_gateway_stream_duration_seconds", &labels, out);
    }
    out.push_str(
        "# HELP cognia_gateway_stream_duration_overflow_total Gateway stream observations exceeding the highest finite latency bucket (120s).\n",
    );
    out.push_str("# TYPE cognia_gateway_stream_duration_overflow_total counter\n");
    for ((route, outcome), hist) in &snap.stream_duration {
        out.push_str(&format!(
            "cognia_gateway_stream_duration_overflow_total{{route=\"{route}\",outcome=\"{outcome}\"}} {}\n",
            hist.overflow_count
        ));
    }

    use std::sync::atomic::Ordering::Relaxed;
    out.push_str(
        "# HELP cognia_gateway_usage_save_failures_total Writes of API key, ticket or member usage that failed.\n",
    );
    out.push_str("# TYPE cognia_gateway_usage_save_failures_total counter\n");
    out.push_str(&format!(
        "cognia_gateway_usage_save_failures_total {}\n",
        USAGE_SAVE_FAILURES.load(Relaxed)
    ));
    out.push_str(
        "# HELP cognia_gateway_usage_unsaved 1 while usage is held only in memory because the last write failed.\n",
    );
    out.push_str("# TYPE cognia_gateway_usage_unsaved gauge\n");
    out.push_str(&format!(
        "cognia_gateway_usage_unsaved {}\n",
        u8::from(USAGE_UNSAVED.load(Relaxed))
    ));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_normalization_bounds_dynamic_segments() {
        assert_eq!(normalize_route("/v1/chat/completions"), "/v1/chat/completions");
        assert_eq!(
            normalize_route("/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"),
            "/v1beta/models/:model:streamGenerateContent"
        );
        assert_eq!(
            normalize_route("/v1beta/models/gemini-2.5-pro:countTokens"),
            "/v1beta/models/:model:countTokens"
        );
        assert_eq!(
            normalize_route("/v1/videos/vid_secret_123/content"),
            "/v1/videos/:id/content"
        );
        assert_eq!(normalize_route("/v1/images/edits"), "/v1/images/edits");
        assert_eq!(normalize_route("/v1/rerank"), "/v1/rerank");
        assert_eq!(normalize_route("/v1/systemone"), "/v1/systemone");
        assert_eq!(normalize_route("/v1beta/models"), "/v1beta/models");
        assert_eq!(
            normalize_route("/v1beta/models/gemini-2.5-pro:generateContent"),
            "/v1beta/models/:model:generateContent"
        );
        assert_eq!(
            normalize_route("/v1alpha/models/gemini-exp:generateContent"),
            "/v1alpha/models/:action"
        );
        assert_eq!(normalize_route("/api/version"), "/api/version");
        assert_eq!(normalize_route("/api/show"), "/api/show");
        assert_eq!(normalize_route("/v1/unknown/arbitrary-id"), "/other");
    }

    #[test]
    fn renders_consistent_per_route_stage_histograms() {
        record_queue_wait("/v1/chat/completions", Duration::from_millis(12));
        record_upstream_headers("/v1/chat/completions", "ok", Duration::from_millis(85));
        record_first_content("/v1/chat/completions", Duration::from_millis(140));
        record_stream_duration("/v1/chat/completions", "complete", Duration::from_secs(150));
        record_request("/v1/chat/completions", "complete", Duration::from_secs(150));

        let mut text = String::new();
        render_prometheus(&mut text);
        assert!(text.contains("cognia_gateway_request_duration_seconds_count{route=\"/v1/chat/completions\",outcome=\"complete\"}"));
        assert!(text.contains("cognia_gateway_request_duration_overflow_total{route=\"/v1/chat/completions\",outcome=\"complete\"}"));
        assert!(text.contains("cognia_gateway_queue_wait_seconds_count{route=\"/v1/chat/completions\"}"));
        assert!(text.contains("cognia_gateway_upstream_headers_seconds_count{route=\"/v1/chat/completions\",outcome=\"ok\"}"));
        assert!(text.contains("cognia_gateway_first_content_seconds_count{route=\"/v1/chat/completions\"}"));
        assert!(text.contains("cognia_gateway_stream_duration_seconds_count{route=\"/v1/chat/completions\",outcome=\"complete\"}"));
        assert!(text.contains("cognia_gateway_stream_duration_overflow_total{route=\"/v1/chat/completions\",outcome=\"complete\"}"));
    }

    #[test]
    fn normalizes_anthropic_messages_subpaths_without_shadowing_count_tokens() {
        assert_eq!(normalize_route("/v1/messages"), "/v1/messages");
        assert_eq!(
            normalize_route("/v1/messages/count_tokens"),
            "/v1/messages/count_tokens"
        );
        assert_eq!(normalize_route("/v1/messages/sub/path"), "/v1/messages/*");
    }
}
