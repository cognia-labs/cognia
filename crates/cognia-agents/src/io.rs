//! Format-aware reading and atomic writing for external agent config files.
//!
//! Parses JSON, JSONC, and TOML files into a canonical JSON tree and writes
//! updates back atomically while preserving existing TOML comments and key order.

// Format-aware read/write for agent config files. JSON / JSONC / TOML.
//
// Read returns the canonical JSON tree the frontend adapters consume:
//   - JSON  files: parsed as-is
//   - JSONC files: comments stripped, then parsed as JSON
//   - TOML  files: parsed via `toml_edit`, converted to a serde_json Value
//
// Write goes the other way. For TOML we round-trip through `toml_edit`'s
// `Document` so non-MCP comments and key ordering survive — but only when
// an existing file is present. For a fresh file we emit a minimal TOML.
//
// Atomic write: stage to `<file>.tmp.<ts>`, copy old to `<file>.bak.<ts>`,
// then rename the staged file into place.

use std::ffi::OsString;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static WRITE_NONCE: AtomicU64 = AtomicU64::new(1);

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os: OsString = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

use serde_json::Value as Json;
use toml_edit::DocumentMut;

use super::paths::AgentFormat;

#[derive(Debug)]
pub struct ReadOutcome {
    pub exists: bool,
    /// Raw file content (whatever the on-disk format is). Empty when !exists.
    pub raw: String,
    /// Parsed canonical JSON tree, or `Null` when the file is missing /
    /// empty / unparseable.
    pub parsed: Json,
    /// `Some(error)` when the file existed but parse failed. The frontend
    /// surfaces this so users can fix the file by hand.
    pub parse_error: Option<String>,
}

pub fn read_file(path: &Path, format: AgentFormat) -> ReadOutcome {
    if !path.exists() {
        return ReadOutcome {
            exists: false,
            raw: String::new(),
            parsed: Json::Null,
            parse_error: None,
        };
    }
    if matches!(format, AgentFormat::Yaml) {
        // YAML agent configs (e.g. oh-my-pi's config.yml) are probed read-only
        // for installation detection; we do not expose raw YAML or mutate them.
        return ReadOutcome {
            exists: path.is_file(),
            raw: String::new(),
            parsed: Json::Null,
            parse_error: None,
        };
    }
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) => {
            return ReadOutcome {
                exists: true,
                raw: String::new(),
                parsed: Json::Null,
                parse_error: Some(format!("read: {}", e)),
            }
        }
    };
    if raw.trim().is_empty() {
        return ReadOutcome {
            exists: true,
            raw,
            parsed: Json::Null,
            parse_error: None,
        };
    }
    let parse_result = match format {
        AgentFormat::Json => parse_json(&raw),
        AgentFormat::Jsonc => parse_jsonc(&raw),
        AgentFormat::Toml => parse_toml(&raw),
        AgentFormat::Yaml => Ok(Json::Null),
    };
    match parse_result {
        Ok(parsed) => ReadOutcome {
            exists: true,
            raw,
            parsed,
            parse_error: None,
        },
        Err(e) => ReadOutcome {
            exists: true,
            raw,
            parsed: Json::Null,
            parse_error: Some(e),
        },
    }
}

fn parse_json(raw: &str) -> Result<Json, String> {
    serde_json::from_str(raw).map_err(|e| format!("json parse: {}", e))
}

fn parse_jsonc(raw: &str) -> Result<Json, String> {
    let stripped = strip_jsonc(raw);
    serde_json::from_str(&stripped).map_err(|e| format!("jsonc parse: {}", e))
}

/// Parse TOML text into the canonical JSON tree. Shared with the read-only
/// extension inventory, which reads Codex's `config.toml` through its own
/// size-capped, root-confined reader rather than [`read_file`].
pub(crate) fn parse_toml(raw: &str) -> Result<Json, String> {
    let doc: DocumentMut = raw
        .parse::<DocumentMut>()
        .map_err(|e| format!("toml parse: {}", e))?;
    Ok(toml_to_json(&doc.as_item().clone()))
}

