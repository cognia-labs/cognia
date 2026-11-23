//! In-process metrics registry for perf spans — the data behind the Hotspots
//! table.
//!
//! Each distinct (`&'static str`) span name accumulates a [`SpanStats`] holding
//! count / error count / total / min / max plus a fixed-size latency
//! histogram for approximate p50 / p95. The bucket bounds come from the shared
//! contract `protocol/perf-histogram-buckets.json`, the same table the renderer
//! uses for capture frames, so a Hotspots bucket and a capture bucket cover the
//! same interval. Memory is bounded by the (small, curated) set of span names —
//! the registry never grows unboundedly the way a per-call list would.
//!
//! The global [`REGISTRY`] is written by [`super::span`] from anywhere in the
//! backend and read by the sampler + the `perf_hotspots` command.

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;

/// Exclusive upper bounds (µs) of every finite bucket. Bucket 0 is
/// `[0, UPPER_BOUNDS_US[0])`, bucket `i` is `[UPPER_BOUNDS_US[i-1],
/// UPPER_BOUNDS_US[i])`, and one overflow bucket covers everything from the last
/// bound up.
static UPPER_BOUNDS_US: Lazy<Vec<u64>> = Lazy::new(|| {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Contract {
        unit: String,
        upper_bounds: Vec<u64>,
    }
    let contract: Contract = serde_json::from_str(include_str!(
        "../../../protocol/perf-histogram-buckets.json"
    ))
    .expect("protocol/perf-histogram-buckets.json is a valid histogram contract");
    assert_eq!(
        contract.unit, "us",
        "histogram bounds must be in microseconds"
    );
    contract.upper_bounds
});

/// Process-global span registry. Lazy because `HashMap::new()` is not `const`.
pub static REGISTRY: Lazy<MetricsRegistry> = Lazy::new(MetricsRegistry::default);

/// Optional zero-dependency bridge for exporting each real observation. The
/// desktop shell installs it only when its `otel-export` feature is enabled.
pub type MetricsObserver = fn(&'static str, Duration, bool);
static METRICS_OBSERVER: OnceLock<MetricsObserver> = OnceLock::new();

pub fn set_metrics_observer(observer: MetricsObserver) -> Result<(), MetricsObserver> {
    METRICS_OBSERVER.set(observer)
}

/// Fixed-size latency histogram over microsecond durations, bucketed by the
/// shared contract bounds.
#[derive(Debug, Clone)]
pub struct Histogram {
    counts: Vec<u64>,
    count: u64,
}

impl Default for Histogram {
    fn default() -> Self {
        Self {
            counts: vec![0; UPPER_BOUNDS_US.len() + 1],
            count: 0,
        }
    }
}

/// Bucket index for a microsecond value; values at or past the last bound land
/// in the overflow bucket (`UPPER_BOUNDS_US.len()`).
fn bucket_index(micros: u64) -> usize {
    UPPER_BOUNDS_US.partition_point(|&upper| upper <= micros)
}

/// `[lower, upper)` of bucket `idx` in µs; `upper` is `None` for overflow.
fn bucket_range(idx: usize) -> (u64, Option<u64>) {
    let lower = if idx == 0 {
        0
    } else {
        UPPER_BOUNDS_US[idx - 1]
    };
    (lower, UPPER_BOUNDS_US.get(idx).copied())
}

/// One non-empty bucket, self-describing so a consumer never needs the bound
/// table to read it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistogramBucket {
    pub lower_us: u64,
    /// `None` (JSON `null`) marks the overflow bucket.
    pub upper_us: Option<u64>,
    pub count: u64,
}

/// A percentile read from the histogram. `at_least` is set when the quantile
/// fell in the overflow bucket: `micros` is then that bucket's lower bound and
/// the real value is at least that.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Quantile {
    pub micros: f64,
    pub at_least: bool,
}

