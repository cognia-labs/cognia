//! Display name → file name. The display name is user text the user agreed to
//! show on this desktop (plan §5); the file name has to be safe in the
//! managed root and stable enough that a rebuild with the same name lands on
//! the same path.
//!
//! The text shown in Info.plist (`CFBundleName`, `CFBundleDisplayName`) keeps
//! more of the original (see [`clean_display_name`]); only the file stem loses
//! path separators.

use unicode_normalization::UnicodeNormalization;

use crate::error::EntryError;
use crate::ids::EntryId;

/// Upper bound for a file stem in UTF-8 bytes. APFS allows 255 bytes per
/// name; the stem leaves room for the longest collision suffix
/// (` (` + 32 hex + `)`) and the extension.
pub const MAX_STEM_BYTES: usize = 120;

/// Upper bound for the cleaned display name written into Info.plist.
pub const MAX_DISPLAY_NAME_BYTES: usize = 255;

/// Prefixes of the hidden working names this crate reserves inside the
/// managed root. A sanitized stem never starts with a dot, so a generated
/// entry name can never collide with them.
pub const STAGING_PREFIX: &str = ".cognia-staging-";
pub const RETIRED_PREFIX: &str = ".cognia-retired-";

/// Format characters that render as nothing but change how a name reads:
/// bidi overrides and isolates turn `gpj.app` into what looks like
/// `ppa.jpg`, zero-width spaces and the BOM hide in plain sight. ZWJ and ZWNJ
/// stay, because emoji sequences and several scripts need them.
fn is_disguising_format_char(c: char) -> bool {
    matches!(
        c,
        '\u{200B}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{2066}'..='\u{2069}'
            | '\u{FEFF}'
    )
}

/// NFC, no control or disguising format characters, whitespace runs folded
/// to one space, trimmed. Shared by the plist name and the file stem.
fn normalize(display_name: &str) -> String {
    // Whitespace first, so a tab or newline separates words instead of
    // gluing them together when the remaining controls are dropped.
    let filtered: String = display_name
        .nfc()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| !c.is_control() && !is_disguising_format_char(*c))
        .collect();
    filtered
        .split(' ')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Cut `text` to at most `max_bytes` on a character boundary, then drop what
/// a cut can leave dangling at the end: a joiner, a variation selector,
/// spaces and dots.
fn truncate(text: &str, max_bytes: usize) -> String {
    let mut end = text.len().min(max_bytes);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end]
        .trim_end_matches(|c: char| {
            c == ' ' || c == '.' || c == '\u{200D}' || ('\u{FE00}'..='\u{FE0F}').contains(&c)
        })
        .to_owned()
}

/// The name for `CFBundleName` / `CFBundleDisplayName`.
pub fn clean_display_name(display_name: &str) -> Result<String, EntryError> {
    let cleaned = truncate(&normalize(display_name), MAX_DISPLAY_NAME_BYTES);
    if cleaned.is_empty() {
        return Err(EntryError::InvalidDisplayName);
    }
    Ok(cleaned)
}

/// The file stem for a display name: NFC, without `/` and `:` (HFS+ shows one
/// as the other), control and disguising format characters, leading dots
/// (which would hide the entry and could collide with this crate's working
/// names) and trailing dots; bounded to [`MAX_STEM_BYTES`].
pub fn safe_stem(display_name: &str) -> Result<String, EntryError> {
    sanitize_stem(display_name, MAX_STEM_BYTES)
}

fn sanitize_stem(display_name: &str, max_bytes: usize) -> Result<String, EntryError> {
    let without_separators: String = normalize(display_name)
        .chars()
        .filter(|c| *c != '/' && *c != ':')
        .collect();
    let folded = normalize(&without_separators);
    let unhidden = folded.trim_start_matches(['.', ' ']);
    let stem = truncate(unhidden, max_bytes);
    if stem.is_empty() {
        return Err(EntryError::InvalidDisplayName);
    }
    Ok(stem)
}

/// The names tried for an entry, in order: `<stem>.<ext>`, then
/// `<stem> (<8 hex>).<ext>`, then `<stem> (<32 hex>).<ext>`. The order only
/// depends on the stem and the id, so the same state always picks the same
/// name.
pub fn candidate_names(stem: &str, entry: &EntryId, extension: &str) -> [String; 3] {
    [
        format!("{stem}.{extension}"),
        format!("{stem} ({}).{extension}", entry.short()),
        format!("{stem} ({}).{extension}", entry.compact()),
    ]
}

/// Whether `name` is something [`candidate_names`] could have produced: one
/// path component, ending in `.<ext>`, whose stem survives sanitizing
/// unchanged. Receipts are read back from disk, so their paths are checked
/// again before anything is joined onto the managed root.
pub fn is_safe_entry_name(name: &str, extension: &str) -> bool {
    let Some(stem) = name.strip_suffix(&format!(".{extension}")) else {
        return false;
    };
    name.len() <= 255 && matches!(sanitize_stem(stem, 255), Ok(clean) if clean == stem)
}

/// The hidden directory a new build is staged in, unique per entry and
/// operation generation.
pub fn staging_name(entry: &EntryId, generation: u64, extension: &str) -> String {
    format!("{STAGING_PREFIX}{entry}-{generation}.{extension}")
}

/// Where the replaced entry goes when the filesystem cannot exchange two
/// paths atomically and the swap falls back to two renames.
pub fn retired_name(entry: &EntryId, generation: u64, extension: &str) -> String {
    format!("{RETIRED_PREFIX}{entry}-{generation}.{extension}")
}

