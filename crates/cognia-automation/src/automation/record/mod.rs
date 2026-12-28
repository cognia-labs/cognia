//! Record-and-replay skill recorder.
//!
//! Observes desktop interactions (clicks / key runs / scrolls) during a
//! consented session, enriching each with a screenshot + the accessibility
//! element under the cursor (reusing the automation worker), into a bundle on
//! disk. The renderer turns the bundle into a generated Skill
//! (`lib/skills/recording/`). Replay is agentic via the existing computer-use
//! tools — this is not a deterministic event recorder.
//!
//! The global input hook is implemented for Windows (`hook_win`, low-level
//! `WH_*` hooks) and macOS (`hook_mac`, CGEventTap — needs Accessibility /
//! Input Monitoring permission); other platforms degrade gracefully
//! (`hook_stub` returns Unsupported).

pub mod assets;
pub mod coalesce;
pub mod commands;
mod commit;
pub mod desktop;
pub mod events;
mod intake;
pub mod journal;
pub mod limits;
pub mod ocr_fallback;
pub mod plugin_facts;
pub mod preflight;
pub mod scope;
pub mod secure_input;
pub mod session;
#[cfg(test)]
#[path = "test_rig.rs"]
mod test_rig;
