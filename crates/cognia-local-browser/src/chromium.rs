//! Find a Chromium the local runtime can drive.
//!
//! Cognia downloads its own copy only when it has to. Playwright, Puppeteer and
//! agent-browser already keep full Chrome-for-Testing builds in per-user caches,
//! and [`find`] picks the one nearest to the version the staged
//! `playwright-core` was built for. A shared build is only ever launched: the
//! profile stays Cognia's, and nothing here writes to or deletes from another
//! tool's cache.
//!
//! Two kinds of browser are left out on purpose. Headless shells have no
//! extension support. The user's own Chrome, Edge or Brave ignores
//! `--load-extension` (branded Chrome dropped it in 137), so Cognia's
//! extensions would silently not load; those browsers are reached through
//! [`crate::user_chrome`] instead.

use std::cmp::Reverse;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

/// Marker Playwright writes once a browser directory is complete.
pub const INSTALLATION_COMPLETE_MARKER: &str = "INSTALLATION_COMPLETE";

/// How many major versions a build may be away from the pinned one.
///
/// Measured with playwright-core 1.63 (Chromium 153): 147 to 156 all drive, 150
/// to 156 load MV3 extensions, and one profile opened by 156, 150, 153, 156 and
/// 151 in turn kept its cookies, localStorage and IndexedDB.
const MAX_MAJOR_SKEW: u32 = 6;

/// Whose copy of Chromium a build is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChromiumSource {
    /// Downloaded by [`crate::installer`] into Cognia's private directory.
    Cognia,
    Playwright,
    Puppeteer,
    AgentBrowser,
}

/// A complete, launchable Chromium.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChromiumBuild {
    pub source: ChromiumSource,
    pub version: String,
    pub executable: PathBuf,
}

/// Another tool's browser cache.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SharedCache {
    pub source: ChromiumSource,
    pub root: PathBuf,
}

/// The Chromium a `playwright-core` package was built for.
#[derive(Clone, Debug, PartialEq, Eq)]
struct PinnedChromium {
    revision: String,
    version: String,
}

fn read_pin(playwright_core: &Path) -> Option<PinnedChromium> {
    let raw = std::fs::read_to_string(playwright_core.join("browsers.json")).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let entry = value
        .get("browsers")?
        .as_array()?
        .iter()
        .find(|browser| browser["name"] == "chromium")?;
    Some(PinnedChromium {
        revision: entry["revision"].as_str()?.to_string(),
        version: entry["browserVersion"].as_str()?.to_string(),
    })
}

fn runtime_pin(runtime_dir: &Path) -> Option<PinnedChromium> {
    read_pin(&runtime_dir.join("node_modules").join("playwright-core"))
}

/// The version the staged runtime was built for, if the runtime is staged.
pub fn pinned_version(runtime_dir: &Path) -> Option<String> {
    runtime_pin(runtime_dir).map(|pin| pin.version)
}

/// `153.0.8010.12` → `[153, 0, 8010, 12]`.
fn parse_version(version: &str) -> Option<[u32; 4]> {
    let mut parts = version.split('.').map(|part| part.parse::<u32>().ok());
    let parsed = [
        parts.next()??,
        parts.next()??,
        parts.next()??,
        parts.next()??,
    ];
    parts.next().is_none().then_some(parsed)
}

/// Where a Chrome-for-Testing archive keeps its executable: the archive's
/// top-level folder and the path below it.
fn archive_layout(os: &str, arch: &str) -> Option<(&'static str, &'static str)> {
    const MAC_APP: &str = "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
    match (os, arch) {
        ("macos", "aarch64") => Some(("chrome-mac-arm64", MAC_APP)),
        ("macos", "x86_64") => Some(("chrome-mac-x64", MAC_APP)),
        ("linux", "x86_64") => Some(("chrome-linux64", "chrome")),
        ("linux", "aarch64") => Some(("chrome-linux-arm64", "chrome")),
        ("windows", _) => Some(("chrome-win64", "chrome.exe")),
        _ => None,
    }
}