/// Parse a working name back into its entry id and generation.
pub fn parse_working_name(name: &str, extension: &str) -> Option<(EntryId, u64)> {
    let rest = name
        .strip_prefix(STAGING_PREFIX)
        .or_else(|| name.strip_prefix(RETIRED_PREFIX))?
        .strip_suffix(&format!(".{extension}"))?;
    if rest.len() < 38 || rest.as_bytes()[36] != b'-' {
        return None;
    }
    let entry = EntryId::parse(&rest[..36]).ok()?;
    let generation = rest[37..].parse::<u64>().ok()?;
    (rest[37..] == generation.to_string()).then_some((entry, generation))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id() -> EntryId {
        EntryId::parse("0f8fad5b-d9cb-469f-a165-70867728950e").unwrap()
    }

    #[test]
    fn stems_drop_separators_hidden_prefixes_and_controls() {
        assert_eq!(safe_stem("Todo List").unwrap(), "Todo List");
        assert_eq!(safe_stem("a/b:c").unwrap(), "abc");
        assert_eq!(safe_stem("..hidden").unwrap(), "hidden");
        assert_eq!(safe_stem(" . .x").unwrap(), "x");
        assert_eq!(safe_stem("tab\there\nnew\u{7f}").unwrap(), "tab here new");
        assert_eq!(safe_stem("  spaced   out  ").unwrap(), "spaced out");
        assert_eq!(safe_stem("trailing...").unwrap(), "trailing");
        assert_eq!(
            safe_stem("/ :").unwrap_err().code(),
            "desktop_entries_invalid_display_name"
        );
        assert!(safe_stem("...").is_err());
        assert!(safe_stem("").is_err());
        assert!(safe_stem("\u{202E}\u{200B}").is_err());
    }

    #[test]
    fn stems_are_nfc_and_strip_disguising_format_characters() {
        // "é" as e + combining acute becomes the single precomposed char.
        assert_eq!(safe_stem("Cafe\u{301}").unwrap(), "Caf\u{e9}");
        assert_eq!(safe_stem("gpj\u{202E}.app").unwrap(), "gpj.app");
        // Emoji ZWJ sequences survive.
        assert_eq!(safe_stem("👩\u{200D}💻 Dev").unwrap(), "👩\u{200D}💻 Dev");
        assert_eq!(safe_stem("待办清单").unwrap(), "待办清单");
    }

    #[test]
    fn stems_are_bounded_on_character_boundaries() {
        let stem = safe_stem(&"字".repeat(100)).unwrap();
        assert!(stem.len() <= MAX_STEM_BYTES);
        assert_eq!(stem, "字".repeat(MAX_STEM_BYTES / 3));
        // A cut right after the joiner of an emoji sequence drops the joiner.
        let joined = format!("{}{}", "a".repeat(MAX_STEM_BYTES - 7), "👩\u{200D}💻");
        let cut = safe_stem(&joined).unwrap();
        assert_eq!(cut, format!("{}👩", "a".repeat(MAX_STEM_BYTES - 7)));
    }

    #[test]
    fn display_names_keep_separators_but_not_controls() {
        assert_eq!(clean_display_name(" a/b: c\n").unwrap(), "a/b: c");
        assert!(clean_display_name("\u{7}\u{200B}").is_err());
        assert!(clean_display_name(&"x".repeat(400)).unwrap().len() <= MAX_DISPLAY_NAME_BYTES);
    }

    #[test]
    fn collision_candidates_are_deterministic() {
        let names = candidate_names("Todo", &id(), "app");
        assert_eq!(
            names,
            [
                "Todo.app".to_string(),
                "Todo (0f8fad5b).app".to_string(),
                "Todo (0f8fad5bd9cb469fa16570867728950e).app".to_string(),
            ]
        );
        assert_eq!(names, candidate_names("Todo", &id(), "app"));
        let longest = candidate_names(&"字".repeat(40), &id(), "app");
        assert!(longest.iter().all(|name| name.len() <= 255));
    }

    #[test]
    fn entry_names_from_disk_are_rechecked() {
        for good in candidate_names("Todo List", &id(), "app") {
            assert!(is_safe_entry_name(&good, "app"), "{good}");
        }
        for bad in [
            "../Todo.app",
            "a/b.app",
            ".hidden.app",
            "Todo.lnk",
            ".app",
            "Todo .app",
            "x\u{7}.app",
            ".cognia-staging-0f8fad5b-d9cb-469f-a165-70867728950e-1.app",
            "..",
        ] {
            assert!(!is_safe_entry_name(bad, "app"), "{bad}");
        }
    }

    #[test]
    fn working_names_round_trip() {
        let staging = staging_name(&id(), 42, "app");
        assert_eq!(
            staging,
            ".cognia-staging-0f8fad5b-d9cb-469f-a165-70867728950e-42.app"
        );
        assert_eq!(parse_working_name(&staging, "app"), Some((id(), 42)));
        let retired = retired_name(&id(), 7, "app");
        assert_eq!(parse_working_name(&retired, "app"), Some((id(), 7)));
        for bad in [
            ".cognia-staging-0f8fad5b-d9cb-469f-a165-70867728950e-.app",
            ".cognia-staging-0f8fad5b-d9cb-469f-a165-70867728950e-01.app",
            ".cognia-staging-0f8fad5b-d9cb-469f-a165-70867728950e-1.lnk",
            ".cognia-staging-NOTANID-1.app",
            "Todo.app",
        ] {
            assert_eq!(parse_working_name(bad, "app"), None, "{bad}");
        }
    }
}