impl Histogram {
    pub fn record_micros(&mut self, micros: u64) {
        self.counts[bucket_index(micros)] += 1;
        self.count += 1;
    }

    /// The non-empty buckets, lowest first.
    pub fn buckets(&self) -> Vec<HistogramBucket> {
        self.counts
            .iter()
            .enumerate()
            .filter(|(_, &count)| count > 0)
            .map(|(idx, &count)| {
                let (lower_us, upper_us) = bucket_range(idx);
                HistogramBucket {
                    lower_us,
                    upper_us,
                    count,
                }
            })
            .collect()
    }

    /// Approximate percentile (`q` in `[0, 1]`): the midpoint of the bucket the
    /// quantile falls into, clamped to the observed `[min_us, max_us]` so a
    /// single-valued span reports its exact value. `None` when empty.
    pub fn percentile(&self, q: f64, min_us: f64, max_us: f64) -> Option<Quantile> {
        if self.count == 0 {
            return None;
        }
        let target = (q.clamp(0.0, 1.0) * self.count as f64).ceil().max(1.0) as u64;
        let mut cumulative = 0u64;
        for (idx, &count) in self.counts.iter().enumerate() {
            cumulative += count;
            if cumulative < target {
                continue;
            }
            let (lower, upper) = bucket_range(idx);
            return Some(match upper {
                Some(upper) => Quantile {
                    micros: ((lower + upper) as f64 / 2.0).clamp(min_us, max_us),
                    at_least: false,
                },
                None => Quantile {
                    micros: lower as f64,
                    at_least: true,
                },
            });
        }
        unreachable!("cumulative count reaches the total")
    }
}

/// Live accumulator for one span name. Durations are kept in nanoseconds for
/// precision; the serialized snapshot converts to milliseconds.
#[derive(Debug, Clone, Default)]
pub struct SpanStats {
    pub count: u64,
    pub error_count: u64,
    pub total_ns: u128,
    pub min_ns: u64,
    pub max_ns: u64,
    pub last_ts_ms: i64,
    pub hist: Histogram,
}

impl SpanStats {
    fn observe(&mut self, ns: u64, ok: bool, now_ms: i64) {
        if self.count == 0 {
            self.min_ns = ns;
            self.max_ns = ns;
        } else {
            self.min_ns = self.min_ns.min(ns);
            self.max_ns = self.max_ns.max(ns);
        }
        self.count += 1;
        if !ok {
            self.error_count += 1;
        }
        self.total_ns += ns as u128;
        self.last_ts_ms = now_ms;
        self.hist.record_micros(ns / 1000);
    }
}

/// Serializable per-span row for the Hotspots table (camelCase to match the
/// project's `#[serde]` convention).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpanSnapshot {
    pub name: String,
    pub count: u64,
    pub error_count: u64,
    pub total_ms: f64,
    pub avg_ms: f64,
    pub min_ms: f64,
    pub max_ms: f64,
    pub p50_ms: f64,
    pub p95_ms: f64,
    /// `true` when p50 fell in the overflow bucket (the value is a lower bound).
    pub p50_at_least: bool,
    /// `true` when p95 fell in the overflow bucket (the value is a lower bound).
    pub p95_at_least: bool,
    pub last_ts_ms: i64,
    /// Non-empty latency buckets, lowest first, for the distribution sparkbar.
    pub buckets: Vec<HistogramBucket>,
}

fn ns_to_ms(ns: u64) -> f64 {
    ns as f64 / 1_000_000.0
}

