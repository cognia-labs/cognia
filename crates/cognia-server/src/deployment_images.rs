//! A production deployment runs only images pinned by digest (F05).
//!
//! The production Compose overlays name every image the stack runs, one
//! variable each (`COGNIA_DEPLOYMENT_IMAGE_<NAME>`, so each overlay adds its
//! own), and set [`REQUIRE_PINNED_IMAGES_ENV`]. With that set, `serve` refuses
//! to start while any of them, or any image the server itself launches (the
//! runner, the workspace runtime, the agent bundles), is a tag rather than a
//! `@sha256:` digest: a tag can move, so the same files would run different
//! code on the next pull, and a rollback would not return to what ran.
//!
//! The same flag makes the agent bundle required while the sandbox pool is
//! on (F06): without one no task container starts, so the built-in Bash,
//! Edit and Write tools of every dispatched run are refused while the Host
//! reports ready. A production stack that wants no sandbox says so with
//! `COGNIA_SANDBOX_POOL_ENABLED=false`.
//!
//! Without the flag nothing is checked: a development stack runs tags.

use cognia_environment::image::ImageReference;

/// Set to `true` by the production overlays.
pub const REQUIRE_PINNED_IMAGES_ENV: &str = "COGNIA_REQUIRE_PINNED_IMAGES";
/// One variable per image the deployment runs.
pub const DEPLOYMENT_IMAGE_ENV_PREFIX: &str = "COGNIA_DEPLOYMENT_IMAGE_";
/// Images the server launches itself, which the same rule covers.
const LAUNCHED_IMAGE_ENVS: [&str; 2] = ["COGNIA_RUNNER_IMAGE", "COGNIA_WORKSPACE_RUNTIME_IMAGE"];
/// Optional: blank means none.
const AGENT_BUNDLE_IMAGE_ENV: &str = "COGNIA_AGENT_BUNDLE_IMAGE";
/// Optional, comma-separated.
const AGENT_BUNDLE_RETAINED_IMAGES_ENV: &str = "COGNIA_AGENT_BUNDLE_RETAINED_IMAGES";
/// The sandbox pool switch, read as the environment baseline reads it.
const SANDBOX_POOL_ENABLED_ENV: &str = "COGNIA_SANDBOX_POOL_ENABLED";

/// Why the deployment may not start, one line per image; empty when it may.
/// `vars` is the process environment.
pub fn unpinned_images(vars: impl IntoIterator<Item = (String, String)>) -> Vec<String> {
    let vars: std::collections::BTreeMap<String, String> = vars.into_iter().collect();
    let required = vars
        .get(REQUIRE_PINNED_IMAGES_ENV)
        .is_some_and(|value| matches!(value.trim(), "true" | "1"));
    if !required {
        return Vec::new();
    }
    let mut issues = Vec::new();
    let check = |variable: &str, value: &str| match ImageReference::parse(value) {
        Ok(reference) if reference.is_pinned() => None,
        Ok(_) => Some(format!(
            "{variable}={value:?} is a tag, not a @sha256: digest"
        )),
        Err(error) => Some(format!("{variable}={value:?}: {error}")),
    };
    let declared: Vec<(&String, &String)> = vars
        .iter()
        .filter(|(name, _)| name.starts_with(DEPLOYMENT_IMAGE_ENV_PREFIX))
        .collect();
    if declared.is_empty() {
        issues.push(format!(
            "{REQUIRE_PINNED_IMAGES_ENV} is set but no {DEPLOYMENT_IMAGE_ENV_PREFIX}* variable names the deployment's images"
        ));
    }
    issues.extend(
        declared
            .into_iter()
            .filter_map(|(name, value)| check(name, value)),
    );
    for name in LAUNCHED_IMAGE_ENVS {
        match vars.get(name) {
            Some(value) => issues.extend(check(name, value)),
            None => issues.push(format!("{name} is not set")),
        }
    }
    let pool_on = vars.get(SANDBOX_POOL_ENABLED_ENV).is_some_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    });
    match vars
        .get(AGENT_BUNDLE_IMAGE_ENV)
        .filter(|value| !value.trim().is_empty())
    {
        Some(value) => issues.extend(check(AGENT_BUNDLE_IMAGE_ENV, value)),
        None if pool_on => issues.push(format!(
            "{SANDBOX_POOL_ENABLED_ENV} is on but {AGENT_BUNDLE_IMAGE_ENV} is empty: no task container could start, so dispatched runs would lose their Bash, Edit and Write tools; set a digest-pinned bundle, or {SANDBOX_POOL_ENABLED_ENV}=false"
        )),
        None => {}
    }
    if let Some(list) = vars.get(AGENT_BUNDLE_RETAINED_IMAGES_ENV) {
        for item in list
            .split(',')
            .map(str::trim)
            .filter(|item| !item.is_empty())
        {
            issues.extend(check(AGENT_BUNDLE_RETAINED_IMAGES_ENV, item));
        }
    }
    issues
}

