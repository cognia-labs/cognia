//! What one plugin bundle contributes, read from its directory.
//!
//! Claude Code, Codex CLI and Cursor ship plugins as the same kind of tree: a
//! manifest plus conventional `commands/`, `agents/`, `skills/<name>/SKILL.md`,
//! a hooks JSON file and an MCP JSON file, where the manifest may name extra
//! paths or inline the hooks and MCP servers. Gemini CLI extensions reuse the
//! skills/commands idea with TOML commands. This module reads any of them
//! through a [`BundleLayout`] that names the conventional locations, so each
//! host parser only states its layout.
//!
//! The inventory also needs the size of the text a host keeps in the model's
//! context for a bundle (skill, command and agent descriptions, always-on
//! rules and context files, hook definitions). [`ContextText`] accumulates it.

use std::collections::BTreeSet;
use std::path::Path;

use serde_json::Value;

use super::fs::{join_relative, parse_jsonc, ScopedReader, DOCUMENT_CAP, MANIFEST_CAP};
use super::PackageContributions;

/// Context text kept per package for the token estimate. The renderer's
/// tokenizer bounds its own work at the same order of size, and the full
/// character count travels separately in `context_chars`.
pub const CONTEXT_TEXT_CAP: usize = 32 * 1024;

/// Directory levels walked under a commands directory.
pub const MAX_COMMAND_DEPTH: u8 = 4;

/// Accumulates the always-loaded text of one package.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ContextText {
    pub text: String,
    pub chars: u64,
}

impl ContextText {
    pub fn push(&mut self, piece: &str) {
        let piece = piece.trim();
        if piece.is_empty() {
            return;
        }
        let count = piece.chars().count() as u64;
        self.chars += count + u64::from(!self.text.is_empty());
        let separator = usize::from(!self.text.is_empty());
        let room = CONTEXT_TEXT_CAP.saturating_sub(self.text.len() + separator);
        if room == 0 {
            return;
        }
        if separator == 1 {
            self.text.push('\n');
        }
        if piece.len() <= room {
            self.text.push_str(piece);
        } else {
            let mut end = room;
            while end > 0 && !piece.is_char_boundary(end) {
                end -= 1;
            }
            self.text.push_str(&piece[..end]);
        }
    }
}

/// Where a host looks for each contribution inside a bundle, relative to its
/// root. Empty slices mean the host has no such convention.
#[derive(Debug, Clone, Copy)]
pub struct BundleLayout {
    pub command_dirs: &'static [&'static str],
    /// `md` for Markdown commands, `toml` for Gemini CLI's TOML commands.
    pub command_ext: &'static str,
    pub agent_dirs: &'static [&'static str],
    pub skill_dirs: &'static [&'static str],
    pub hook_files: &'static [&'static str],
    pub mcp_files: &'static [&'static str],
    /// Rule directories whose always-apply rules sit in every request (Cursor).
    pub rule_dirs: &'static [&'static str],
}

/// The Claude Code plugin layout, which Codex CLI and Cursor plugins share.
pub const CLAUDE_LAYOUT: BundleLayout = BundleLayout {
    command_dirs: &["commands"],
    command_ext: "md",
    agent_dirs: &["agents"],
    skill_dirs: &["skills"],
    hook_files: &["hooks/hooks.json"],
    mcp_files: &[".mcp.json"],
    rule_dirs: &[],
};

/// One `---`-delimited YAML front matter block, read tolerantly: only the
/// top-level scalar keys the inventory needs.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct FrontMatter {
    pub name: Option<String>,
    pub description: Option<String>,
    pub always_apply: Option<bool>,
}

fn unquote(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        return trimmed[1..trimmed.len() - 1].to_string();
    }
    trimmed.to_string()
}

