//! Paths for the command lines of other programs.

use std::path::{Path, PathBuf};

/// `path` as other programs take it. Windows' `canonicalize` answers with a
/// verbatim path (`\\?\C:\…`). Node refuses one as its entry script (EISDIR)
/// and ignores one in `--allow-fs-read`, and `git worktree add` cannot write to
/// one.
pub fn plain_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(std::path::Component::Prefix(prefix)) = path.components().next() {
        use std::path::Prefix;
        let mut normalized = match prefix.kind() {
            Prefix::VerbatimDisk(drive) => PathBuf::from(format!("{}:", drive as char)),
            Prefix::VerbatimUNC(server, share) => {
                let mut root = std::ffi::OsString::from(r"\\");
                root.push(server);
                root.push(r"\");
                root.push(share);
                PathBuf::from(root)
            }
            _ => return path.to_path_buf(),
        };
        normalized.extend(path.components().skip(1));
        return normalized;
    }
    path.to_path_buf()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn plain_paths_preserve_drive_unc_and_non_verbatim_paths() {
        for (input, expected) in [
            (
                r"\\?\D:\app with spaces\测试\agent-host.mjs",
                r"D:\app with spaces\测试\agent-host.mjs",
            ),
            (
                r"\\?\UNC\server\share\app\agent-host.mjs",
                r"\\server\share\app\agent-host.mjs",
            ),
            (r"D:\app\agent-host.mjs", r"D:\app\agent-host.mjs"),
            (
                r"\\server\share\app\agent-host.mjs",
                r"\\server\share\app\agent-host.mjs",
            ),
            (r"\\?\Volume{test}\app", r"\\?\Volume{test}\app"),
            ("node", "node"),
        ] {
            assert_eq!(plain_path(Path::new(input)), Path::new(expected));
        }
    }

    #[test]
    fn a_path_without_the_prefix_stays_as_it_is() {
        let path = std::env::temp_dir().join("a b");
        assert_eq!(plain_path(&path), path);
    }
}