/// Strip `//` line comments, `/* ... */` block comments, and trailing commas
/// from JSONC. Hand-rolled (rather than pulling another crate) because the
/// rules are short and well-defined for this use.
///
/// `pub(crate)` because VS Code writes JSONC in more than one place the app has
/// to read — `codeserver`'s `argv.json` parser needs the same rules, and a second
/// hand-rolled stripper is a second set of escaping bugs.
/// Public across the crate boundary (ADR-0067): `codeserver::profile` and
/// `codeserver::process` read JSONC settings through it, and they stayed in
/// `app_lib` when this module moved out.
pub fn strip_jsonc(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let mut in_string = false;
    let mut escape = false;

    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            out.push(b);
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        // Line comment
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        if b == b'"' {
            in_string = true;
            out.push(b);
            i += 1;
            continue;
        }
        out.push(b);
        i += 1;
    }

    // Strip trailing commas before `}` or `]`. Cheap second pass.
    let s = String::from_utf8(out).unwrap_or_default();
    remove_trailing_commas(&s)
}

fn remove_trailing_commas(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut in_string = false;
    let mut escape = false;
    let mut last_comma_idx: Option<usize> = None;

    for (i, &b) in bytes.iter().enumerate() {
        if in_string {
            out.push(b);
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        if b == b'"' {
            in_string = true;
            out.push(b);
            last_comma_idx = None;
            continue;
        }
        if b.is_ascii_whitespace() {
            out.push(b);
            continue;
        }
        if b == b',' {
            last_comma_idx = Some(out.len());
            out.push(b);
            continue;
        }
        if (b == b'}' || b == b']') && last_comma_idx.is_some() {
            // Walk back over whitespace already in `out` to find the comma we noted.
            if let Some(idx) = last_comma_idx {
                // Confirm only whitespace between the comma and now.
                let trailing = &out[idx + 1..];
                if trailing.iter().all(|c| c.is_ascii_whitespace()) {
                    out.remove(idx);
                }
            }
        }
        out.push(b);
        last_comma_idx = None;
        let _ = i;
    }

    String::from_utf8(out).unwrap_or_default()
}

fn toml_to_json(item: &toml_edit::Item) -> Json {
    match item {
        toml_edit::Item::None => Json::Null,
        toml_edit::Item::Value(v) => toml_value_to_json(v),
        toml_edit::Item::Table(t) => {
            let mut map = serde_json::Map::new();
            for (k, v) in t.iter() {
                map.insert(k.to_string(), toml_to_json(v));
            }
            Json::Object(map)
        }
        toml_edit::Item::ArrayOfTables(a) => {
            let mut arr = Vec::new();
            for t in a.iter() {
                let mut map = serde_json::Map::new();
                for (k, v) in t.iter() {
                    map.insert(k.to_string(), toml_to_json(v));
                }
                arr.push(Json::Object(map));
            }
            Json::Array(arr)
        }
    }
}

fn toml_value_to_json(v: &toml_edit::Value) -> Json {
    match v {
        toml_edit::Value::String(s) => Json::String(s.value().clone()),
        toml_edit::Value::Integer(n) => Json::Number((*n.value()).into()),
        toml_edit::Value::Float(f) => serde_json::Number::from_f64(*f.value())
            .map(Json::Number)
            .unwrap_or(Json::Null),
        toml_edit::Value::Boolean(b) => Json::Bool(*b.value()),
        toml_edit::Value::Datetime(dt) => Json::String(dt.value().to_string()),
        toml_edit::Value::Array(arr) => Json::Array(arr.iter().map(toml_value_to_json).collect()),
        toml_edit::Value::InlineTable(t) => {
            let mut map = serde_json::Map::new();
            for (k, v) in t.iter() {
                map.insert(k.to_string(), toml_value_to_json(v));
            }
            Json::Object(map)
        }
    }
}

#[derive(Debug)]
pub struct WriteOutcome {
    pub path: PathBuf,
    pub backup_path: Option<PathBuf>,
}

/// Follow a symlink chain (including dangling targets whose parent exists) so
/// atomic `rename` updates the target file instead of replacing the symlink.
fn resolve_write_target(path: &Path) -> Result<PathBuf, String> {
    let mut current = path.to_path_buf();
    for _ in 0..40 {
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let target = fs::read_link(&current)
                    .map_err(|e| format!("read symlink {}: {}", current.display(), e))?;
                current = if target.is_absolute() {
                    target
                } else {
                    current
                        .parent()
                        .unwrap_or_else(|| Path::new("."))
                        .join(target)
                };
            }
            Ok(_) => return Ok(current),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(current),
            Err(err) => return Err(format!("stat {}: {}", current.display(), err)),
        }
    }
    Err(format!(
        "symlink resolution exceeded maximum depth: {}",
        path.display()
    ))
}

#[derive(Debug, Clone, Copy)]
pub enum ExpectedDiskState<'a> {
    Unchecked,
    Absent,
    Present(&'a str),
}