/// The executable below one build directory. agent-browser drops the archive's
/// top-level folder; Playwright and Puppeteer keep it.
fn executable_in(build_dir: &Path) -> Option<PathBuf> {
    let (folder, relative) = archive_layout(std::env::consts::OS, std::env::consts::ARCH)?;
    [
        build_dir.join(folder).join(relative),
        build_dir.join(relative),
    ]
    .into_iter()
    .find(|path| path.is_file())
}

/// `(directory name, path)` of every directory in `root`.
fn directories(root: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .filter_map(Result::ok)
        .map(|entry| {
            (
                entry.file_name().to_string_lossy().into_owned(),
                entry.path(),
            )
        })
        .filter(|(_, path)| path.is_dir())
        .collect()
}

/// Revision → version for a Playwright cache. Its directories carry only a
/// revision; `.links/` names every `playwright-core` package that installed
/// into the cache, and each package lists the version of its own revision.
fn playwright_versions(root: &Path, pin: &PinnedChromium) -> HashMap<String, String> {
    let links = std::fs::read_dir(root.join(".links"))
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| std::fs::read_to_string(entry.path()).ok())
        .filter_map(|target| read_pin(Path::new(target.trim())));
    links
        .chain(std::iter::once(pin.clone()))
        .map(|known| (known.revision, known.version))
        .collect()
}

/// Every complete Chromium in one cache.
fn builds_in(cache: &SharedCache, pin: &PinnedChromium) -> Vec<ChromiumBuild> {
    let found: Vec<(String, PathBuf)> = match cache.source {
        ChromiumSource::Cognia | ChromiumSource::Playwright => {
            let versions = playwright_versions(&cache.root, pin);
            directories(&cache.root)
                .into_iter()
                .filter(|(_, path)| path.join(INSTALLATION_COMPLETE_MARKER).is_file())
                .filter_map(|(name, path)| {
                    let revision = name.strip_prefix("chromium-")?;
                    Some((versions.get(revision)?.clone(), path))
                })
                .collect()
        }
        // `chrome/<platform>-<version>`
        ChromiumSource::Puppeteer => directories(&cache.root.join("chrome"))
            .into_iter()
            .filter_map(|(name, path)| Some((name.rsplit_once('-')?.1.to_string(), path)))
            .collect(),
        // `chrome-<version>`
        ChromiumSource::AgentBrowser => directories(&cache.root)
            .into_iter()
            .filter_map(|(name, path)| Some((name.strip_prefix("chrome-")?.to_string(), path)))
            .collect(),
    };
    found
        .into_iter()
        .filter_map(|(version, path)| {
            Some(ChromiumBuild {
                source: cache.source,
                version,
                executable: executable_in(&path)?,
            })
        })
        .collect()
}

/// Cognia's own copy, when it is the revision the staged runtime pins. A
/// leftover older one is replaced by the next install.
pub fn installed(own_root: &Path, runtime_dir: &Path) -> Option<ChromiumBuild> {
    let pin = runtime_pin(runtime_dir)?;
    let own = SharedCache {
        source: ChromiumSource::Cognia,
        root: own_root.to_path_buf(),
    };
    builds_in(&own, &pin)
        .into_iter()
        .find(|build| build.version == pin.version)
}

/// The Chromium a local session launches: Cognia's own copy, else the shared
/// build nearest to the pinned version. Reads the disk on every call, so a build
/// another tool removed is never offered.
pub fn find(own_root: &Path, shared: &[SharedCache], runtime_dir: &Path) -> Option<ChromiumBuild> {
    if let Some(own) = installed(own_root, runtime_dir) {
        return Some(own);
    }
    let pin = runtime_pin(runtime_dir)?;
    let [pinned_major, ..] = parse_version(&pin.version)?;
    shared
        .iter()
        .flat_map(|cache| builds_in(cache, &pin))
        .filter_map(|build| {
            let version = parse_version(&build.version)?;
            let skew = version[0].abs_diff(pinned_major);
            (skew <= MAX_MAJOR_SKEW).then_some((skew, Reverse(version), build))
        })
        .min_by_key(|(skew, version, _)| (*skew, *version))
        .map(|(_, _, build)| build)
}

