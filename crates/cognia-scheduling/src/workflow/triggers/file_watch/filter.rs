//! Which files a watch covers. Live events and a walk of the tree ask the same
//! object, so they can never disagree about a path.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use globset::GlobBuilder;
use ignore::{IncrementalIgnore, WalkBuilder};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::{Captures, Regex, RegexSet, RegexSetBuilder};

use super::config::FileWatchConfig;

/// How often the ignore files above the root are looked at. The watcher
/// reports the ones inside it.
const PARENT_RULES_CHECK: Duration = Duration::from_secs(1);

/// A rule file above the root and what it looked like when it was read.
type RuleStamp = (PathBuf, Option<(SystemTime, u64)>);

pub(super) struct WatchFilter {
    root: PathBuf,
    recursive: bool,
    respect_gitignore: bool,
    include: Option<RegexSet>,
    exclude: RegexSet,
    rules: Mutex<Rules>,
}

struct Rules {
    /// Reads each `.gitignore` when a path below it is first asked about, and
    /// never again.
    matcher: IncrementalIgnore,
    parents: Vec<RuleStamp>,
    parents_checked: Instant,
}

impl WatchFilter {
    pub fn new(config: &FileWatchConfig) -> Result<Self, String> {
        let include = (!config.globs.is_empty())
            .then(|| compile(&config.globs))
            .transpose()?;
        let exclude = compile(&config.ignore_globs)?;
        let rules = Mutex::new(load_rules(
            &config.root,
            config.recursive,
            config.respect_gitignore,
        ));
        Ok(Self {
            root: config.root.clone(),
            recursive: config.recursive,
            respect_gitignore: config.respect_gitignore,
            include,
            exclude,
            rules,
        })
    }

    /// `path` below the root; `None` for the root itself and anything outside.
    pub fn relative(&self, path: &Path) -> Option<PathBuf> {
        let rel = path.strip_prefix(&self.root).ok()?;
        (!rel.as_os_str().is_empty()).then(|| rel.to_path_buf())
    }

    pub fn absolute(&self, rel: &Path) -> PathBuf {
        self.root.join(rel)
    }

    /// Whether a change of this file is one the author asked about.
    pub fn admits(&self, rel: &Path) -> bool {
        self.names(rel) && self.reachable(rel, false)
    }

    /// Whether anything below this directory may be.
    pub fn admits_dir(&self, rel: &Path) -> bool {
        self.recursive && self.reachable(rel, true)
    }

    /// The patterns alone, without the ignore files.
    fn names(&self, rel: &Path) -> bool {
        let rel = slashed(rel);
        !self.exclude.is_match(&rel)
            && self
                .include
                .as_ref()
                .is_none_or(|include| include.is_match(&rel))
    }

    /// `.git` churns on every command and is never what an author means by
    /// "when a file changes".
    fn reachable(&self, rel: &Path, is_dir: bool) -> bool {
        if rel.iter().any(|part| part == ".git") {
            return false;
        }
        let mut rules = self.rules.lock();
        if rules.parents_checked.elapsed() >= PARENT_RULES_CHECK {
            if rules.parents.iter().any(|(path, was)| stamp(path) != *was) {
                *rules = self.load();
            } else {
                rules.parents_checked = Instant::now();
            }
        }
        !rules.matcher.matched(rel, is_dir).is_ignore()
    }

    /// Whether a change of this path changes the ignore rules themselves.
    pub fn is_rule_file(&self, rel: &Path) -> bool {
        self.respect_gitignore
            && (rel.file_name().is_some_and(|name| name == ".gitignore")
                || rel.ends_with(".git/info/exclude")
                || rel.ends_with(".git"))
    }

    pub fn reload_rules(&self) {
        *self.rules.lock() = self.load();
    }

    fn load(&self) -> Rules {
        load_rules(&self.root, self.recursive, self.respect_gitignore)
    }