fn check_external_modification(
    target: &Path,
    expected: ExpectedDiskState<'_>,
) -> Result<(), String> {
    match expected {
        ExpectedDiskState::Unchecked => Ok(()),
        ExpectedDiskState::Absent => {
            if target.exists() {
                return Err(format!(
                    "external_modification: {} was created on disk before save; reload and retry",
                    target.display()
                ));
            }
            Ok(())
        }
        ExpectedDiskState::Present(expected_raw) => {
            let current = fs::read_to_string(target).map_err(|e| {
                format!(
                    "external_modification: expected existing file {} could not be re-read ({})",
                    target.display(),
                    e
                )
            })?;
            if current != expected_raw {
                return Err(format!(
                    "external_modification: {} changed on disk since it was read; refusing to overwrite",
                    target.display()
                ));
            }
            Ok(())
        }
    }
}

/// Kernel-atomic exclusive creation for `ExpectedDiskState::Absent`: hard-links
/// the already-synced `tmp_path` into `target` (zero TOCTOU: `AlreadyExists` if
/// another process created `target` concurrently), with an `O_CREAT|O_EXCL`
/// (`create_new`) fallback on filesystems that disallow hard links.
fn create_file_exclusively(
    tmp_path: &Path,
    target: &Path,
    serialized: &str,
) -> Result<(), String> {
    match fs::hard_link(tmp_path, target) {
        Ok(()) => {
            let _ = fs::remove_file(tmp_path);
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(tmp_path);
            Err(format!(
                "external_modification: {} was created on disk before save; reload and retry",
                target.display()
            ))
        }
        Err(_) => {
            let _ = fs::remove_file(tmp_path);
            let mut f = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(target)
                .map_err(|e| {
                    if e.kind() == std::io::ErrorKind::AlreadyExists {
                        format!(
                            "external_modification: {} was created on disk before save; reload and retry",
                            target.display()
                        )
                    } else {
                        format!("create target exclusively: {}", e)
                    }
                })?;
            f.write_all(serialized.as_bytes())
                .map_err(|e| format!("write target: {}", e))?;
            f.sync_all().ok();
            Ok(())
        }
    }
}

/// Atomically replace `target` with `tmp_path` on POSIX, and fall back to
/// backup-guarded remove+rename on Windows where `fs::rename` refuses to
/// overwrite an existing file.
fn replace_file(
    tmp_path: &Path,
    target: &Path,
    backup_path: Option<&Path>,
) -> Result<(), String> {
    match fs::rename(tmp_path, target) {
        Ok(()) => Ok(()),
        #[cfg(windows)]
        Err(_) if target.exists() => {
            fs::remove_file(target).map_err(|e| {
                let _ = fs::remove_file(tmp_path);
                format!("remove existing target before rename: {}", e)
            })?;
            fs::rename(tmp_path, target).map_err(|e| {
                let _ = fs::remove_file(tmp_path);
                if let Some(bak) = backup_path {
                    let _ = fs::copy(bak, target);
                }
                format!("rename into place: {}", e)
            })
        }
        Err(e) => {
            let _ = backup_path;
            let _ = fs::remove_file(tmp_path);
            Err(format!("rename into place: {}", e))
        }
    }
}

pub fn write_file(
    path: &Path,
    format: AgentFormat,
    value: &Json,
    existing_raw: Option<&str>,
) -> Result<WriteOutcome, String> {
    let expected = match existing_raw {
        Some(raw) => ExpectedDiskState::Present(raw),
        None => ExpectedDiskState::Unchecked,
    };
    write_file_checked(path, format, value, expected)
}

