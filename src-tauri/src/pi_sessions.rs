//! Desktop command shell for shared Pi session listing (`list_pi_sessions`, ADR-0119).
pub use cognia_agents::pi_sessions::*;

#[tauri::command]
pub fn list_pi_sessions(
    cwd: Option<String>,
    agent_dir: Option<String>,
    session_dir: Option<String>,
) -> Result<Vec<PiSessionRecord>, String> {
    list_pi_sessions_for_host(cwd.as_deref(), agent_dir.as_deref(), session_dir.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_forwards_cwd_and_prefers_the_explicit_session_directory() {
        let dir = tempfile::tempdir().unwrap();
        for id in ["alpha", "beta"] {
            std::fs::write(
                dir.path().join(format!("{id}.jsonl")),
                format!(r#"{{"type":"session","id":"{id}","cwd":"/work/{id}"}}"#),
            )
            .unwrap();
        }
        let sessions = list_pi_sessions(
            Some("/work/beta".into()),
            Some(dir.path().join("agent").to_str().unwrap().into()),
            Some(dir.path().to_str().unwrap().into()),
        )
        .unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "beta");
        assert!(list_pi_sessions(None, Some("relative-agent".into()), None).is_err());
    }
}