    /// Every file the watch covers. Errors name what could not be read.
    pub fn walk(&self) -> impl Iterator<Item = Result<ignore::DirEntry, ignore::Error>> + '_ {
        walker(&self.root, self.recursive, self.respect_gitignore)
            .filter_entry(|entry| entry.file_name() != ".git")
            .build()
            .filter(|entry| match entry {
                Ok(entry) => {
                    entry.file_type().is_some_and(|kind| !kind.is_dir())
                        && self
                            .relative(entry.path())
                            .is_some_and(|rel| self.names(&rel))
                }
                Err(_) => true,
            })
    }
}

/// The one set of ignore semantics: `.gitignore` files at every level, the
/// repository's parents, and `.git/info/exclude`.
fn walker(root: &Path, recursive: bool, respect_gitignore: bool) -> WalkBuilder {
    // Outside a repository there is no root that ends the search upwards, and
    // a home directory kept in git carries a `.gitignore` with `*` in it.
    let in_repository = repository_of(root).is_some();
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(false)
        .ignore(false)
        .git_global(false)
        .git_ignore(respect_gitignore)
        .git_exclude(respect_gitignore)
        .require_git(in_repository)
        .parents(in_repository)
        .max_depth((!recursive).then_some(1));
    builder
}

fn load_rules(root: &Path, recursive: bool, respect_gitignore: bool) -> Rules {
    let matcher = walker(root, recursive, respect_gitignore)
        .build_matchers()
        .remove(0);
    let parents = match repository_of(root) {
        Some(repository) if respect_gitignore && repository != root => root
            .ancestors()
            .skip(1)
            .take_while(|dir| dir.starts_with(repository))
            .map(|dir| dir.join(".gitignore"))
            .chain([repository.join(".git/info/exclude")])
            .map(|path| {
                let seen = stamp(&path);
                (path, seen)
            })
            .collect(),
        _ => Vec::new(),
    };
    Rules {
        matcher,
        parents,
        parents_checked: Instant::now(),
    }
}

fn repository_of(root: &Path) -> Option<&Path> {
    root.ancestors().find(|dir| dir.join(".git").exists())
}