impl SpanSnapshot {
    fn from_stats(name: &str, s: &SpanStats) -> Self {
        let total_ms = s.total_ns as f64 / 1_000_000.0;
        let (min_us, max_us) = (s.min_ns as f64 / 1000.0, s.max_ns as f64 / 1000.0);
        let quantile = |q| {
            s.hist.percentile(q, min_us, max_us).unwrap_or(Quantile {
                micros: 0.0,
                at_least: false,
            })
        };
        let (p50, p95) = (quantile(0.50), quantile(0.95));
        Self {
            name: name.to_string(),
            count: s.count,
            error_count: s.error_count,
            total_ms,
            avg_ms: if s.count > 0 {
                total_ms / s.count as f64
            } else {
                0.0
            },
            min_ms: ns_to_ms(s.min_ns),
            max_ms: ns_to_ms(s.max_ns),
            // Histogram percentiles are in µs → ms.
            p50_ms: p50.micros / 1000.0,
            p95_ms: p95.micros / 1000.0,
            p50_at_least: p50.at_least,
            p95_at_least: p95.at_least,
            last_ts_ms: s.last_ts_ms,
            buckets: s.hist.buckets(),
        }
    }
}

/// Thread-safe registry keyed by static span name.
pub struct MetricsRegistry {
    inner: Mutex<HashMap<&'static str, SpanStats>>,
}

impl Default for MetricsRegistry {
    fn default() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }
}

impl MetricsRegistry {
    pub fn record(&self, name: &'static str, elapsed: Duration, ok: bool) {
        let ns = elapsed.as_nanos().min(u64::MAX as u128) as u64;
        let now = super::now_ms();
        let mut map = self.inner.lock();
        map.entry(name).or_default().observe(ns, ok, now);
        drop(map);
        if let Some(observer) = METRICS_OBSERVER.get() {
            observer(name, elapsed, ok);
        }
    }