pub fn write_file_checked(
    path: &Path,
    format: AgentFormat,
    value: &Json,
    expected: ExpectedDiskState<'_>,
) -> Result<WriteOutcome, String> {
    let target = resolve_write_target(path)?;

    // Make sure the parent directory exists. We don't auto-create the agent's
    // home dir if it's missing — that means the agent isn't installed.
    // A bare relative filename has `parent() == Some("")`, which refers to CWD.
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err(format!(
                "agent directory missing: {} (agent not installed?)",
                parent.display()
            ));
        }
    }

    check_external_modification(&target, expected)?;
    let existing_raw = match expected {
        ExpectedDiskState::Present(raw) => Some(raw),
        ExpectedDiskState::Absent | ExpectedDiskState::Unchecked => None,
    };

    let serialized = match format {
        AgentFormat::Json => serialize_json(value),
        AgentFormat::Jsonc => serialize_jsonc(value, existing_raw),
        AgentFormat::Toml => serialize_toml(value, existing_raw)?,
        AgentFormat::Yaml => return Err("yaml agent config is read-only".to_string()),
    };

    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let seq = WRITE_NONCE.fetch_add(1, Ordering::Relaxed);

    // Capture existing permissions so atomic rename never widens `0600` files.
    let prior_perms = fs::metadata(&target).ok().map(|m| m.permissions());

    // Backup the existing target file (if any) using OsString append so
    // extensionless dotfiles never acquire double dots (`..bak.`).
    let backup_path = if target.exists() {
        let bp = append_suffix(&target, &format!(".bak.{ts}.{seq}"));
        fs::copy(&target, &bp).map_err(|e| format!("backup: {}", e))?;
        Some(bp)
    } else {
        None
    };

    let tmp_path = append_suffix(&target, &format!(".tmp.{}.{}.{}", std::process::id(), ts, seq));
    {
        let mut f = fs::File::create(&tmp_path).map_err(|e| format!("create tmp: {}", e))?;
        if let Some(perms) = prior_perms {
            let _ = fs::set_permissions(&tmp_path, perms);
        }
        f.write_all(serialized.as_bytes())
            .map_err(|e| format!("write tmp: {}", e))?;
        f.sync_all().ok();
    }
    // Re-check immediately before publish to narrow the TOCTOU window.
    if let Err(err) = check_external_modification(&target, expected) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    if matches!(expected, ExpectedDiskState::Absent) {
        create_file_exclusively(&tmp_path, &target, &serialized)?;
    } else {
        replace_file(&tmp_path, &target, backup_path.as_deref())?;
    }

    Ok(WriteOutcome {
        path: path.to_path_buf(),
        backup_path,
    })
}

/// Comment-preserving JSONC serializer. When editing an existing JSONC root
/// object, untouched top-level keys and all `//` / `/* ... */` comments stay
/// byte-for-byte intact; only modified, added, or removed keys are patched.
/// Round-trip verified against `parse_jsonc`; falls back to clean JSON only
/// for new/empty files or non-object roots.
fn serialize_jsonc(value: &Json, existing_raw: Option<&str>) -> String {
    let Some(raw) = existing_raw.filter(|s| !s.trim().is_empty()) else {
        return serialize_json(value);
    };
    let Some(target_obj) = value.as_object() else {
        return serialize_json(value);
    };
    if let Some(patched) = patch_jsonc_object(raw, target_obj) {
        if parse_jsonc(&patched).ok().as_ref() == Some(value) {
            return patched;
        }
    }
    serialize_json(value)
}

#[derive(Debug)]
struct JsoncMemberSpan {
    key: String,
    member_start: usize,
    indent: String,
    val_start: usize,
    val_end: usize,
    comma_end: Option<usize>,
}

fn skip_ws_and_comments(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        break;
    }
    i
}

fn scan_string_end(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut i = start + 1;
    let mut escape = false;
    while i < bytes.len() {
        let b = bytes[i];
        if escape {
            escape = false;
        } else if b == b'\\' {
            escape = true;
        } else if b == b'"' {
            return Some(i + 1);
        }
        i += 1;
    }
    None
}

fn scan_value_end(bytes: &[u8], start: usize) -> Option<usize> {
    let first = *bytes.get(start)?;
    match first {
        b'"' => scan_string_end(bytes, start),
        b'{' | b'[' => {
            let mut depth = 0usize;
            let mut i = start;
            while i < bytes.len() {
                i = skip_ws_and_comments(bytes, i);
                if i >= bytes.len() {
                    return None;
                }
                match bytes[i] {
                    b'"' => i = scan_string_end(bytes, i)?,
                    b'{' | b'[' => {
                        depth += 1;
                        i += 1;
                    }
                    b'}' | b']' => {
                        depth = depth.checked_sub(1)?;
                        i += 1;
                        if depth == 0 {
                            return Some(i);
                        }
                    }
                    _ => i += 1,
                }
            }
            None
        }
        _ => {
            let mut i = start;
            while i < bytes.len() {
                let b = bytes[i];
                if b.is_ascii_whitespace()
                    || b == b','
                    || b == b'}'
                    || b == b']'
                    || (b == b'/'
                        && i + 1 < bytes.len()
                        && (bytes[i + 1] == b'/' || bytes[i + 1] == b'*'))
                {
                    break;
                }
                i += 1;
            }
            (i > start).then_some(i)
        }
    }
}

