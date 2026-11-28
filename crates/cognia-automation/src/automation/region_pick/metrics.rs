//! The P0 timings of one picker session (region picker plan §6 诊断): how
//! long the freeze took, how long until the person saw the frozen display
//! (budget 300 ms, §3), how fast hover answers came back, how long a confirm
//! took, and how much memory the host held.
//!
//! The shell records into a [`SessionMetrics`] as the session runs and logs
//! [`SessionMetrics::summary`] once, on the session's end line. Like every
//! picker log line it carries numbers only: no image, window title or control
//! text. The other half of the P0 set, confirm to draft, is measured where the
//! draft is: `lib/chat/desktop-region-delivery.ts`.

use std::time::Duration;

use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

/// How a hover query ended, as far as its timing is concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HoverOutcome {
    Element,
    Window,
    Nothing,
    /// Superseded by a newer point, or answered after the display changed:
    /// counted, but kept out of the latency figures.
    Dropped,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct HoverStats {
    elements: u32,
    windows: u32,
    nothing: u32,
    dropped: u32,
    total: Duration,
    slowest: Duration,
}

impl HoverStats {
    fn answered(&self) -> u32 {
        self.elements + self.windows + self.nothing
    }
}

/// One session's figures. Every field is optional because a session can end
/// before it gets that far (a refused confirm, a cancel before the reveal).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SessionMetrics {
    freeze: Option<Duration>,
    first_reveal: Option<Duration>,
    follows: u32,
    slowest_follow: Option<Duration>,
    hover: HoverStats,
    confirm: Option<Duration>,
    frozen_bytes: u64,
    overlay_frame_bytes: u64,
    host_memory_start: Option<u64>,
    host_memory_peak: Option<u64>,
}

impl SessionMetrics {
    /// Capturing the first display and listing its windows. Later freezes
    /// (the pointer moving to another display) are [`Self::follow_revealed`].
    pub fn froze(&mut self, took: Duration, width: u32, height: u32) {
        self.freeze.get_or_insert(took);
        self.frozen(width, height);
    }

    /// Another display was frozen. Only its size is recorded here; its
    /// latency is [`Self::follow_revealed`].
    pub fn frozen(&mut self, width: u32, height: u32) {
        let rgba = u64::from(width) * u64::from(height) * 4;
        self.frozen_bytes = self.frozen_bytes.max(rgba);
    }

    /// The overlay showed the first frozen display, `since_start` after the
    /// start request reached the host.
    pub fn revealed_first(&mut self, since_start: Duration) {
        self.first_reveal.get_or_insert(since_start);
    }

    /// The overlay showed another display, `took` after it asked to follow
    /// the pointer there.
    pub fn follow_revealed(&mut self, took: Duration) {
        self.follows += 1;
        self.slowest_follow = Some(
            self.slowest_follow
                .map_or(took, |slowest| slowest.max(took)),
        );
    }

    pub fn hovered(&mut self, outcome: HoverOutcome, took: Duration) {
        let stats = &mut self.hover;
        match outcome {
            HoverOutcome::Element => stats.elements += 1,
            HoverOutcome::Window => stats.windows += 1,
            HoverOutcome::Nothing => stats.nothing += 1,
            HoverOutcome::Dropped => {
                stats.dropped += 1;
                return;
            }
        }
        stats.total += took;
        stats.slowest = stats.slowest.max(took);
    }

    /// Cropping (and, for a reference, resolving the control) took `took`.
    pub fn confirmed(&mut self, took: Duration) {
        self.confirm = Some(took);
    }

    /// The encoded frame the overlay loaded.
    pub fn overlay_frame(&mut self, bytes: usize) {
        self.overlay_frame_bytes = self.overlay_frame_bytes.max(bytes as u64);
    }

    /// The host process's resident memory at one tick.
    pub fn host_memory(&mut self, bytes: u64) {
        self.host_memory_start.get_or_insert(bytes);
        self.host_memory_peak = Some(self.host_memory_peak.map_or(bytes, |peak| peak.max(bytes)));
    }

    /// `key=value` pairs for the session's end line; `-` where a figure was
    /// never reached.
    pub fn summary(&self) -> String {
        let ms = |value: Option<Duration>| {
            value.map_or_else(|| "-".to_string(), |value| value.as_millis().to_string())
        };
        let mib = |bytes: u64| format!("{:.1}", bytes as f64 / (1024.0 * 1024.0));
        let answered = self.hover.answered();
        let mean = (answered > 0).then(|| self.hover.total / answered);
        let slowest = (answered > 0).then_some(self.hover.slowest);
        format!(
            "freeze_ms={} reveal_ms={} follows={} follow_max_ms={} hovers={} hover_element={} \
             hover_window={} hover_none={} hover_dropped={} hover_mean_ms={} hover_max_ms={} \
             confirm_ms={} frozen_mib={} overlay_frame_mib={} host_mib_start={} host_mib_peak={}",
            ms(self.freeze),
            ms(self.first_reveal),
            self.follows,
            ms(self.slowest_follow),
            answered,
            self.hover.elements,
            self.hover.windows,
            self.hover.nothing,
            self.hover.dropped,
            ms(mean),
            ms(slowest),
            ms(self.confirm),
            mib(self.frozen_bytes),
            mib(self.overlay_frame_bytes),
            self.host_memory_start.map_or_else(|| "-".into(), mib),
            self.host_memory_peak.map_or_else(|| "-".into(), mib),
        )
    }
}