/// The caches to search on this machine: the directory each tool's environment
/// variable names, then its default one.
pub fn shared_caches() -> Vec<SharedCache> {
    let env_dir = |name: &str| {
        std::env::var_os(name)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    };
    let home = dirs::home_dir();
    [
        (
            ChromiumSource::Playwright,
            env_dir("PLAYWRIGHT_BROWSERS_PATH"),
        ),
        // Playwright's own default: Caches, XDG_CACHE_HOME or LOCALAPPDATA.
        (
            ChromiumSource::Playwright,
            dirs::cache_dir().map(|cache| cache.join("ms-playwright")),
        ),
        (ChromiumSource::Puppeteer, env_dir("PUPPETEER_CACHE_DIR")),
        (
            ChromiumSource::Puppeteer,
            home.as_ref()
                .map(|home| home.join(".cache").join("puppeteer")),
        ),
        (
            ChromiumSource::AgentBrowser,
            home.as_ref()
                .map(|home| home.join(".agent-browser").join("browsers")),
        ),
    ]
    .into_iter()
    .filter_map(|(source, root)| {
        Some(SharedCache {
            source,
            root: root?,
        })
    })
    .collect()
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    pub(crate) const PINNED_REVISION: &str = "1243";
    pub(crate) const PINNED_VERSION: &str = "153.0.8010.12";

    /// A `playwright-core` package directory pinning one Chromium.
    pub(crate) fn write_playwright_core(dir: &Path, revision: &str, version: &str) {
        std::fs::create_dir_all(dir).unwrap();
        let browsers = serde_json::json!({"browsers": [
            {"name": "chromium", "revision": revision, "browserVersion": version},
            {"name": "chromium-headless-shell", "revision": revision, "browserVersion": version},
            {"name": "ffmpeg", "revision": "1011"},
        ]});
        std::fs::write(dir.join("browsers.json"), browsers.to_string()).unwrap();
    }

    /// A staged runtime directory pinning [`PINNED_VERSION`].
    pub(crate) fn staged_runtime() -> tempfile::TempDir {
        let runtime = tempfile::tempdir().unwrap();
        write_playwright_core(
            &runtime.path().join("node_modules").join("playwright-core"),
            PINNED_REVISION,
            PINNED_VERSION,
        );
        runtime
    }

    /// The executable of a build directory that keeps the archive's folder.
    pub(crate) fn executable_path(build_dir: &Path) -> PathBuf {
        let (folder, relative) =
            archive_layout(std::env::consts::OS, std::env::consts::ARCH).unwrap();
        build_dir.join(folder).join(relative)
    }

    pub(crate) fn write_file(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    /// `<root>/chromium-<revision>`, complete. Returns its executable.
    pub(crate) fn write_playwright_build(root: &Path, revision: &str) -> PathBuf {
        let dir = root.join(format!("chromium-{revision}"));
        let executable = executable_path(&dir);
        write_file(&executable);
        write_file(&dir.join(INSTALLATION_COMPLETE_MARKER));
        executable
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;

    fn cache(source: ChromiumSource, root: &Path) -> SharedCache {
        SharedCache {
            source,
            root: root.to_path_buf(),
        }
    }

    /// Link a package pinning `revision` = `version` into a Playwright cache.
    fn link(root: &Path, packages: &Path, revision: &str, version: &str) {
        let package = packages.join(revision);
        write_playwright_core(&package, revision, version);
        std::fs::create_dir_all(root.join(".links")).unwrap();
        std::fs::write(
            root.join(".links").join(revision),
            package.to_string_lossy().as_bytes(),
        )
        .unwrap();
    }

    #[test]
    fn parses_only_four_part_versions() {
        assert_eq!(parse_version("153.0.8010.12"), Some([153, 0, 8010, 12]));
        for bad in [
            "",
            "153",
            "153.0.8010",
            "153.0.8010.12.1",
            "1.2.3.x",
            "r1243",
        ] {
            assert_eq!(parse_version(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn archive_folders_follow_the_platform_and_architecture() {
        assert_eq!(
            archive_layout("macos", "aarch64").unwrap().0,
            "chrome-mac-arm64"
        );
        assert_eq!(
            archive_layout("macos", "x86_64").unwrap().0,
            "chrome-mac-x64"
        );
        assert_eq!(
            archive_layout("linux", "x86_64"),
            Some(("chrome-linux64", "chrome"))
        );
        assert_eq!(
            archive_layout("linux", "aarch64"),
            Some(("chrome-linux-arm64", "chrome"))
        );
        assert_eq!(
            archive_layout("windows", "x86_64"),
            Some(("chrome-win64", "chrome.exe"))
        );
        assert_eq!(archive_layout("freebsd", "x86_64"), None);
    }

    #[test]
    fn the_own_copy_needs_the_pinned_revision_its_marker_and_its_executable() {
        let runtime = staged_runtime();
        let own = tempfile::tempdir().unwrap();
        assert_eq!(installed(own.path(), runtime.path()), None);

        write_playwright_build(own.path(), "1200");
        assert_eq!(
            installed(own.path(), runtime.path()),
            None,
            "an older revision is not the runtime's"
        );

        let dir = own.path().join("chromium-1243");
        write_file(&executable_path(&dir));
        assert_eq!(installed(own.path(), runtime.path()), None, "no marker yet");

        std::fs::remove_dir_all(&dir).unwrap();
        write_file(&dir.join(INSTALLATION_COMPLETE_MARKER));
        assert_eq!(installed(own.path(), runtime.path()), None, "no executable");

        let executable = write_playwright_build(own.path(), PINNED_REVISION);
        assert_eq!(
            installed(own.path(), runtime.path()),
            Some(ChromiumBuild {
                source: ChromiumSource::Cognia,
                version: PINNED_VERSION.into(),
                executable,
            })
        );
        assert_eq!(installed(own.path(), Path::new("/nonexistent")), None);
    }

    #[test]
    fn a_playwright_cache_is_reused_through_the_packages_that_filled_it() {
        let runtime = staged_runtime();
        let own = tempfile::tempdir().unwrap();
        let playwright = tempfile::tempdir().unwrap();
        let packages = tempfile::tempdir().unwrap();
        let shared = [cache(ChromiumSource::Playwright, playwright.path())];

        let executable = write_playwright_build(playwright.path(), "1248");
        assert_eq!(
            find(own.path(), &shared, runtime.path()),
            None,
            "a revision nobody can name a version for is not judged"
        );

        // A project that was deleted since leaves a dangling link behind.
        std::fs::create_dir_all(playwright.path().join(".links")).unwrap();
        std::fs::write(playwright.path().join(".links/gone"), "/nonexistent").unwrap();
        link(playwright.path(), packages.path(), "1248", "156.0.8078.4");
        assert_eq!(
            find(own.path(), &shared, runtime.path()),
            Some(ChromiumBuild {
                source: ChromiumSource::Playwright,
                version: "156.0.8078.4".into(),
                executable,
            })
        );
    }

    #[test]
    fn a_headless_shell_or_an_unfinished_download_is_not_reused() {
        let runtime = staged_runtime();
        let own = tempfile::tempdir().unwrap();
        let playwright = tempfile::tempdir().unwrap();
        let shell = playwright.path().join("chromium_headless_shell-1243");
        write_file(&executable_path(&shell));
        write_file(&shell.join(INSTALLATION_COMPLETE_MARKER));
        write_file(&executable_path(&playwright.path().join("chromium-1243")));
        let shared = [cache(ChromiumSource::Playwright, playwright.path())];
        assert_eq!(find(own.path(), &shared, runtime.path()), None);
    }

    #[test]
    fn puppeteer_and_agent_browser_caches_are_reused() {
        let runtime = staged_runtime();
        let own = tempfile::tempdir().unwrap();
        let puppeteer = tempfile::tempdir().unwrap();
        let agent = tempfile::tempdir().unwrap();
        let shared = [
            cache(ChromiumSource::Puppeteer, puppeteer.path()),
            cache(ChromiumSource::AgentBrowser, agent.path()),
        ];

        // agent-browser unpacks without the archive's top-level folder.
        let (_, relative) = archive_layout(std::env::consts::OS, std::env::consts::ARCH).unwrap();
        let stripped = agent.path().join("chrome-151.0.7922.47").join(relative);
        write_file(&stripped);
        let found = find(own.path(), &shared, runtime.path()).unwrap();
        assert_eq!(found.source, ChromiumSource::AgentBrowser);
        assert_eq!(found.version, "151.0.7922.47");
        assert_eq!(found.executable, stripped);

        let nested = executable_path(&puppeteer.path().join("chrome/mac_arm-152.0.7960.3"));
        write_file(&nested);
        let found = find(own.path(), &shared, runtime.path()).unwrap();
        assert_eq!(
            found.source,
            ChromiumSource::Puppeteer,
            "152 is nearer to 153"
        );
        assert_eq!(found.executable, nested);
    }

    #[test]
    fn the_nearest_version_wins_and_a_distant_one_is_refused() {
        let runtime = staged_runtime();
        let own = tempfile::tempdir().unwrap();
        let agent = tempfile::tempdir().unwrap();
        let shared = [cache(ChromiumSource::AgentBrowser, agent.path())];
        let add = |version: &str| {
            write_file(&executable_path(
                &agent.path().join(format!("chrome-{version}")),
            ));
        };
        let version = || find(own.path(), &shared, runtime.path()).map(|build| build.version);

        add("146.0.1.1");
        add("160.0.1.1");
        assert_eq!(version(), None, "seven majors away on either side");
        add("147.0.1.1");
        assert_eq!(version().as_deref(), Some("147.0.1.1"));
        add("155.0.1.1");
        add("151.0.1.1");
        assert_eq!(version().as_deref(), Some("155.0.1.1"), "newer on a tie");
        add("153.0.9000.1");
        assert_eq!(version().as_deref(), Some("153.0.9000.1"));
    }

    #[test]
    fn the_own_copy_is_preferred_over_any_shared_build() {
        let runtime = staged_runtime();
        let own = tempfile::tempdir().unwrap();
        let playwright = tempfile::tempdir().unwrap();
        write_playwright_build(playwright.path(), PINNED_REVISION);
        let shared = [cache(ChromiumSource::Playwright, playwright.path())];
        assert_eq!(
            find(own.path(), &shared, runtime.path()).unwrap().source,
            ChromiumSource::Playwright
        );
        write_playwright_build(own.path(), PINNED_REVISION);
        assert_eq!(
            find(own.path(), &shared, runtime.path()).unwrap().source,
            ChromiumSource::Cognia
        );
    }

    #[test]
    fn sources_serialize_as_the_renderer_reads_them() {
        for (source, name) in [
            (ChromiumSource::Cognia, "cognia"),
            (ChromiumSource::Playwright, "playwright"),
            (ChromiumSource::Puppeteer, "puppeteer"),
            (ChromiumSource::AgentBrowser, "agent-browser"),
        ] {
            assert_eq!(serde_json::to_value(source).unwrap(), name);
        }
    }

    #[test]
    fn this_machine_offers_the_default_caches() {
        let caches = shared_caches();
        for (source, tail) in [
            (ChromiumSource::Playwright, "ms-playwright"),
            (ChromiumSource::Puppeteer, "puppeteer"),
            (ChromiumSource::AgentBrowser, "browsers"),
        ] {
            assert!(
                caches
                    .iter()
                    .any(|cache| cache.source == source && cache.root.ends_with(tail)),
                "{source:?}"
            );
        }
    }
}
