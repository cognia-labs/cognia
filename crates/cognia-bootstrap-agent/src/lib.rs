//! Standalone bootstrap core. Does not require Tauri, Node, or the app runtime.

/// Versioned bootstrap task, model, context, tool, and limit configuration.
pub mod config;
/// Multi-turn interactive conversation loop with context pruning and compaction.
pub mod conversation;
/// Privacy-gated OpenAI-compatible Chat Completions transport and SSE parser.
pub mod model;
/// Single-shot task and environment initialization runner with readiness verification.
pub mod runner;
/// Locked append-safe JSONL conversation transcript persistence.
pub mod session;
/// Exclusive workspace state locking and content-hash reuse fingerprinting.
pub mod state;
/// Persistent process-group shell and symlink-confined workspace file editor tools.
pub mod tools;

#[cfg(test)]
mod tests {
    #[test]
    fn public_contract_is_versioned() {
        assert_eq!(
            crate::runner::ResultRecord::error("invalid-config").version,
            1
        );
    }
}