fn stamp(path: &Path) -> Option<(SystemTime, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

fn slashed(rel: &Path) -> String {
    rel.to_string_lossy().replace('\\', "/")
}

/// `**` spans directories; `*` and `?` stay inside one name.
fn compile(patterns: &[String]) -> Result<RegexSet, String> {
    let read = |pattern: &String| {
        GlobBuilder::new(pattern)
            .literal_separator(true)
            .build()
            .map(|glob| by_character(glob.regex()))
            .map_err(|error| {
                format!("trigger.file.watch cannot read the pattern '{pattern}': {error}")
            })
    };
    let read = patterns.iter().map(read).collect::<Result<Vec<_>, _>>()?;
    RegexSetBuilder::new(read)
        .dot_matches_new_line(true)
        .build()
        .map_err(|error| error.to_string())
}

/// `globset` compiles to an expression over bytes, in which `?` never matches
/// a character of more than one byte. This is the same expression over
/// characters: escaped bytes become the character they spell.
fn by_character(over_bytes: &str) -> String {
    static ESCAPED: Lazy<Regex> =
        Lazy::new(|| Regex::new(r"\\\\|(?:\\x[0-9a-f]{2})+").expect("valid expression"));
    ESCAPED
        .replace_all(
            over_bytes.trim_start_matches("(?-u)"),
            |found: &Captures| {
                let bytes: Vec<u8> = found[0]
                    .split("\\x")
                    .filter_map(|byte| u8::from_str_radix(byte, 16).ok())
                    .collect();
                if bytes.is_empty() {
                    return found[0].to_string();
                }
                String::from_utf8_lossy(&bytes).into_owned()
            },
        )
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::super::config::FileWatchConfig;
    use super::*;
    use crate::workflow::types::RegisterTriggerInput;
    use std::collections::BTreeSet;
    use std::fs;

    fn matches(pattern: &str, path: &str) -> bool {
        compile(&[pattern.to_string()]).unwrap().is_match(path)
    }

    fn filter(root: &Path, edit: impl FnOnce(&mut RegisterTriggerInput)) -> WatchFilter {
        let mut input = RegisterTriggerInput {
            file_watch_root: Some(root.display().to_string()),
            ..Default::default()
        };
        edit(&mut input);
        WatchFilter::new(&FileWatchConfig::from_input(&input).unwrap()).unwrap()
    }

    fn write(root: &Path, rel: &str, text: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    /// Every file of the tree, asked one at a time, and the walk's answer.
    fn both_ways(filter: &WatchFilter, files: &[&str]) -> (BTreeSet<String>, BTreeSet<String>) {
        let live = files
            .iter()
            .filter(|rel| filter.admits(Path::new(rel)))
            .map(|rel| rel.to_string())
            .collect();
        let walked = filter
            .walk()
            .map(|entry| slashed(&filter.relative(entry.unwrap().path()).unwrap()))
            .collect();
        (live, walked)
    }

    #[test]
    fn a_star_stays_inside_one_name_and_a_double_star_does_not() {
        assert!(matches("*.ts", "a.ts"));
        assert!(!matches("*.ts", "src/a.ts"));
        assert!(matches("src/**/*.ts", "src/deep/nested/a.ts"));
        assert!(matches("src/**/*.ts", "src/a.ts"));
        assert!(matches("**/a.ts", "a.ts"));
        assert!(matches("**", "anything/at/all"));
        assert!(!matches("src/*.ts", "src/deep/a.ts"));
    }

    #[test]
    fn a_question_mark_is_one_character_and_never_a_separator() {
        assert!(matches("?.txt", "a.txt"));
        assert!(matches("?.txt", "文.txt"));
        assert!(!matches("???.txt", "文.txt"));
        assert!(matches("???.txt", "文件夹.txt"));
        assert!(matches("目录/?.txt", "目录/é.txt"));
        assert!(!matches("a?c.ts", "a/c.ts"));
        assert!(matches("a?c.ts", "abc.ts"));
    }

    #[test]
    fn letters_of_any_script_work_in_every_part_of_a_pattern() {
        assert!(matches("[文件].txt", "件.txt"));
        assert!(!matches("[!文件].txt", "件.txt"));
        assert!(matches("[!a].txt", "文.txt"));
        assert!(matches("{报告,summary}-*.md", "报告-一月.md"));
        assert!(!matches("报告.md", "报.md"));
        assert!(matches("a.(b)+c.txt", "a.(b)+c.txt"));
        assert!(!matches("a.b", "axb"));
    }

    #[test]
    fn a_pattern_that_cannot_be_read_is_refused() {
        let error = compile(&["src/[a.ts".into()]).unwrap_err();
        assert!(error.contains("src/[a.ts"));
    }

    #[test]
    fn include_exclude_and_question_marks_compose() {
        let dir = tempfile::tempdir().unwrap();
        for rel in ["src/a.ts", "src/a.test.ts", "docs/a.md", "src/文.ts"] {
            write(dir.path(), rel, "x");
        }
        let filter = filter(dir.path(), |input| {
            input.file_watch_globs = Some(vec!["src/**/?.ts".into()]);
            input.file_watch_ignore_globs = Some(vec!["src/a.*".into()]);
        });
        let (live, walked) = both_ways(
            &filter,
            &["src/a.ts", "src/a.test.ts", "docs/a.md", "src/文.ts"],
        );
        assert_eq!(live, BTreeSet::from(["src/文.ts".to_string()]));
        assert_eq!(live, walked);
    }

    #[test]
    fn git_internals_and_paths_outside_the_root_never_match() {
        let dir = tempfile::tempdir().unwrap();
        let filter = filter(dir.path(), |_| {});
        assert!(!filter.admits(Path::new(".git/index")));
        assert!(!filter.admits(Path::new("vendor/lib/.git/index")));
        assert!(filter.admits(Path::new("src/a.ts")));
        assert!(filter.relative(Path::new("/elsewhere/a.ts")).is_none());
        let root = fs::canonicalize(dir.path()).unwrap();
        assert!(filter.relative(&root).is_none());
    }

    const TREE: [&str; 6] = [
        ".gitignore",
        "src/normal.txt",
        "build/artifact.txt",
        "nested/.gitignore",
        "nested/artifact.txt",
        "nested/kept.txt",
    ];

    fn ignoring_tree(root: &Path, rule: &str) {
        for rel in TREE {
            write(root, rel, "x");
        }
        write(root, ".gitignore", rule);
        write(root, "nested/.gitignore", "artifact.txt\n");
    }

    #[test]
    fn live_events_and_the_walk_apply_the_same_ignore_rules() {
        for (repository, rule) in [
            (true, "build/\n"),
            (true, "build/**\n"),
            (false, "build/\n"),
            (false, "/build\n"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            if repository {
                fs::create_dir(dir.path().join(".git")).unwrap();
            }
            ignoring_tree(dir.path(), rule);
            let filter = filter(dir.path(), |_| {});
            let (live, walked) = both_ways(&filter, &TREE);
            let expected = [
                ".gitignore",
                "nested/.gitignore",
                "nested/kept.txt",
                "src/normal.txt",
            ];
            assert_eq!(live, expected.map(String::from).into(), "{rule:?}");
            assert_eq!(walked, live, "{rule:?} repository={repository}");
        }
    }

    #[test]
    fn rules_above_the_root_count_inside_a_repository_and_follow_edits() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join(".git")).unwrap();
        write(dir.path(), ".gitignore", "*.log\n");
        write(dir.path(), "app/run.log", "x");
        write(dir.path(), "app/run.txt", "x");
        let filter = filter(&dir.path().join("app"), |_| {});
        assert!(!filter.admits(Path::new("run.log")));
        assert!(filter.admits(Path::new("run.txt")));

        write(dir.path(), ".gitignore", "*.txt\n# longer\n");
        filter.rules.lock().parents_checked -= PARENT_RULES_CHECK;
        assert!(filter.admits(Path::new("run.log")));
        assert!(!filter.admits(Path::new("run.txt")));
    }

    #[test]
    fn a_directory_outside_any_repository_ignores_rules_above_it() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".gitignore", "*\n");
        write(dir.path(), "app/run.txt", "x");
        let filter = filter(&dir.path().join("app"), |_| {});
        assert!(filter.admits(Path::new("run.txt")));
        assert_eq!(filter.walk().count(), 1);
    }

    #[test]
    fn rules_can_be_switched_off_and_reloaded() {
        let dir = tempfile::tempdir().unwrap();
        ignoring_tree(dir.path(), "build/\n");
        let all = filter(dir.path(), |input| {
            input.file_watch_respect_gitignore = Some(false);
        });
        let (live, walked) = both_ways(&all, &TREE);
        assert_eq!(live.len(), TREE.len());
        assert_eq!(live, walked);

        let filter = filter(dir.path(), |_| {});
        assert!(!filter.admits(Path::new("build/artifact.txt")));
        write(dir.path(), ".gitignore", "src/\n");
        assert!(filter.is_rule_file(Path::new(".gitignore")));
        filter.reload_rules();
        assert!(filter.admits(Path::new("build/artifact.txt")));
        assert!(!filter.admits(Path::new("src/normal.txt")));
    }

    #[test]
    fn a_watch_of_one_directory_stops_there() {
        let dir = tempfile::tempdir().unwrap();
        for rel in ["top.txt", "sub/deep.txt"] {
            write(dir.path(), rel, "x");
        }
        let filter = filter(dir.path(), |input| input.file_watch_recursive = Some(false));
        let (live, walked) = both_ways(&filter, &["top.txt", "sub/deep.txt"]);
        assert_eq!(live, BTreeSet::from(["top.txt".to_string()]));
        assert_eq!(live, walked);
        assert!(!filter.admits_dir(Path::new("sub")));
    }
}
