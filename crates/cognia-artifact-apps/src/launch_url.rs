//! `cognia://artifact-app/<installId>`: the one URL an entry opens (the
//! launcher builds it, plan D1), parsed strictly at the host's event entry so
//! every launch path, cold or warm, OS entry or in-app, shares one check
//! (plan §5). The id is only a locator; everything else about the launch is
//! decided by the receipt, the lease rules and the main window.

use crate::ids::InstallId;

/// The URL schemes the host registers (`src-tauri/tauri.conf.json`
/// `plugins.deep-link.desktop.schemes`). The launcher only ever uses the
/// first; the second is the same app's other registered scheme.
pub const LAUNCH_URL_SCHEMES: [&str; 2] = ["cognia", "cn.cognia.app"];

/// The authority that marks an Artifact App launch.
pub const LAUNCH_URL_HOST: &str = "artifact-app";

/// The URL the launcher opens for `install`.
pub fn launch_url(install: &InstallId) -> String {
    format!("{}://{LAUNCH_URL_HOST}/{install}", LAUNCH_URL_SCHEMES[0])
}

/// The install an Artifact App URL names, or `None` for any other URL.
///
/// Accepted: a registered scheme (any case), `://`, the host
/// `artifact-app` (any case), `/`, a lowercase install id, and at most one
/// trailing `/`. Refused: user info, a port, any other path, a query, a
/// fragment, percent-encoding, and an id of the wrong shape.
pub fn parse_launch_url(url: &str) -> Option<InstallId> {
    let (scheme, rest) = url.split_once("://")?;
    if !LAUNCH_URL_SCHEMES
        .iter()
        .any(|known| scheme.eq_ignore_ascii_case(known))
    {
        return None;
    }
    let (host, path) = rest.split_once('/')?;
    if !host.eq_ignore_ascii_case(LAUNCH_URL_HOST) {
        return None;
    }
    let id = path.strip_suffix('/').unwrap_or(path);
    if id.contains(['/', '?', '#', '%']) {
        return None;
    }
    InstallId::parse(id).ok()
}

/// Whether `url` is an Artifact App launch at all, valid or not: the host
/// keeps such URLs away from its generic deep-link handling even when they
/// are malformed.
pub fn is_launch_url(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    LAUNCH_URL_SCHEMES
        .iter()
        .any(|known| scheme.eq_ignore_ascii_case(known))
        && host.eq_ignore_ascii_case(LAUNCH_URL_HOST)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0f8b3c2a-1d4e-4f6a-9b7c-2e5d8a1f3c4b";

    #[test]
    fn parses_what_the_launcher_builds() {
        let install = InstallId::parse(ID).unwrap();
        let url = launch_url(&install);
        assert_eq!(url, format!("cognia://artifact-app/{ID}"));
        assert_eq!(parse_launch_url(&url), Some(install.clone()));
        assert_eq!(parse_launch_url(&format!("{url}/")), Some(install.clone()));
        assert_eq!(
            parse_launch_url(&format!("COGNIA://Artifact-App/{ID}")),
            Some(install.clone())
        );
        assert_eq!(
            parse_launch_url(&format!("cn.cognia.app://artifact-app/{ID}")),
            Some(install)
        );
    }

    #[test]
    fn refuses_everything_else() {
        for url in [
            format!("cognia://artifact-app/{}", ID.to_uppercase()),
            format!("cognia://artifact-app/{ID}?x=1"),
            format!("cognia://artifact-app/{ID}#f"),
            format!("cognia://artifact-app/{ID}//"),
            format!("cognia://artifact-app/{ID}/extra"),
            format!("cognia://artifact-app/a/{ID}"),
            format!("cognia://artifact-app:80/{ID}"),
            format!("cognia://user@artifact-app/{ID}"),
            format!("cognia://artifact-app/%30{}", &ID[1..]),
            format!("cognia://other/{ID}"),
            format!("https://artifact-app/{ID}"),
            format!("cognia:artifact-app/{ID}"),
            "cognia://artifact-app".to_string(),
            "cognia://artifact-app/".to_string(),
            String::new(),
        ] {
            assert_eq!(parse_launch_url(&url), None, "{url}");
        }
    }

    #[test]
    fn recognises_malformed_launches_as_launches() {
        assert!(is_launch_url("cognia://artifact-app/not-an-id"));
        assert!(is_launch_url("cognia://artifact-app?x"));
        assert!(is_launch_url(&format!("CN.COGNIA.APP://ARTIFACT-APP/{ID}")));
        assert!(!is_launch_url("cognia://auth/callback"));
        assert!(!is_launch_url("cognia://artifact-apps/x"));
        assert!(!is_launch_url("artifact-app"));
    }

    #[test]
    fn schemes_match_the_tauri_config() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../../src-tauri/tauri.conf.json")).unwrap();
        let schemes = &config["plugins"]["deep-link"]["desktop"]["schemes"];
        assert_eq!(schemes, &serde_json::json!(LAUNCH_URL_SCHEMES));
    }
}