fn line_indent_before(raw: &str, pos: usize) -> (usize, String) {
    let line_start = raw[..pos].rfind('\n').map(|idx| idx + 1).unwrap_or(0);
    let prefix = &raw[line_start..pos];
    if prefix.chars().all(|c| c == ' ' || c == '\t') {
        (line_start, prefix.to_string())
    } else {
        (pos, "  ".to_string())
    }
}

fn format_json_indented(value: &Json, indent: &str) -> String {
    let pretty = serde_json::to_string_pretty(value).unwrap_or_else(|_| "null".to_string());
    if indent.is_empty() || !pretty.contains('\n') {
        return pretty;
    }
    let mut lines = pretty.lines();
    let mut out = String::with_capacity(pretty.len() + indent.len() * 4);
    if let Some(first) = lines.next() {
        out.push_str(first);
    }
    for line in lines {
        out.push('\n');
        out.push_str(indent);
        out.push_str(line);
    }
    out
}

fn patch_jsonc_object(
    raw: &str,
    target_obj: &serde_json::Map<String, Json>,
) -> Option<String> {
    let existing_json = parse_jsonc(raw).ok()?;
    let existing_obj = existing_json.as_object()?;
    let bytes = raw.as_bytes();

    let open_brace = skip_ws_and_comments(bytes, 0);
    if bytes.get(open_brace) != Some(&b'{') {
        return None;
    }

    let mut members: Vec<JsoncMemberSpan> = Vec::new();
    let mut i = skip_ws_and_comments(bytes, open_brace + 1);
    let close_brace = loop {
        if i >= bytes.len() {
            return None;
        }
        if bytes[i] == b'}' {
            break i;
        }
        let key_start = i;
        let key_end = scan_string_end(bytes, key_start)?;
        let key: String = serde_json::from_str(&raw[key_start..key_end]).ok()?;
        let (member_start, indent) = line_indent_before(raw, key_start);
        let colon = skip_ws_and_comments(bytes, key_end);
        if bytes.get(colon) != Some(&b':') {
            return None;
        }
        let val_start = skip_ws_and_comments(bytes, colon + 1);
        let val_end = scan_value_end(bytes, val_start)?;
        let after_val = skip_ws_and_comments(bytes, val_end);
        let (comma_end, next_pos) = if bytes.get(after_val) == Some(&b',') {
            (Some(after_val + 1), skip_ws_and_comments(bytes, after_val + 1))
        } else {
            (None, after_val)
        };
        members.push(JsoncMemberSpan {
            key,
            member_start,
            indent,
            val_start,
            val_end,
            comma_end,
        });
        i = next_pos;
    };

    let eol = if raw.contains("\r\n") { "\r\n" } else { "\n" };
    let had_trailing_comma = members.last().is_some_and(|m| m.comma_end.is_some());
    let default_indent = members
        .first()
        .map(|m| m.indent.clone())
        .unwrap_or_else(|| "  ".to_string());
    let added_keys: Vec<(&String, &Json)> = target_obj
        .iter()
        .filter(|(k, _)| !existing_obj.contains_key(*k))
        .collect();

    // Apply edits strictly from back to front: insert new keys at the exact
    // parsed `close_brace` FIRST (immune to `}` inside trailing comments), then
    // patch/remove existing members in reverse so all earlier offsets stay valid.
    let mut out = raw.to_string();

    if !added_keys.is_empty() {
        let line_start = out[..close_brace].rfind('\n').map(|idx| idx + 1).unwrap_or(0);
        let brace_prefix = &out[line_start..close_brace];
        let at_line_start = brace_prefix.chars().all(|c| c == ' ' || c == '\t');
        let insertion_pos = if at_line_start { line_start } else { close_brace };

        let mut addition = String::new();
        if !at_line_start && !out[..insertion_pos].ends_with('\n') {
            addition.push_str(eol);
        }
        for (idx, (k, v)) in added_keys.iter().enumerate() {
            let key_json = serde_json::to_string(k).ok()?;
            let mut val_json = format_json_indented(v, &default_indent);
            if eol == "\r\n" {
                val_json = val_json.replace('\n', "\r\n");
            }
            addition.push_str(&default_indent);
            addition.push_str(&key_json);
            addition.push_str(": ");
            addition.push_str(&val_json);
            if idx + 1 < added_keys.len() || had_trailing_comma {
                addition.push(',');
            }
            addition.push_str(eol);
        }
        out.insert_str(insertion_pos, &addition);
    }

    let mut any_surviving = false;

    for member in members.iter().rev() {
        match target_obj.get(&member.key) {
            Some(new_val) => {
                let is_last_surviving = !any_surviving;
                any_surviving = true;
                let needs_trailing_comma =
                    is_last_surviving && member.comma_end.is_none() && !added_keys.is_empty();
                let drop_dangling_comma = is_last_surviving
                    && added_keys.is_empty()
                    && !had_trailing_comma
                    && member.comma_end.is_some();

                if drop_dangling_comma {
                    if let Some(ce) = member.comma_end {
                        out.replace_range(ce - 1..ce, "");
                    }
                }
                if existing_obj.get(&member.key) != Some(new_val) {
                    let mut replacement = format_json_indented(new_val, &member.indent);
                    if eol == "\r\n" {
                        replacement = replacement.replace('\n', "\r\n");
                    }
                    if needs_trailing_comma {
                        replacement.push(',');
                    }
                    out.replace_range(member.val_start..member.val_end, &replacement);
                } else if needs_trailing_comma {
                    out.insert(member.val_end, ',');
                }
            }
            None => {
                // Remove member and trailing newline if this removes the entire line.
                let mut remove_end = member.comma_end.unwrap_or(member.val_end);
                let tail = &out[remove_end..];
                if let Some(nl) = tail.find('\n') {
                    if tail[..nl]
                        .chars()
                        .all(|c| c == ' ' || c == '\t' || c == '\r')
                    {
                        remove_end += nl + 1;
                    }
                }
                out.replace_range(member.member_start..remove_end, "");
            }
        }
    }

    Some(out)
}