/// Parse the front matter of a Markdown document. Returns the parsed keys and
/// the body after the block (the whole text when there is none).
pub fn front_matter(text: &str) -> (FrontMatter, &str) {
    let mut out = FrontMatter::default();
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let Some(rest) = text
        .strip_prefix("---\n")
        .or_else(|| text.strip_prefix("---\r\n"))
    else {
        return (out, text);
    };
    let (block, body) = match rest.find("\n---") {
        Some(end) => {
            let after = &rest[end + 4..];
            let body = after
                .strip_prefix("\r\n")
                .or_else(|| after.strip_prefix('\n'))
                .unwrap_or(after);
            (&rest[..end], body)
        }
        None => return (out, text),
    };
    let lines: Vec<&str> = block.lines().collect();
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        index += 1;
        if line.starts_with(' ') || line.starts_with('\t') {
            continue;
        }
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        let scalar = if value == "|" || value == ">" || value == "|-" || value == ">-" {
            // Block scalar: the indented lines that follow.
            let mut parts = Vec::new();
            while index < lines.len()
                && (lines[index].starts_with(' ')
                    || lines[index].starts_with('\t')
                    || lines[index].trim().is_empty())
            {
                parts.push(lines[index].trim());
                index += 1;
            }
            let joiner = if value.starts_with('|') { "\n" } else { " " };
            parts.join(joiner).trim().to_string()
        } else {
            unquote(value)
        };
        match key {
            "name" if !scalar.is_empty() => out.name = Some(scalar),
            "description" if !scalar.is_empty() => out.description = Some(scalar),
            "alwaysApply" => out.always_apply = Some(scalar == "true"),
            _ => {}
        }
    }
    (out, body)
}

/// Manifest-declared paths: a string, or an array of strings. Inline objects
/// are not paths and are handled by the caller.
fn declared_paths(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::String(path)) => vec![path.clone()],
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_string))
            .collect(),
        _ => Vec::new(),
    }
}

fn file_stem(name: &str) -> &str {
    name.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(name)
}

/// Collector shared by the per-kind readers.
pub struct BundleScan<'a> {
    reader: &'a ScopedReader,
    pub contributes: PackageContributions,
    pub context: ContextText,
    pub warnings: Vec<String>,
    commands: BTreeSet<String>,
    agents: BTreeSet<String>,
    skills: BTreeSet<String>,
    hooks: BTreeSet<String>,
    mcp: BTreeSet<String>,
    tools: BTreeSet<String>,
}

impl<'a> BundleScan<'a> {
    pub fn new(reader: &'a ScopedReader) -> Self {
        Self {
            reader,
            contributes: PackageContributions::default(),
            context: ContextText::default(),
            warnings: Vec::new(),
            commands: BTreeSet::new(),
            agents: BTreeSet::new(),
            skills: BTreeSet::new(),
            hooks: BTreeSet::new(),
            mcp: BTreeSet::new(),
            tools: BTreeSet::new(),
        }
    }

    pub fn warn(&mut self, message: String) {
        self.warnings.push(message);
    }

    fn read_doc(&mut self, path: &Path) -> Option<String> {
        match self.reader.read_optional(path, DOCUMENT_CAP) {
            Ok(text) => text,
            Err(error) => {
                self.warn(error.to_string());
                None
            }
        }
    }

    /// Markdown or TOML commands: a file, or a directory of them. Hosts turn
    /// subdirectories into `dir:name` namespaces; the walk stops at
    /// [`MAX_COMMAND_DEPTH`] levels.
    pub fn commands_at(&mut self, path: &Path, ext: &str) {
        self.commands_in(path, ext, None, 0);
    }