    /// Snapshot every span, sorted by total time descending (heaviest first) so
    /// the hotspot table opens on the costliest operation.
    pub fn snapshot(&self) -> Vec<SpanSnapshot> {
        let map = self.inner.lock();
        let mut rows: Vec<SpanSnapshot> = map
            .iter()
            .map(|(name, s)| SpanSnapshot::from_stats(name, s))
            .collect();
        rows.sort_by(|a, b| {
            b.total_ms
                .partial_cmp(&a.total_ms)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        rows
    }

    pub fn reset(&self) {
        self.inner.lock().clear();
    }

    pub fn len(&self) -> usize {
        self.inner.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.inner.lock().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FOUR_HOURS_US: u64 = 4 * 3600 * 1_000_000;

    #[test]
    fn contract_bounds_grow_by_the_documented_rule() {
        assert_eq!(UPPER_BOUNDS_US[0], 1);
        for pair in UPPER_BOUNDS_US.windows(2) {
            let (prev, next) = (pair[0], pair[1]);
            assert_eq!(next, (prev + 1).max((prev * 11).div_ceil(10)));
        }
        let last = *UPPER_BOUNDS_US.last().unwrap();
        assert!(last >= FOUR_HOURS_US);
        assert!(UPPER_BOUNDS_US[UPPER_BOUNDS_US.len() - 2] < FOUR_HOURS_US);
    }

    #[test]
    fn bucket_index_follows_the_contract_and_overflows() {
        assert_eq!(bucket_index(0), 0);
        assert_eq!(bucket_index(1), 1);
        assert_eq!(bucket_index(10), 10);
        // [11, 13) is one bucket.
        assert_eq!(bucket_index(11), bucket_index(12));
        assert_ne!(bucket_index(12), bucket_index(13));
        assert_eq!(bucket_index(u64::MAX), UPPER_BOUNDS_US.len());
        assert_eq!(bucket_range(UPPER_BOUNDS_US.len()).1, None);
    }

    /// ADR-0035 audit A06: the old 25 power-of-two buckets reported 33.55 s
    /// for 20 s, 60 s and 120 s spans alike.
    #[test]
    fn long_spans_keep_distinct_percentiles() {
        for secs in [20u64, 60, 120] {
            let r = MetricsRegistry::default();
            for _ in 0..100 {
                r.record("wait", Duration::from_secs(secs), true);
            }
            let row = &r.snapshot()[0];
            assert!((row.p95_ms - secs as f64 * 1000.0).abs() < 1e-6);
            assert!(!row.p95_at_least);
        }
        let mut h = Histogram::default();
        for secs in [20u64, 60, 120] {
            for _ in 0..30 {
                h.record_micros(secs * 1_000_000);
            }
        }
        let p95 = h.percentile(0.95, 20e6, 120e6).unwrap();
        assert!(
            (p95.micros - 120e6).abs() / 120e6 < 0.05,
            "p95 {}",
            p95.micros
        );
    }

    #[test]
    fn percentile_stays_within_five_percent_of_the_true_value() {
        for micros in [150u64, 1_000, 37_000, 2_500_000, 900_000_000] {
            let mut h = Histogram::default();
            h.record_micros(micros);
            h.record_micros(micros * 4);
            // Unclamped (wide min/max) so only bucket resolution is measured.
            let p = h.percentile(0.5, 0.0, f64::MAX).unwrap();
            assert!((p.micros - micros as f64).abs() / micros as f64 <= 0.05);
        }
    }

    #[test]
    fn overflow_percentile_is_a_lower_bound() {
        let mut h = Histogram::default();
        h.record_micros(5 * 3600 * 1_000_000);
        let p = h.percentile(0.95, 0.0, f64::MAX).unwrap();
        assert!(p.at_least);
        assert_eq!(p.micros, *UPPER_BOUNDS_US.last().unwrap() as f64);
    }

    #[test]
    fn empty_histogram_has_no_percentile() {
        assert_eq!(Histogram::default().percentile(0.95, 0.0, 0.0), None);
    }

    #[test]
    fn record_accumulates_count_total_and_extremes() {
        let r = MetricsRegistry::default();
        r.record("op", Duration::from_millis(10), true);
        r.record("op", Duration::from_millis(30), false);
        let snap = r.snapshot();
        assert_eq!(snap.len(), 1);
        let row = &snap[0];
        assert_eq!(row.count, 2);
        assert_eq!(row.error_count, 1);
        assert!((row.total_ms - 40.0).abs() < 0.5);
        assert!((row.avg_ms - 20.0).abs() < 0.5);
        assert!((row.min_ms - 10.0).abs() < 0.5);
        assert!((row.max_ms - 30.0).abs() < 0.5);
    }

    #[test]
    fn snapshot_sorts_by_total_descending() {
        let r = MetricsRegistry::default();
        r.record("cheap", Duration::from_millis(1), true);
        r.record("expensive", Duration::from_millis(100), true);
        let snap = r.snapshot();
        assert_eq!(snap[0].name, "expensive");
        assert_eq!(snap[1].name, "cheap");
    }

    #[test]
    fn snapshot_exposes_only_non_empty_buckets() {
        let r = MetricsRegistry::default();
        for _ in 0..5 {
            r.record("op", Duration::from_millis(1), true);
        }
        r.record("op", Duration::from_millis(40), true);
        let row = &r.snapshot()[0];
        assert_eq!(row.buckets.len(), 2);
        assert_eq!(row.buckets.iter().map(|b| b.count).sum::<u64>(), 6);
        assert!(row.buckets[0].lower_us <= 1000 && row.buckets[0].upper_us > Some(1000));
    }

    #[test]
    fn span_snapshot_serializes_self_describing_buckets() {
        let r = MetricsRegistry::default();
        r.record("op", Duration::from_millis(2), true);
        let json = serde_json::to_string(&r.snapshot()[0]).unwrap();
        assert!(json.contains("\"buckets\":[{\"lowerUs\":"), "{json}");
        assert!(json.contains("\"p95AtLeast\":false"), "{json}");
    }

    #[test]
    fn reset_clears_all_spans() {
        let r = MetricsRegistry::default();
        r.record("op", Duration::from_millis(1), true);
        assert_eq!(r.len(), 1);
        r.reset();
        assert!(r.is_empty());
    }
}