/// [`unpinned_images`] over this process's environment, as the error `serve`
/// stops with.
pub fn check_environment() -> Result<(), String> {
    let issues = unpinned_images(std::env::vars());
    if issues.is_empty() {
        return Ok(());
    }
    Err(format!(
        "this production deployment runs images that are not pinned by digest ({REQUIRE_PINNED_IMAGES_ENV} is set):\n  {}",
        issues.join("\n  ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pinned(name: &str) -> String {
        format!("ghcr.io/cognia-labs/{name}@sha256:{}", "a".repeat(64))
    }

    fn production() -> Vec<(String, String)> {
        vec![
            (REQUIRE_PINNED_IMAGES_ENV.into(), "true".into()),
            (
                "COGNIA_DEPLOYMENT_IMAGE_SERVER".into(),
                pinned("cognia-server"),
            ),
            ("COGNIA_DEPLOYMENT_IMAGE_WEB".into(), pinned("cognia-web")),
            ("COGNIA_RUNNER_IMAGE".into(), pinned("runner")),
            ("COGNIA_WORKSPACE_RUNTIME_IMAGE".into(), pinned("runtime")),
            (AGENT_BUNDLE_IMAGE_ENV.into(), String::new()),
        ]
    }

    #[test]
    fn a_pinned_production_deployment_starts() {
        assert_eq!(unpinned_images(production()), Vec::<String>::new());
    }

    /// F05: `:latest` passed the overlay's `:?` markers; the server refuses it.
    #[test]
    fn a_tag_anywhere_in_a_production_deployment_is_refused() {
        let mut vars = production();
        vars.push((
            "COGNIA_DEPLOYMENT_IMAGE_SIGNALING".into(),
            "ghcr.io/cognia-labs/cognia-signaling:latest".into(),
        ));
        vars.push((
            AGENT_BUNDLE_RETAINED_IMAGES_ENV.into(),
            format!("{}, registry/bundle:v1", pinned("bundle")),
        ));
        let issues = unpinned_images(vars);
        assert_eq!(issues.len(), 2, "{issues:?}");
        assert!(issues[0].starts_with("COGNIA_DEPLOYMENT_IMAGE_SIGNALING="));
        assert!(issues[1].contains("registry/bundle:v1"));

        let mut vars = production();
        vars.retain(|(name, _)| name != "COGNIA_RUNNER_IMAGE");
        vars.push(("COGNIA_DEPLOYMENT_IMAGE_EMPTY".into(), String::new()));
        let issues = unpinned_images(vars);
        assert!(issues
            .iter()
            .any(|issue| issue == "COGNIA_RUNNER_IMAGE is not set"));
        assert!(issues
            .iter()
            .any(|issue| issue.starts_with("COGNIA_DEPLOYMENT_IMAGE_EMPTY=")));
    }

    /// F06: with the sandbox pool on, a production stack needs its bundle.
    #[test]
    fn a_production_sandbox_pool_needs_a_pinned_bundle() {
        let mut vars = production();
        vars.push((SANDBOX_POOL_ENABLED_ENV.into(), "true".into()));
        let issues = unpinned_images(vars.clone());
        assert_eq!(issues.len(), 1, "{issues:?}");
        assert!(issues[0].contains("COGNIA_AGENT_BUNDLE_IMAGE is empty"));

        vars.retain(|(name, _)| name != AGENT_BUNDLE_IMAGE_ENV);
        vars.push((AGENT_BUNDLE_IMAGE_ENV.into(), pinned("agent-bundle")));
        assert!(unpinned_images(vars.clone()).is_empty());

        // Explicitly off: no bundle needed.
        let mut off = production();
        off.push((SANDBOX_POOL_ENABLED_ENV.into(), "false".into()));
        assert!(unpinned_images(off).is_empty());
    }

    #[test]
    fn the_flag_without_any_declared_image_is_refused() {
        let vars = production()
            .into_iter()
            .filter(|(name, _)| !name.starts_with(DEPLOYMENT_IMAGE_ENV_PREFIX));
        let issues = unpinned_images(vars);
        assert_eq!(issues.len(), 1);
        assert!(issues[0].contains("no COGNIA_DEPLOYMENT_IMAGE_*"));
    }

    #[test]
    fn without_the_flag_nothing_is_checked() {
        let vars = vec![
            (
                "COGNIA_DEPLOYMENT_IMAGE_SERVER".to_owned(),
                "ghcr.io/cognia-labs/cognia-server:latest-full".to_owned(),
            ),
            (REQUIRE_PINNED_IMAGES_ENV.to_owned(), "false".to_owned()),
        ];
        assert!(unpinned_images(vars).is_empty());
    }
}