    fn commands_in(&mut self, path: &Path, ext: &str, namespace: Option<&str>, depth: u8) {
        if self.reader.is_file(path) {
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            if !name.ends_with(&format!(".{ext}")) {
                return;
            }
            let stem = file_stem(&name).to_string();
            let id = match namespace {
                Some(ns) => format!("{ns}:{stem}"),
                None => stem,
            };
            if let Some(text) = self.read_doc(path) {
                let description = if ext == "toml" {
                    toml_description(&text)
                } else {
                    let (front, body) = front_matter(&text);
                    front.description.or_else(|| first_line(body))
                };
                self.context.push(&id);
                if let Some(description) = description {
                    self.context.push(&description);
                }
            }
            self.commands.insert(id);
            return;
        }
        if depth >= MAX_COMMAND_DEPTH {
            return;
        }
        for entry in self.reader.list_dir(path) {
            let child_ns = if entry.is_dir {
                Some(match namespace {
                    Some(ns) => format!("{ns}:{}", entry.name),
                    None => entry.name.clone(),
                })
            } else {
                namespace.map(str::to_string)
            };
            self.commands_in(&entry.path, ext, child_ns.as_deref(), depth + 1);
        }
    }

    /// Markdown agent definitions: a file, or a directory of them.
    pub fn agents_at(&mut self, path: &Path) {
        let files = if self.reader.is_file(path) {
            vec![path.to_path_buf()]
        } else {
            self.reader
                .list_dir(path)
                .into_iter()
                .filter(|e| !e.is_dir && e.name.ends_with(".md"))
                .map(|e| e.path)
                .collect()
        };
        for file in files {
            let stem = file
                .file_name()
                .map(|n| file_stem(&n.to_string_lossy()).to_string())
                .unwrap_or_default();
            let mut name = stem;
            if let Some(text) = self.read_doc(&file) {
                let (front, _) = front_matter(&text);
                if let Some(declared) = front.name {
                    name = declared;
                }
                self.context.push(&name);
                if let Some(description) = front.description {
                    self.context.push(&description);
                }
            }
            if !name.is_empty() {
                self.agents.insert(name);
            }
        }
    }

    /// Skills: a directory holding `SKILL.md`, or a directory of such
    /// directories.
    pub fn skills_at(&mut self, path: &Path) {
        let direct = path.join("SKILL.md");
        let dirs = if self.reader.is_file(&direct) {
            vec![path.to_path_buf()]
        } else {
            self.reader
                .list_dir(path)
                .into_iter()
                .filter(|e| e.is_dir)
                .map(|e| e.path)
                .collect()
        };
        for dir in dirs {
            let file = dir.join("SKILL.md");
            let Some(text) = self.read_doc(&file) else {
                continue;
            };
            let (front, _) = front_matter(&text);
            let name = front.name.unwrap_or_else(|| {
                dir.file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default()
            });
            self.context.push(&name);
            if let Some(description) = front.description {
                self.context.push(&description);
            }
            if !name.is_empty() {
                self.skills.insert(name);
            }
        }
    }

    /// Always-apply rules (`.mdc` / `.md` with `alwaysApply: true`) are sent
    /// with every request; other rules only describe themselves.
    pub fn rules_at(&mut self, path: &Path) {
        for entry in self.reader.list_dir(path) {
            if entry.is_dir || !(entry.name.ends_with(".mdc") || entry.name.ends_with(".md")) {
                continue;
            }
            let Some(text) = self.read_doc(&entry.path) else {
                continue;
            };
            let (front, body) = front_matter(&text);
            if front.always_apply == Some(true) {
                self.context.push(body);
            } else if let Some(description) = front.description {
                self.context.push(&description);
            }
        }
    }

    /// A whole document every request carries (Gemini CLI's context file).
    pub fn context_file(&mut self, path: &Path) {
        if let Some(text) = self.read_doc(path) {
            self.context.push(&text);
        }
    }