fn serialize_json(value: &Json) -> String {
    // 2-space indent matches what Claude Code / Cursor / VS Code write.
    let mut s = serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string());
    // serde_json uses 2-space by default for to_string_pretty — confirmed.
    if !s.ends_with('\n') {
        s.push('\n');
    }
    s
}

/// TOML serialize. When an existing TOML file is provided, we round-trip
/// through `toml_edit::DocumentMut` so non-managed sections (and their
/// comments / spacing) survive. We rebuild the `[mcp_servers.*]` section
/// from scratch off our `value`.
fn serialize_toml(value: &Json, existing_raw: Option<&str>) -> Result<String, String> {
    let mut doc: DocumentMut = match existing_raw {
        Some(r) if !r.trim().is_empty() => r
            .parse::<DocumentMut>()
            .map_err(|e| format!("re-parse existing toml: {}", e))?,
        _ => DocumentMut::new(),
    };

    // Drop both the canonical and typo'd MCP keys; we rebuild from `value`.
    doc.remove("mcp_servers");
    remove_legacy_dotted_mcp_servers(&mut doc);

    // Pull mcp_servers out of the JSON tree we got from the adapter.
    if let Json::Object(root) = value {
        if let Some(Json::Object(map)) = root.get("mcp_servers") {
            let mut table = toml_edit::Table::new();
            for (name, entry) in map.iter() {
                let mut t = toml_edit::Table::new();
                if let Json::Object(fields) = entry {
                    for (k, v) in fields.iter() {
                        if let Some(item) = json_to_toml(v) {
                            t.insert(k, item);
                        }
                    }
                }
                table.insert(name, toml_edit::Item::Table(t));
            }
            doc.insert("mcp_servers", toml_edit::Item::Table(table));
        }

        // Other top-level keys (model, custom_section, etc.) are already in the
        // existing document; if the JSON tree contains *new* top-level fields the
        // adapter added, copy those across too.
        for (k, v) in root.iter() {
            if k == "mcp_servers" || k == "mcp.servers" {
                continue;
            }
            if doc.contains_key(k) {
                continue; // existing value preserved verbatim by toml_edit
            }
            if let Some(item) = json_to_toml(v) {
                doc.insert(k, item);
            }
        }
    }

    Ok(doc.to_string())
}

fn remove_legacy_dotted_mcp_servers(doc: &mut DocumentMut) {
    let remove_mcp = match doc.get_mut("mcp").and_then(|item| item.as_table_mut()) {
        Some(table) => {
            table.remove("servers");
            table.is_empty()
        }
        None => false,
    };

    if remove_mcp {
        doc.remove("mcp");
    }
}

