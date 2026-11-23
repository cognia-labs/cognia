//! Latency distributions for the load report, on the shared bucket table
//! (`protocol/perf-histogram-buckets.json`, through `cognia-instrument`).
//! Quantiles come from the merged histogram and are marked `at_least` when
//! they fall in the overflow bucket (ADR-0035, 2026-11-23).

use std::time::Duration;

use cognia_instrument::registry::Histogram;

use super::load_contract::{Latency, LatencyBucket, Quantile};

#[derive(Clone, Debug, Default)]
pub struct LatencyRecorder {
    histogram: Histogram,
    count: u64,
    min_us: f64,
    max_us: f64,
}

impl LatencyRecorder {
    pub fn record_us(&mut self, micros: f64) {
        let micros = micros.max(0.0);
        self.histogram.record_micros(micros.round() as u64);
        if self.count == 0 {
            self.min_us = micros;
            self.max_us = micros;
        } else {
            self.min_us = self.min_us.min(micros);
            self.max_us = self.max_us.max(micros);
        }
        self.count += 1;
    }

    pub fn record(&mut self, duration: Duration) {
        self.record_us(duration.as_secs_f64() * 1_000_000.0);
    }

    fn quantile(&self, q: f64) -> Option<Quantile> {
        self.histogram
            .percentile(q, self.min_us, self.max_us)
            .map(|quantile| Quantile {
                us: quantile.micros,
                at_least: quantile.at_least,
            })
    }

    pub fn summary(&self) -> Latency {
        let has = self.count > 0;
        Latency {
            count: self.count,
            min_us: has.then_some(self.min_us),
            max_us: has.then_some(self.max_us),
            p50: self.quantile(0.50),
            p95: self.quantile(0.95),
            p99: self.quantile(0.99),
            buckets: self
                .histogram
                .buckets()
                .into_iter()
                .map(|bucket| LatencyBucket {
                    lower_us: bucket.lower_us,
                    upper_us: bucket.upper_us,
                    count: bucket.count,
                })
                .collect(),
        }
    }

    /// The summary, or `None` without samples: a distribution of completed
    /// requests is absent, not zero, when nothing completed.
    pub fn summary_or_none(&self) -> Option<Latency> {
        (self.count > 0).then(|| self.summary())
    }
}