    /// A hooks document: `{ "hooks": { Event: [...] } }` or the event map
    /// itself. Event names are recorded; the definitions count as context.
    pub fn hooks_value(&mut self, value: &Value) {
        let map = value
            .get("hooks")
            .and_then(Value::as_object)
            .or_else(|| value.as_object());
        let Some(map) = map else {
            return;
        };
        for (event, definition) in map {
            if event == "description" || event == "$schema" || event == "version" {
                continue;
            }
            if !(definition.is_array() || definition.is_object()) {
                continue;
            }
            self.hooks.insert(event.clone());
            if let Ok(text) = serde_json::to_string(definition) {
                self.context.push(&format!("{event}: {text}"));
            }
        }
    }

    pub fn hooks_file(&mut self, path: &Path) {
        match self.reader.read_optional(path, MANIFEST_CAP) {
            Ok(Some(text)) => match parse_jsonc(&text) {
                Ok(value) => self.hooks_value(&value),
                Err(error) => self.warn(format!("{}: {error}", path.display())),
            },
            Ok(None) => {}
            Err(error) => self.warn(error.to_string()),
        }
    }

    /// An MCP server map: `{ "mcpServers": {...} }`, `{ "mcp": {...} }` or the
    /// map itself.
    pub fn mcp_value(&mut self, value: &Value) {
        let map = value
            .get("mcpServers")
            .and_then(Value::as_object)
            .or_else(|| value.get("mcp_servers").and_then(Value::as_object))
            .or_else(|| value.as_object());
        if let Some(map) = map {
            for (name, server) in map {
                if server.is_object() {
                    self.mcp.insert(name.clone());
                }
            }
        }
    }

    pub fn mcp_file(&mut self, path: &Path) {
        match self.reader.read_optional(path, MANIFEST_CAP) {
            Ok(Some(text)) => match parse_jsonc(&text) {
                Ok(value) => self.mcp_value(&value),
                Err(error) => self.warn(format!("{}: {error}", path.display())),
            },
            Ok(None) => {}
            Err(error) => self.warn(error.to_string()),
        }
    }

    pub fn tool(&mut self, name: &str) {
        if !name.trim().is_empty() {
            self.tools.insert(name.trim().to_string());
        }
    }

    /// Read a bundle rooted at `root` with `layout`, plus the extra paths and
    /// inline definitions its manifest declares. Declared paths add to the
    /// conventional ones, which is how Claude Code treats them.
    pub fn scan_bundle(&mut self, root: &Path, layout: &BundleLayout, manifest: &Value) {
        let mut command_paths: Vec<_> = layout.command_dirs.iter().map(|d| root.join(d)).collect();
        command_paths.extend(
            declared_paths(manifest.get("commands"))
                .iter()
                .filter_map(|p| join_relative(root, p)),
        );
        let mut seen = BTreeSet::new();
        for path in command_paths {
            if seen.insert(path.clone()) {
                self.commands_at(&path, layout.command_ext);
            }
        }

        let mut agent_paths: Vec<_> = layout.agent_dirs.iter().map(|d| root.join(d)).collect();
        agent_paths.extend(
            declared_paths(manifest.get("agents"))
                .iter()
                .filter_map(|p| join_relative(root, p)),
        );
        let mut seen = BTreeSet::new();
        for path in agent_paths {
            if seen.insert(path.clone()) {
                self.agents_at(&path);
            }
        }

        let mut skill_paths: Vec<_> = layout.skill_dirs.iter().map(|d| root.join(d)).collect();
        skill_paths.extend(
            declared_paths(manifest.get("skills"))
                .iter()
                .filter_map(|p| join_relative(root, p)),
        );
        let mut seen = BTreeSet::new();
        for path in skill_paths {
            if seen.insert(path.clone()) {
                self.skills_at(&path);
            }
        }

        for dir in layout.rule_dirs {
            self.rules_at(&root.join(dir));
        }
        for path in declared_paths(manifest.get("rules"))
            .iter()
            .filter_map(|p| join_relative(root, p))
        {
            self.rules_at(&path);
        }

        match manifest.get("hooks") {
            Some(inline @ Value::Object(_)) => self.hooks_value(inline),
            declared => {
                let mut files: Vec<_> = layout.hook_files.iter().map(|f| root.join(f)).collect();
                files.extend(
                    declared_paths(declared)
                        .iter()
                        .filter_map(|p| join_relative(root, p)),
                );
                let mut seen = BTreeSet::new();
                for file in files {
                    if seen.insert(file.clone()) {
                        self.hooks_file(&file);
                    }
                }
            }
        }

        match manifest.get("mcpServers") {
            Some(inline @ Value::Object(_)) => self.mcp_value(inline),
            declared => {
                let mut files: Vec<_> = layout.mcp_files.iter().map(|f| root.join(f)).collect();
                files.extend(
                    declared_paths(declared)
                        .iter()
                        .filter_map(|p| join_relative(root, p)),
                );
                let mut seen = BTreeSet::new();
                for file in files {
                    if seen.insert(file.clone()) {
                        self.mcp_file(&file);
                    }
                }
            }
        }
    }