/// Reads this process's resident memory. Keeps its `System` between reads
/// and refreshes only this process's memory, but sysinfo still walks the
/// process table to find it (a pid list on macOS, a Toolhelp snapshot on
/// Windows): a few milliseconds at most, so the shell samples about once a
/// second. It measures the host process only; the overlay's decoded frame
/// lives in the webview's own process.
pub struct HostMemorySampler {
    system: System,
    pid: Pid,
}

impl Default for HostMemorySampler {
    fn default() -> Self {
        Self::new()
    }
}

impl HostMemorySampler {
    pub fn new() -> Self {
        Self {
            system: System::new(),
            pid: Pid::from_u32(std::process::id()),
        }
    }

    /// Bytes resident now, or `None` when the platform will not say.
    pub fn sample(&mut self) -> Option<u64> {
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[self.pid]),
            true,
            ProcessRefreshKind::nothing().with_memory(),
        );
        self.system
            .process(self.pid)
            .map(|process| process.memory())
            .filter(|bytes| *bytes > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(value: u64) -> Duration {
        Duration::from_millis(value)
    }

    #[test]
    fn an_untouched_session_reports_dashes_not_zeros() {
        let summary = SessionMetrics::default().summary();
        assert!(summary.starts_with("freeze_ms=- reveal_ms=- follows=0 follow_max_ms=- hovers=0"));
        assert!(summary.contains("hover_mean_ms=- hover_max_ms=- confirm_ms=-"));
        assert!(summary.ends_with("host_mib_start=- host_mib_peak=-"));
    }

    #[test]
    fn the_first_freeze_and_reveal_are_the_ones_the_person_waited_for() {
        let mut metrics = SessionMetrics::default();
        metrics.froze(ms(120), 2880, 1800);
        metrics.revealed_first(ms(240));
        // A second display later must not overwrite the entry latency.
        metrics.froze(ms(900), 5120, 2880);
        metrics.revealed_first(ms(2000));
        metrics.follow_revealed(ms(310));
        metrics.follow_revealed(ms(180));
        let summary = metrics.summary();
        assert!(summary.contains("freeze_ms=120 reveal_ms=240 follows=2 follow_max_ms=310"));
        // The largest display decides what the host held: 5120 × 2880 × 4.
        assert!(summary.contains("frozen_mib=56.2"), "{summary}");
    }

    #[test]
    fn dropped_hovers_are_counted_but_kept_out_of_the_latency() {
        let mut metrics = SessionMetrics::default();
        metrics.hovered(HoverOutcome::Element, ms(10));
        metrics.hovered(HoverOutcome::Window, ms(30));
        metrics.hovered(HoverOutcome::Nothing, ms(2));
        metrics.hovered(HoverOutcome::Dropped, ms(5000));
        let summary = metrics.summary();
        assert!(
            summary.contains(
                "hovers=3 hover_element=1 hover_window=1 hover_none=1 hover_dropped=1 \
             hover_mean_ms=14 hover_max_ms=30"
            ),
            "{summary}"
        );
    }

    #[test]
    fn memory_keeps_the_first_reading_and_the_peak() {
        let mut metrics = SessionMetrics::default();
        let mib = 1024 * 1024;
        metrics.host_memory(300 * mib);
        metrics.host_memory(420 * mib);
        metrics.host_memory(350 * mib);
        metrics.overlay_frame(3 * mib as usize);
        metrics.confirmed(ms(45));
        let summary = metrics.summary();
        assert!(summary.contains("confirm_ms=45 frozen_mib=0.0 overlay_frame_mib=3.0"));
        assert!(
            summary.ends_with("host_mib_start=300.0 host_mib_peak=420.0"),
            "{summary}"
        );
    }

    #[test]
    fn the_summary_carries_numbers_only() {
        let mut metrics = SessionMetrics::default();
        metrics.froze(ms(1), 10, 10);
        metrics.hovered(HoverOutcome::Element, ms(1));
        for pair in metrics.summary().split(' ') {
            let (key, value) = pair.split_once('=').expect("key=value");
            assert!(
                key.chars().all(|c| c.is_ascii_lowercase() || c == '_'),
                "{key}"
            );
            assert!(value == "-" || value.parse::<f64>().is_ok(), "{pair}");
        }
    }

    #[test]
    fn the_sampler_reads_this_process() {
        let mut sampler = HostMemorySampler::new();
        let bytes = sampler
            .sample()
            .expect("the test process has resident memory");
        assert!(bytes > 1024 * 1024);
    }
}