fn json_to_toml(v: &Json) -> Option<toml_edit::Item> {
    use toml_edit::Item;
    match v {
        Json::Null => None,
        Json::Bool(b) => Some(Item::Value(toml_edit::Value::from(*b))),
        Json::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(Item::Value(toml_edit::Value::from(i)))
            } else {
                n.as_f64().map(|f| Item::Value(toml_edit::Value::from(f)))
            }
        }
        Json::String(s) => Some(Item::Value(toml_edit::Value::from(s.as_str()))),
        Json::Array(arr) => {
            let mut a = toml_edit::Array::new();
            for item in arr {
                if let Some(toml_edit::Item::Value(val)) = json_to_toml(item) {
                    a.push(val);
                }
            }
            Some(Item::Value(toml_edit::Value::Array(a)))
        }
        Json::Object(map) => {
            // Inline table — short and matches what Codex's auto-gen writes for env.
            let mut t = toml_edit::InlineTable::new();
            for (k, val) in map.iter() {
                if let Some(toml_edit::Item::Value(v)) = json_to_toml(val) {
                    t.insert(k, v);
                }
            }
            Some(Item::Value(toml_edit::Value::InlineTable(t)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_toml_maps_quoted_table_keys_and_reports_errors() {
        let parsed = parse_toml(
            "[plugins.\"pdf@openai\"]\nenabled = false\n[marketplaces.team]\nsource = \"https://x\"\n",
        )
        .unwrap();
        assert_eq!(parsed["plugins"]["pdf@openai"]["enabled"], json!(false));
        assert_eq!(parsed["marketplaces"]["team"]["source"], json!("https://x"));
        assert!(parse_toml("[unterminated")
            .unwrap_err()
            .starts_with("toml parse"));
    }

    #[test]
    fn serialize_toml_removes_legacy_dotted_mcp_servers_table() {
        let existing = r#"
model = "gpt-5"

[mcp.servers.old]
command = "old"
"#;
        let value = json!({
            "mcp_servers": {
                "new": {
                    "command": "new"
                }
            }
        });

        let serialized = serialize_toml(&value, Some(existing)).unwrap();

        assert!(!serialized.contains("[mcp.servers."));
        assert!(serialized.contains("[mcp_servers.new]"));
        assert!(serialized.contains(r#"command = "new""#));
    }

    #[test]
    fn serialize_toml_preserves_unrelated_mcp_table_fields() {
        let existing = r#"
[mcp]
enabled = true

[mcp.servers.old]
command = "old"
"#;
        let value = json!({
            "mcp_servers": {
                "new": {
                    "command": "new"
                }
            }
        });

        let serialized = serialize_toml(&value, Some(existing)).unwrap();

        assert!(serialized.contains("[mcp]"));
        assert!(serialized.contains("enabled = true"));
        assert!(!serialized.contains("[mcp.servers."));
        assert!(serialized.contains("[mcp_servers.new]"));
    }

    #[test]
    fn write_file_preserves_jsonc_comments_and_untouched_keys() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let original = r#"{
  // User editor preference — must survive MCP sync
  "editor.fontSize": 14,
  /* Multi-line block comment
     describing MCP servers */
  "mcpServers": {
    "old": { "command": "old" }
  },
  // Trailing comment
  "theme": "dark"
}
"#;
        fs::write(&path, original).unwrap();

        let next = json!({
            "editor.fontSize": 14,
            "mcpServers": {
                "new": { "command": "npx", "args": ["-y", "demo"] }
            },
            "theme": "dark",
            "addedFlag": true
        });

        write_file(&path, AgentFormat::Jsonc, &next, Some(original)).unwrap();
        let written = fs::read_to_string(&path).unwrap();
        assert!(written.contains("// User editor preference — must survive MCP sync"));
        assert!(written.contains("/* Multi-line block comment"));
        assert!(written.contains("// Trailing comment"));
        assert_eq!(parse_jsonc(&written).unwrap(), next);
    }

    #[test]
    fn write_file_detects_external_modification_and_refuses_to_clobber() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let original = "{\n  \"a\": 1\n}\n";
        fs::write(&path, original).unwrap();
        fs::write(&path, "{\n  \"a\": 999\n}\n").unwrap();

        let err = write_file(&path, AgentFormat::Json, &json!({"a": 2}), Some(original))
            .expect_err("concurrent external edit must fail");
        assert!(err.contains("external_modification"), "got: {err}");
        assert_eq!(fs::read_to_string(&path).unwrap(), "{\n  \"a\": 999\n}\n");
    }

    #[cfg(unix)]
    #[test]
    fn write_file_preserves_symlink_by_updating_its_target() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let real_path = dir.path().join("dotfiles-settings.json");
        let link_path = dir.path().join("settings.json");
        let initial = "{\n  \"mcpServers\": {}\n}\n";
        fs::write(&real_path, initial).unwrap();
        symlink(&real_path, &link_path).unwrap();

        let next = json!({ "mcpServers": { "fs": { "command": "mcp-fs" } } });
        write_file(&link_path, AgentFormat::Json, &next, Some(initial)).unwrap();

        assert!(
            fs::symlink_metadata(&link_path)
                .unwrap()
                .file_type()
                .is_symlink(),
            "symlink must stay a symlink after write_file"
        );
        let parsed: Json =
            serde_json::from_str(&fs::read_to_string(&real_path).unwrap()).unwrap();
        assert_eq!(parsed, next);
    }

    #[test]
    fn write_file_jsonc_handles_trailing_brace_comment_key_deletion_and_crlf() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let original = "{\r\n  // Keep me\r\n  \"a\": 1,\r\n  \"b\": 2\r\n} // example: { \"ignored\": true }\r\n";
        fs::write(&path, original).unwrap();

        // Add key `c` when trailing comment contains `}` — comments must survive.
        let added = json!({ "a": 1, "b": 2, "c": 3 });
        write_file(&path, AgentFormat::Jsonc, &added, Some(original)).unwrap();
        let after_add = fs::read_to_string(&path).unwrap();
        assert!(after_add.contains("// Keep me"), "lost comment: {after_add}");
        assert!(after_add.contains("// example: { \"ignored\": true }"));
        assert!(after_add.contains("\r\n"), "lost CRLF");
        assert_eq!(parse_jsonc(&after_add).unwrap(), added);

        // Delete last keys `b` and `c` — must not leave a dangling trailing comma on `a`.
        let reduced = json!({ "a": 1 });
        write_file(&path, AgentFormat::Jsonc, &reduced, Some(&after_add)).unwrap();
        let after_del = fs::read_to_string(&path).unwrap();
        assert!(after_del.contains("// Keep me"));
        assert!(
            !after_del.contains("\"a\": 1,"),
            "dangling trailing comma left on strict JSON: {after_del}"
        );
        assert_eq!(parse_jsonc(&after_del).unwrap(), reduced);
    }

    #[cfg(unix)]
    #[test]
    fn write_file_preserves_0600_permissions_and_avoids_double_dot_on_extensionless_target() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = tempfile::tempdir().unwrap();
        let real_path = dir.path().join("dotfile-settings");
        let link_path = dir.path().join("settings.json");
        let initial = "{\n  \"a\": 1\n}\n";
        fs::write(&real_path, initial).unwrap();
        fs::set_permissions(&real_path, fs::Permissions::from_mode(0o600)).unwrap();
        symlink(&real_path, &link_path).unwrap();

        let outcome = write_file(&link_path, AgentFormat::Json, &json!({"a": 2}), Some(initial))
            .expect("write succeeds");
        let backup = outcome.backup_path.expect("backup created");
        assert!(
            !backup.to_string_lossy().contains("..bak."),
            "unexpected double-dot backup path: {}",
            backup.display()
        );
        let mode = fs::metadata(&real_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "0600 permissions must be preserved");
    }

    #[test]
    fn write_file_checked_absent_refuses_when_file_was_created_concurrently() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");

        // Fresh creation succeeds when file is absent.
        write_file_checked(&path, AgentFormat::Json, &json!({"a": 1}), ExpectedDiskState::Absent)
            .expect("first write succeeds");
        assert_eq!(
            serde_json::from_str::<Json>(&fs::read_to_string(&path).unwrap()).unwrap(),
            json!({"a": 1})
        );

        // A second writer believing the file is still absent must be rejected.
        let err = write_file_checked(
            &path,
            AgentFormat::Json,
            &json!({"b": 2}),
            ExpectedDiskState::Absent,
        )
        .unwrap_err();
        assert!(
            err.starts_with("external_modification:"),
            "expected external_modification error, got: {err}"
        );
        assert_eq!(
            serde_json::from_str::<Json>(&fs::read_to_string(&path).unwrap()).unwrap(),
            json!({"a": 1})
        );
    }

    #[test]
    fn create_file_exclusively_rejects_concurrent_target_and_cleans_tmp() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("settings.json");
        let tmp = dir.path().join("settings.json.tmp.1");
        fs::write(&target, r#"{"ext":true}"#).unwrap();
        fs::write(&tmp, r#"{"cognia":true}"#).unwrap();

        let err = create_file_exclusively(&tmp, &target, r#"{"cognia":true}"#).unwrap_err();
        assert!(err.starts_with("external_modification:"), "got: {err}");
        assert!(!tmp.exists(), "staged tmp must be removed on conflict");
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"{"ext":true}"#);
    }
}