    /// Freeze the sets into the wire shape.
    pub fn finish(mut self) -> (PackageContributions, ContextText, Vec<String>) {
        self.contributes = PackageContributions {
            commands: self.commands.into_iter().collect(),
            hooks: self.hooks.into_iter().collect(),
            mcp_servers: self.mcp.into_iter().collect(),
            skills: self.skills.into_iter().collect(),
            agents: self.agents.into_iter().collect(),
            tools: self.tools.into_iter().collect(),
        };
        (self.contributes, self.context, self.warnings)
    }
}

fn first_line(body: &str) -> Option<String> {
    body.lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .map(|line| line.chars().take(200).collect())
}

/// A Gemini CLI TOML command's `description`.
fn toml_description(text: &str) -> Option<String> {
    let doc = text.parse::<toml_edit::DocumentMut>().ok()?;
    doc.get("description")
        .and_then(|item| item.as_str())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn context_text_counts_everything_but_keeps_a_bounded_sample() {
        let mut ctx = ContextText::default();
        ctx.push("  ");
        assert_eq!(ctx.chars, 0);
        ctx.push("abc");
        ctx.push("de");
        assert_eq!(ctx.text, "abc\nde");
        assert_eq!(ctx.chars, 6);
        let big = "x".repeat(CONTEXT_TEXT_CAP * 2);
        ctx.push(&big);
        assert_eq!(ctx.chars, 6 + 1 + (CONTEXT_TEXT_CAP * 2) as u64);
        assert!(ctx.text.len() <= CONTEXT_TEXT_CAP);
        // Multi-byte text is cut on a character boundary.
        let mut cjk = ContextText::default();
        cjk.push(&"汉".repeat(CONTEXT_TEXT_CAP));
        assert!(cjk.text.len() <= CONTEXT_TEXT_CAP);
        assert_eq!(cjk.chars, CONTEXT_TEXT_CAP as u64);
    }

    #[test]
    fn front_matter_reads_scalars_quotes_and_block_scalars() {
        let (front, body) = front_matter(
            "---\nname: \"pdf\"\ndescription: >\n  Reads PDFs\n  and forms\nalwaysApply: true\nmeta:\n  name: nested\n---\nBody\n",
        );
        assert_eq!(front.name.as_deref(), Some("pdf"));
        assert_eq!(front.description.as_deref(), Some("Reads PDFs and forms"));
        assert_eq!(front.always_apply, Some(true));
        assert_eq!(body, "Body\n");
        let (none, whole) = front_matter("# Title\nno front matter");
        assert_eq!(none, FrontMatter::default());
        assert_eq!(whole, "# Title\nno front matter");
        // An unterminated block is not front matter.
        let (open, _) = front_matter("---\nname: x\n");
        assert_eq!(open.name, None);
    }

    fn write(root: &Path, rel: &str, text: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn scans_a_claude_layout_bundle_with_declared_extras() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(
            root,
            "commands/review.md",
            "---\ndescription: Review a PR\n---\nDo it",
        );
        write(root, "commands/git/sync.md", "Sync the branch\n");
        write(
            root,
            "agents/planner.md",
            "---\nname: planner\ndescription: Plans\n---\n",
        );
        write(
            root,
            "skills/pdf/SKILL.md",
            "---\nname: pdf\ndescription: PDF skill\n---\n",
        );
        write(root, "extra/one.md", "---\ndescription: Extra\n---\n");
        write(
            root,
            "hooks/hooks.json",
            r#"{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"x"}]}]}}"#,
        );
        write(
            root,
            ".mcp.json",
            r#"{"mcpServers":{"docs":{"command":"npx"}}}"#,
        );
        let reader = ScopedReader::new([root]);
        let mut scan = BundleScan::new(&reader);
        scan.scan_bundle(
            root,
            &CLAUDE_LAYOUT,
            &serde_json::json!({
                "commands": ["./extra/one.md", "../escape"],
                "mcpServers": { "inline": { "command": "node" } }
            }),
        );
        let (contributes, context, warnings) = scan.finish();
        assert_eq!(contributes.commands, vec!["git:sync", "one", "review"]);
        assert_eq!(contributes.agents, vec!["planner"]);
        assert_eq!(contributes.skills, vec!["pdf"]);
        assert_eq!(contributes.hooks, vec!["PreToolUse"]);
        // Inline MCP replaces the conventional file for this manifest.
        assert_eq!(contributes.mcp_servers, vec!["inline"]);
        assert!(context.text.contains("Review a PR"));
        assert!(context.text.contains("Sync the branch"));
        assert!(context.text.contains("PDF skill"));
        assert!(context.text.contains("PreToolUse"));
        assert!(warnings.is_empty(), "{warnings:?}");
    }

    #[test]
    fn malformed_hook_and_mcp_files_warn_without_failing_the_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "hooks/hooks.json", "{ not json");
        write(root, ".mcp.json", "[1,2");
        write(root, "skills/x/SKILL.md", "no front matter");
        let reader = ScopedReader::new([root]);
        let mut scan = BundleScan::new(&reader);
        scan.scan_bundle(root, &CLAUDE_LAYOUT, &Value::Null);
        let (contributes, _, warnings) = scan.finish();
        assert_eq!(contributes.skills, vec!["x"]);
        assert!(contributes.hooks.is_empty());
        assert_eq!(warnings.len(), 2, "{warnings:?}");
    }

    #[test]
    fn reads_toml_commands_rules_and_context_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(
            root,
            "commands/deploy.toml",
            "description = \"Deploy it\"\nprompt = \"go\"\n",
        );
        write(root, "commands/gcp/logs.toml", "prompt = \"logs\"\n");
        write(root, "commands/broken.toml", "description = ");
        write(
            root,
            "rules/always.mdc",
            "---\nalwaysApply: true\n---\nAlways use tabs",
        );
        write(
            root,
            "rules/sometimes.mdc",
            "---\ndescription: When testing\n---\nBody",
        );
        write(root, "GEMINI.md", "Context for the model");
        let reader = ScopedReader::new([root]);
        let mut scan = BundleScan::new(&reader);
        scan.commands_at(&root.join("commands"), "toml");
        scan.rules_at(&root.join("rules"));
        scan.context_file(&root.join("GEMINI.md"));
        scan.tool("run_shell");
        let (contributes, context, _) = scan.finish();
        assert_eq!(contributes.commands, vec!["broken", "deploy", "gcp:logs"]);
        assert_eq!(contributes.tools, vec!["run_shell"]);
        assert!(context.text.contains("Deploy it"));
        assert!(context.text.contains("Always use tabs"));
        assert!(context.text.contains("When testing"));
        assert!(!context.text.contains("Body"));
        assert!(context.text.contains("Context for the model"));
    }
}
