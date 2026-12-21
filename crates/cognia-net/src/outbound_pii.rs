//! Native outbound PII gate shared by host-side network transports.
//!
//! This mirrors the leak-detection half of `@cognia/redact` so callers that
//! bypass the renderer still cannot send recognized PII to a cloud service.
//!
//! Only the kinds that FAIL `hasNoLeakingPii` on the TypeScript side are
//! mirrored here. `CREDENTIAL_PATH` (`~/.ssh/…`, `.aws`, `.kube`, …) is
//! redact-only in `@cognia/redact` — naming a path leaks no secret — so it is
//! deliberately absent from this gate. Like the TS gate, [`has_no_leaking_pii`]
//! scans the raw text and then the [`normalize_for_redaction`] view, so a
//! secret split by a terminal escape or reordered by a bidi override is still
//! caught.

use std::sync::OnceLock;

use regex::Regex;

fn sensitive_pattern() -> &'static Regex {
    static SENSITIVE: OnceLock<Regex> = OnceLock::new();
    SENSITIVE.get_or_init(|| {
        Regex::new(concat!(
            r"(?i)(?:",
            r"\b(?:sk-(?:ant-|proj-)?[a-z0-9_-]{16,}|[sr]k_(?:live|test)_[a-z0-9]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|xox[abprs]-[a-z0-9-]{10,}|xapp-[a-z0-9-]{10,}|aiza[a-z0-9_-]{20,}|akia[a-z0-9]{16})\b",
            r"|\beyj[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b",
            r"|-----begin (?:[a-z0-9]+ )*private key-----",
            r"|\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b",
            r"|\b(?:[0-9a-f]{1,4}:){2,}:(?:[0-9a-f]{1,4}:?)*[0-9a-f]{1,4}\b",
            r")"
        ))
        .expect("static outbound PII regex")
    })
}

fn email_pattern() -> &'static Regex {
    static EMAIL: OnceLock<Regex> = OnceLock::new();
    EMAIL.get_or_init(|| {
        Regex::new(r"(?i)[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}").expect("static email regex")
    })
}

fn anonymized_noreply_email_pattern() -> &'static Regex {
    static NOREPLY: OnceLock<Regex> = OnceLock::new();
    NOREPLY.get_or_init(|| {
        Regex::new(r"(?i)@(?:users\.)?noreply\.(?:github|gitlab)\.com$|^noreply@(?:anthropic|github|gitlab)\.com$")
            .expect("static noreply email regex")
    })
}

fn cn_id_pattern() -> &'static Regex {
    static CN_ID: OnceLock<Regex> = OnceLock::new();
    CN_ID.get_or_init(|| Regex::new(r"(?i)\b\d{17}[0-9x]\b").expect("static CN ID regex"))
}

fn url_cred_pattern() -> &'static Regex {
    static URL_CRED: OnceLock<Regex> = OnceLock::new();
    URL_CRED.get_or_init(|| {
        Regex::new(r"(?i)\b[a-z][a-z0-9+.-]*://[^\s:/@]+:[^\s:/@]+@")
            .expect("static URL credential regex")
    })
}

fn ssn_pattern() -> &'static Regex {
    static SSN: OnceLock<Regex> = OnceLock::new();
    SSN.get_or_init(|| Regex::new(r"\b\d{3}-\d{2}-\d{4}\b").expect("static SSN regex"))
}

/// Case-sensitive passport pattern mirroring `PASSPORT_RE` in `@cognia/redact`.
/// Hint-driven via [`passport_hint_pattern`] (48-char lookback) so release tags
/// (`V20260418`), ticket/PR IDs (`T12345678`, `PR2026041`), build numbers, and
/// short hex hashes (`e12345678`) are not flagged as passports.
fn passport_pattern() -> &'static Regex {
    static PASSPORT: OnceLock<Regex> = OnceLock::new();
    PASSPORT.get_or_init(|| {
        Regex::new(r"\b(?:[A-Z]{1,2}\d{7,8}|[Ee]\d{8}|[Gg]\d{8}|[Ee][Hh]\d{7}|[Ee][Jj]\d{7})\b")
            .expect("static passport regex")
    })
}

fn passport_hint_pattern() -> &'static Regex {
    static HINT: OnceLock<Regex> = OnceLock::new();
    HINT.get_or_init(|| {
        Regex::new(r"(?i)(?:(?:^|[^a-z])passports?(?:$|[^a-z]|number|no|id)|\bpp[\s#:]|\btravel[\s_-]?doc(?:ument)?s?\b|护照|旅行证)")
            .expect("static passport hint regex")
    })
}

fn ipv4_pattern() -> &'static Regex {
    static IPV4: OnceLock<Regex> = OnceLock::new();
    IPV4.get_or_init(|| {
        Regex::new(r"\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b")
            .expect("static IPv4 regex")
    })
}

fn bank_card_pattern() -> &'static Regex {
    static BANK_CARD: OnceLock<Regex> = OnceLock::new();
    BANK_CARD
        .get_or_init(|| Regex::new(r"\b\d(?:[ -]?\d){12,18}\b").expect("static bank-card regex"))
}

fn phone_pattern() -> &'static Regex {
    static PHONE: OnceLock<Regex> = OnceLock::new();
    PHONE.get_or_init(|| {
        Regex::new(r"\b(?:\+\d{1,3}[ -]?)?(?:1\d{10}|\d{3}[ -]?\d{3,4}[ -]?\d{4}|\d{10,11})\b")
            .expect("static phone regex")
    })
}

fn driver_license_pattern() -> &'static Regex {
    static DRIVER_LICENSE: OnceLock<Regex> = OnceLock::new();
    DRIVER_LICENSE.get_or_init(|| {
        Regex::new(r"(?i)(?:driver[_\s-]?license|driver[_\s-]?lic|dl[\s#]?|driving[_\s-]?license|驾驶证|驾照)[^\d]{0,20}\d{12}")
            .expect("static driver-license regex")
    })
}

/// Case-sensitive secret prefixes. Kept apart from [`sensitive_pattern`]
/// (which is `(?i)`) because their false-positive guards depend on case:
/// AWS `ASIA…` temporary keys (vs. "ASIAN markets"), Meta `EAA…` tokens and
/// Telegram bot tokens `<bot id>:<35-char secret>` (the fixed secret length
/// keeps `12:34` times and `ts:<sha1>` pairs out).
fn case_sensitive_secret_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(
            r"\b(?:ASIA[A-Z0-9]{16}|EAA[A-Za-z0-9]{20,}|\d{6,10}:(?:AA[A-Za-z0-9_-]{30,}|[A-Za-z0-9_-]{34,35}))\b",
        )
        .expect("static case-sensitive secret regex")
    })
}

/// Google OAuth refresh tokens `1//…`. The TS pattern is
/// `\b(?<![.:/])1\/\/…`; the `regex` crate has no lookbehind, so the
/// preceding char is matched explicitly: start of text, or a char that is
/// neither an (ASCII) word char — the `\b` — nor `.` `:` `/`. That keeps
/// `http://10.0.0.1//long_path_segment` from reading as a token.
fn google_oauth_refresh_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(r"(?:^|[^A-Za-z0-9_.:/])1//[0-9A-Za-z_-]{20,}\b")
            .expect("static Google OAuth refresh regex")
    })
}

/// `Bearer <token>` (whitespace form). Group 1 is the token, which must also
/// pass [`is_token_like`]. The `bearer: …` / `bearer=…` form stays with the
/// hinted-secret alternative in [`sensitive_pattern`].
/// Hinted secret assignments (`api_key: …`, `token=…`, `password=…`, …).
/// Split out of [`sensitive_pattern`] so captured values that are canonical
/// placeholders (e.g. 20-char `<DRIVER_LICENSE_001>`, 21-char
/// `<CREDENTIAL_PATH_001>`) or variable references (`$VAR`, `process.env.X`)
/// are not false-flagged after redaction.
fn api_key_hint_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(?:aws[_-]?secret[_-]?access[_-]?key|aws[_-]?secret|secret[_-]?access[_-]?key|api[_-]?key|apikey|secret|token|bearer|password)\b\s*[:=]\s*["']?([^\s"']{20,})"#,
        )
        .expect("static api-key hint regex")
    })
}

fn bearer_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(r"(?i)\bbearer\s+([A-Za-z0-9._~+/=-]{16,})").expect("static bearer regex")
    })
}

/// Env-style secret assignments. Group 2 is the value, which must pass
/// [`is_redactable_env_value`]. Case-sensitive on purpose: the upper-case
/// env convention separates `OPENAI_API_KEY=…` from `cache_key = …` code.
fn env_secret_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(concat!(
            r"\b((?:ANTHROPIC_API_KEY|OPENAI_API_KEY|OPENROUTER_API_KEY|VOYAGE_API_KEY|MISTRAL_API_KEY|GROQ_API_KEY|DEEPSEEK_API_KEY|HF_TOKEN|HUGGINGFACE_TOKEN|AWS_(?:SECRET_)?ACCESS_KEY[A-Z_]*|AWS_SESSION_TOKEN|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|GOOGLE_API_KEY|GEMINI_API_KEY|OLLAMA_API_KEY)",
            r"|[A-Z][A-Z0-9_]*_(?:PRIVATE_KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS|CREDENTIAL))",
            r#""?\s*[=:]\s*["']?([^\s"']+)"#,
        ))
        .expect("static env-secret regex")
    })
}

/// Values that point at a secret instead of containing one (`$VAR`,
/// `${{ secrets.X }}`, `process.env.X`, …).
fn env_reference_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(concat!(
            r"^(?:",
            r"\$[A-Z_][A-Z0-9_]*",
            r"|\$\{[A-Z_][A-Z0-9_.-]*\}",
            r"|\$\{\{\s*(?:secrets|env|vars)\.[A-Za-z_][A-Za-z0-9_.-]*\s*\}\}",
            r"|\{\{\s*(?:secrets|env|vars)\.[A-Za-z_][A-Za-z0-9_.-]*\s*\}\}",
            r"|%[A-Z_][A-Z0-9_]*%",
            r"|(?:process\.env|import\.meta\.env|os\.environ)(?:\.[A-Za-z_][A-Za-z0-9_]*|\[[^\]]+\])",
            r"|(?:os\.getenv|getenv|env)\([^)]*\)",
            r")[.,;:)]*$",
        ))
        .expect("static env-reference regex")
    })
}

/// Whole-value placeholder match mirroring `ENV_PLACEHOLDER_RE` in `@cognia/redact`.
/// Anchored so a placeholder embedded in a larger value (`<EMAIL_001>_real_secret`)
/// can never conceal a credential suffix, and aligned with all canonical `PII_KINDS`
/// (`CN_ID`, `SSN`, `IP_ADDR`) plus legacy aliases (`ID_CARD`, `IP`).
fn placeholder_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(concat!(
            r"(?i)^(?:<(?:EMAIL|PHONE|CN_ID|SSN|ID_CARD|BANK_CARD|NAME|IP_ADDR|IP|API_KEY|JWT|PEM_KEY|PASSPORT|DRIVER_LICENSE|CREDENTIAL_PATH)_\d{3,}>",
            r"|<(?:token|api[_-]?key|secret|password|credential)>)[.,;:!?)]*$",
        ))
        .expect("static placeholder regex")
    })
}

/// Terminal escape sequences (CSI, OSC, two-char forms), removed whole.
fn escape_sequence_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")
            .expect("static escape-sequence regex")
    })
}

/// C0/C1 controls except tab / LF / CR, DEL, and bidi embedding / override /
/// isolate chars (U+202A–202E, U+2066–2069).
fn stripped_control_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(r"[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x{9F}\x{202A}-\x{202E}\x{2066}-\x{2069}]")
            .expect("static control-char regex")
    })
}

/// Mirror of `normalizeForRedaction` in `@cognia/redact`: drop terminal escape
/// sequences, C0/C1 controls (keeping `\t` `\n` `\r`) and bidi overrides.
pub fn normalize_for_redaction(text: &str) -> String {
    let without_escapes = escape_sequence_pattern().replace_all(text, "");
    stripped_control_pattern()
        .replace_all(&without_escapes, "")
        .into_owned()
}

/// A `Bearer` operand looks like a credential (a digit, or an upper-case
/// letter past the first char) rather than an English word.
fn is_token_like(token: &str) -> bool {
    token.bytes().any(|b| b.is_ascii_digit())
        || token.bytes().skip(1).any(|b| b.is_ascii_uppercase())
}

fn strong_env_secret_name_pattern() -> &'static Regex {
    static STRONG: OnceLock<Regex> = OnceLock::new();
    STRONG.get_or_init(|| {
        Regex::new(concat!(
            r"^(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|OPENROUTER_API_KEY|VOYAGE_API_KEY|MISTRAL_API_KEY|GROQ_API_KEY|DEEPSEEK_API_KEY|HF_TOKEN|HUGGINGFACE_TOKEN|AWS_(?:SECRET_)?ACCESS_KEY[A-Z_]*|AWS_SESSION_TOKEN|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|GOOGLE_API_KEY|GEMINI_API_KEY|OLLAMA_API_KEY)$",
            r"|_(?:API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|AUTH_KEY|MASTER_KEY|CLIENT_KEY|SESSION_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS|CREDENTIAL)$",
        ))
        .expect("static strong env secret name regex")
    })
}

fn plain_snake_or_kebab_pattern() -> &'static Regex {
    static IDENT: OnceLock<Regex> = OnceLock::new();
    IDENT.get_or_init(|| {
        Regex::new(r"^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+$").expect("static identifier regex")
    })
}

fn plain_camel_or_pascal_pattern() -> &'static Regex {
    static IDENT: OnceLock<Regex> = OnceLock::new();
    IDENT.get_or_init(|| {
        Regex::new(r"^(?:[A-Z][a-z]{1,15}|[a-z]{2,15})(?:[A-Z][a-z]{1,15})+(?:V\d{1,3})?$")
            .expect("static camel/pascal regex")
    })
}

fn is_plain_code_identifier(value: &str, min_segments: usize) -> bool {
    if !plain_snake_or_kebab_pattern().is_match(value) {
        return false;
    }
    let segments: Vec<&str> = value.split(['_', '-']).collect();
    if segments.len() < min_segments {
        return false;
    }
    segments
        .iter()
        .all(|seg| seg.len() < 16 && !(seg.len() >= 8 && seg.bytes().all(|b| b.is_ascii_digit())))
}

fn is_redactable_env_value(value: &str) -> bool {
    value.chars().count() >= 8
        && !placeholder_pattern().is_match(value)
        && !env_reference_pattern().is_match(value)
}

fn is_redactable_env_assignment(name: &str, value: &str) -> bool {
    if !is_redactable_env_value(value) {
        return false;
    }
    if strong_env_secret_name_pattern().is_match(name) {
        return true;
    }
    if is_plain_code_identifier(value, 2)
        || plain_camel_or_pascal_pattern().is_match(value)
        || (value.len() < 24 && value.bytes().all(|b| b.is_ascii_lowercase()))
    {
        return false;
    }
    // Anything else with a digit is key material (`0123456789abcdef0123`, a
    // numeric licence key), as are mixed-case, base64-punctuated or long values.
    value.bytes().any(|b| b.is_ascii_digit())
        || (value.bytes().any(|b| b.is_ascii_uppercase())
            && value.bytes().any(|b| b.is_ascii_lowercase()))
        || value.bytes().any(|b| matches!(b, b'+' | b'/' | b'='))
        || value.len() >= 24
}

fn is_redactable_hinted_secret(value: &str) -> bool {
    // Only underscore-joined identifiers are exempt: a hyphen-joined word list
    // (`blue-river-mountain-seven`) is the default shape of a generated passphrase.
    value.chars().count() >= 20
        && !placeholder_pattern().is_match(value)
        && !env_reference_pattern().is_match(value)
        && (value.contains('-') || !is_plain_code_identifier(value, 3))
}

fn is_plausible_cn_id(candidate: &str) -> bool {
    if candidate.len() != 18 {
        return false;
    }
    let Ok(province) = candidate[0..2].parse::<u8>() else {
        return false;
    };
    const VALID_PROVINCES: &[u8] = &[
        11, 12, 13, 14, 15, 21, 22, 23, 31, 32, 33, 34, 35, 36, 37, 41, 42, 43, 44, 45, 46, 50,
        51, 52, 53, 54, 61, 62, 63, 64, 65, 71, 81, 82, 83,
    ];
    if !VALID_PROVINCES.contains(&province) {
        return false;
    }
    let (Ok(year), Ok(month), Ok(day)) = (
        candidate[6..10].parse::<u16>(),
        candidate[10..12].parse::<u8>(),
        candidate[12..14].parse::<u8>(),
    ) else {
        return false;
    };
    if !(1900..=2099).contains(&year) || !(1..=12).contains(&month) {
        return false;
    }
    let max_day = match month {
        2 => {
            if (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400) {
                29
            } else {
                28
            }
        }
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    day >= 1 && day <= max_day
}

fn slice_lookback_chars(text: &str, byte_end: usize, max_chars: usize) -> &str {
    let prefix = &text[..byte_end];
    let start = prefix
        .char_indices()
        .rev()
        .nth(max_chars.saturating_sub(1))
        .map_or(0, |(idx, _)| idx);
    &prefix[start..]
}

fn slice_lookahead_chars(text: &str, byte_start: usize, max_chars: usize) -> &str {
    let suffix = &text[byte_start..];
    let end = suffix
        .char_indices()
        .nth(max_chars)
        .map_or(suffix.len(), |(idx, _)| idx);
    &suffix[..end]
}

fn has_hinted_passport(text: &str) -> bool {
    passport_pattern().find_iter(text).any(|m| {
        let lookback = slice_lookback_chars(text, m.start(), 48);
        // A label after the number (`E12345678 (passport)`, `G12345678 is my
        // passport`), within the same line or sentence.
        let lookahead = slice_lookahead_chars(text, m.end(), 24)
            .split(['\n', '.', '!', '?', '。', '！', '？'])
            .next()
            .unwrap_or("");
        passport_hint_pattern().is_match(lookback) || passport_hint_pattern().is_match(lookahead)
    })
}

fn has_leaking_email(text: &str) -> bool {
    email_pattern().find_iter(text).any(|m| {
        let raw = m.as_str();
        if raw.len() >= 4 && raw[..4].eq_ignore_ascii_case("git@") {
            let tail = &text[m.end()..];
            if let Some(rest) = tail.strip_prefix(':') {
                if rest
                    .chars()
                    .next()
                    .is_some_and(|c| !c.is_whitespace() && !matches!(c, '"' | '\'' | '>' | ')'))
                {
                    return false;
                }
            }
            if text[..m.start()].ends_with("://") {
                return false;
            }
        }
        !anonymized_noreply_email_pattern().is_match(raw)
    })
}

/// Every host counts, loopback included: an SSH tunnel or port-forward reaches
/// a production database as `localhost`, so the host says nothing about the password.
fn has_remote_url_cred(text: &str) -> bool {
    url_cred_pattern().is_match(text)
}

/// `Chrome/` / `Edg/` right before an address: a word that starts the text or
/// follows a space or delimiter (not `/`, `:` or `.`, so URL authorities and
/// path segments do not qualify). Mirrors `PRODUCT_TOKEN_SLASH_RE` in `@cognia/redact`.
fn product_token_slash_pattern() -> &'static Regex {
    static PRODUCT: OnceLock<Regex> = OnceLock::new();
    PRODUCT.get_or_init(|| {
        Regex::new(r#"(?:^|[\s(;,"'=])[A-Za-z][A-Za-z0-9_-]{0,39}/$"#)
            .expect("static product token regex")
    })
}

fn version_context_pattern() -> &'static Regex {
    static VER: OnceLock<Regex> = OnceLock::new();
    VER.get_or_init(|| {
        Regex::new(r"(?i)\b(?:versions?|ver|semver|dependenc(?:y|ies)|packages?)\b")
            .expect("static version context regex")
    })
}

fn network_context_pattern() -> &'static Regex {
    static NET: OnceLock<Regex> = OnceLock::new();
    NET.get_or_init(|| {
        Regex::new(r"(?i)\b(?:ip|ipv4|hosts?|servers?|addr(?:ess)?|endpoints?|nameserver|dns|peer|gateway|proxy)\b")
            .expect("static network context regex")
    })
}

fn is_likely_public_ipv4(value: &str) -> bool {
    let parts = value
        .split('.')
        .map(str::parse::<u8>)
        .collect::<Result<Vec<_>, _>>();
    let Ok(parts) = parts else { return false };
    let [a, b, _, _] = parts.as_slice() else {
        return false;
    };
    !(*a == 0
        || *a == 10
        || *a == 127
        || *a >= 224
        || (*a == 169 && *b == 254)
        || (*a == 172 && (16..=31).contains(b))
        || (*a == 192 && *b == 168)
        || (*a == 100 && (64..=127).contains(b))
        || (*a == 198 && (*b == 18 || *b == 19)))
}

fn is_likely_public_ipv4_in_context(text: &str, start: usize, value: &str) -> bool {
    if !is_likely_public_ipv4(value) {
        return false;
    }
    // `v1.2.3.4`, `Chrome/130.0.0.0`. A `/` counts only after a standalone
    // product token: `https://52.14.22.1` and `/hosts/52.14.22.1` are addresses.
    match text[..start].chars().next_back() {
        Some('v' | 'V') => return false,
        Some('/')
            if product_token_slash_pattern().is_match(slice_lookback_chars(text, start, 42)) =>
        {
            return false;
        }
        _ => {}
    }
    let after = &text[start + value.len()..];
    if after
        .strip_prefix('-')
        .and_then(|rest| rest.chars().next())
        .is_some_and(|c| c.is_ascii_alphabetic())
    {
        return false;
    }
    let lookback = slice_lookback_chars(text, start, 40);
    if let Some(ver_end) = version_context_pattern()
        .find_iter(lookback)
        .last()
        .map(|m| m.end())
    {
        let net_end = network_context_pattern()
            .find_iter(lookback)
            .last()
            .map_or(0, |m| m.end());
        if ver_end > net_end {
            return false;
        }
    }
    true
}

fn passes_luhn(value: &str) -> bool {
    let mut sum = 0_u32;
    let mut alternate = false;
    for byte in value.bytes().rev().filter(u8::is_ascii_digit) {
        let mut digit = u32::from(byte - b'0');
        if alternate {
            digit *= 2;
            if digit > 9 {
                digit -= 9;
            }
        }
        sum += digit;
        alternate = !alternate;
    }
    sum.is_multiple_of(10)
}

/// Mirror of `isLikelyBankCard` in `@cognia/redact`: ISO/IEC 7812 payment cards
/// only begin with MII 1–6 (excluding 0/7/8/9 Snowflake/Feishu IDs), and MII 1
/// is restricted to 15-digit UATP cards so Unix timestamps are never flagged.
fn is_likely_bank_card(candidate: &str) -> bool {
    let digits: String = candidate.chars().filter(char::is_ascii_digit).collect();
    let Some(first) = digits.bytes().next() else {
        return false;
    };
    if !(b'1'..=b'6').contains(&first) {
        return false;
    }
    if first == b'1' && digits.len() != 15 {
        return false;
    }
    passes_luhn(&digits)
}

/// Mirror of `isValidUsSsn` in `@cognia/redact`: exclude unassigned area,
/// group, and serial ranges (`000`, `666`, `900-999`, `00`, `0000`).
fn is_valid_us_ssn(value: &str) -> bool {
    let mut parts = value.split('-').filter_map(|part| part.parse::<u16>().ok());
    let (Some(area), Some(group), Some(serial), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    area > 0 && area != 666 && area < 900 && group > 0 && serial > 0
}

fn embedded_secret_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(concat!(
            r"(?i)(?:",
            r"sk-(?:ant-|proj-)?[a-z0-9_-]{16,}",
            r"|[sr]k_(?:live|test)_[a-z0-9]{16,}",
            r"|gh[pousr]_[a-z0-9]{20,}",
            r"|github_pat_[a-z0-9_]{20,}",
            r"|xox[abprs]-[a-z0-9-]{10,}",
            r"|xapp-[a-z0-9-]{10,}",
            r"|aiza[a-z0-9_-]{20,}",
            r"|(?:akia|asia)[a-z0-9]{16}",
            r"|(?:^|[^a-z0-9_.:/])1//[0-9a-z_-]{20,}",
            r"|\beyj[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b",
            r")"
        ))
        .expect("static embedded secret regex")
    })
}

fn canonical_placeholder_token_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(r"<(?:EMAIL|PHONE|CN_ID|SSN|BANK_CARD|NAME|IP_ADDR|API_KEY|JWT|PEM_KEY|PASSPORT|DRIVER_LICENSE|CREDENTIAL_PATH)_\d{3,}>")
            .expect("static canonical placeholder token regex")
    })
}

/// Whether `text` embeds an unambiguous API key, OAuth refresh token, or JWT.
/// Used for opaque vendor signature / base64 validation without tripping on
/// random base64 protobuf prefixes like `EAA`.
pub fn contains_embedded_secret(text: &str) -> bool {
    embedded_secret_pattern().is_match(text)
}

/// Whether a single-token protocol identifier contains unambiguous PII or
/// credentials (embedded API key, Telegram token, valid US SSN, 18-digit CN ID,
/// public IPv4, or IPv6) while allowing vendor IDs that merely resemble a
/// phone number or passport code (e.g., `call_12345678901`, `AB1234567`).
pub fn contains_non_id_pii_or_secret(text: &str) -> bool {
    if embedded_secret_pattern().is_match(text)
        || case_sensitive_secret_pattern().is_match(text)
        || google_oauth_refresh_pattern().is_match(text)
    {
        return true;
    }
    if ssn_pattern()
        .find_iter(text)
        .any(|value| is_valid_us_ssn(value.as_str()))
    {
        return true;
    }
    if ipv4_pattern()
        .find_iter(text)
        .any(|m| is_likely_public_ipv4_in_context(text, m.start(), m.as_str()))
    {
        return true;
    }
    if bank_card_pattern()
        .find_iter(text)
        .any(|value| is_likely_bank_card(value.as_str()))
    {
        return true;
    }
    if cn_id_pattern()
        .find_iter(text)
        .any(|value| is_plausible_cn_id(value.as_str()))
    {
        return true;
    }
    static IPV6_ONLY: OnceLock<Regex> = OnceLock::new();
    let ipv6 = IPV6_ONLY.get_or_init(|| {
        Regex::new(
            r"(?i)\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b|\b(?:[0-9a-f]{1,4}:){2,}:(?:[0-9a-f]{1,4}:?)*[0-9a-f]{1,4}\b",
        )
        .expect("static ipv6 regex")
    });
    ipv6.is_match(text)
}

/// Collect all canonical `<KIND_NNN>` placeholder tokens present in `text`
/// (scanning both raw and [`normalize_for_redaction`] views).
pub fn collect_placeholder_tokens(text: &str, out: &mut std::collections::BTreeSet<String>) {
    for m in canonical_placeholder_token_pattern().find_iter(text) {
        out.insert(m.as_str().to_string());
    }
    let normalized = normalize_for_redaction(text);
    if normalized != text {
        for m in canonical_placeholder_token_pattern().find_iter(&normalized) {
            out.insert(m.as_str().to_string());
        }
    }
}

/// Return `true` only when no recognized PII shape remains in `text`, in
/// either the raw text or its [`normalize_for_redaction`] view.
pub fn has_no_leaking_pii(text: &str) -> bool {
    if !scan_is_clean(text) {
        return false;
    }
    let normalized = normalize_for_redaction(text);
    normalized == text || scan_is_clean(&normalized)
}

fn scan_is_clean(text: &str) -> bool {
    if sensitive_pattern().is_match(text)
        || case_sensitive_secret_pattern().is_match(text)
        || has_leaking_email(text)
        || has_remote_url_cred(text)
        || has_hinted_passport(text)
        || google_oauth_refresh_pattern().is_match(text)
        || phone_pattern().is_match(text)
        || driver_license_pattern().is_match(text)
    {
        return false;
    }
    if cn_id_pattern()
        .find_iter(text)
        .any(|value| is_plausible_cn_id(value.as_str()))
    {
        return false;
    }
    if ssn_pattern()
        .find_iter(text)
        .any(|value| is_valid_us_ssn(value.as_str()))
    {
        return false;
    }
    if api_key_hint_pattern().captures_iter(text).any(|caps| {
        caps.get(1)
            .is_some_and(|m| is_redactable_hinted_secret(m.as_str()))
    }) {
        return false;
    }
    if bearer_pattern()
        .captures_iter(text)
        .any(|caps| caps.get(1).is_some_and(|m| is_token_like(m.as_str())))
    {
        return false;
    }
    if env_secret_pattern().captures_iter(text).any(|caps| {
        let Some(name) = caps.get(1) else {
            return false;
        };
        caps.get(2)
            .is_some_and(|value| is_redactable_env_assignment(name.as_str(), value.as_str()))
    }) {
        return false;
    }
    if ipv4_pattern()
        .find_iter(text)
        .any(|m| is_likely_public_ipv4_in_context(text, m.start(), m.as_str()))
    {
        return false;
    }
    !bank_card_pattern()
        .find_iter(text)
        .any(|value| is_likely_bank_card(value.as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_recognized_pii_shapes() {
        for value in [
            "Speak to user@example.com",
            "SSN 123-45-6789",
            "card 4111 1111 1111 1111",
            "connect to 8.8.8.8",
            "token: abcdefghijklmnopqrstuvwxyz1234",
            "call 13812345678 now",
            "driver license: 123456789012",
        ] {
            assert!(!has_no_leaking_pii(value), "allowed {value}");
        }
    }

    #[test]
    fn allows_benign_text_and_private_addresses() {
        assert!(has_no_leaking_pii("Read the release notes aloud"));
        assert!(has_no_leaking_pii(
            "Local endpoint 127.0.0.1 or 192.168.1.2"
        ));
        assert!(has_no_leaking_pii("order 1234 5678 9012 3456"));
    }

    fn alnum(n: usize) -> String {
        "aB3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zC".repeat(4)[..n].to_string()
    }

    #[test]
    fn blocks_stripe_live_and_test_keys_but_not_sk_identifiers() {
        for prefix in ["sk_live_", "rk_live_", "sk_test_", "rk_test_"] {
            let text = format!("stripe {prefix}{}", alnum(24));
            assert!(!has_no_leaking_pii(&text), "allowed {text}");
        }
        assert!(has_no_leaking_pii(
            "const sk_live_connection_pool_size = sk_user_id + sk_live_mode"
        ));
    }

    #[test]
    fn blocks_github_token_family() {
        for prefix in ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"] {
            let text = format!("token {prefix}{}", alnum(36));
            assert!(!has_no_leaking_pii(&text), "allowed {text}");
        }
        assert!(has_no_leaking_pii("helper ghu_short and ghr_tmp"));
    }

    #[test]
    fn blocks_aws_asia_but_not_asia_prose() {
        assert!(!has_no_leaking_pii("id ASIAQ7RT2WXYZ3ABCDEF"));
        assert!(!has_no_leaking_pii("id AKIAIOSFODNN7EXAMPLE"));
        assert!(has_no_leaking_pii("ASIA PACIFIC region and ASIAN markets"));
    }

    #[test]
    fn blocks_google_oauth_refresh_but_not_comments_or_urls() {
        let token = format!("1//0g{}", alnum(40));
        assert!(!has_no_leaking_pii(&format!("refresh {token}")));
        assert!(!has_no_leaking_pii(&token));
        assert!(has_no_leaking_pii("x = 1//comment"));
        assert!(has_no_leaking_pii(
            "x = 1// a long trailing comment with spaces in it"
        ));
        assert!(has_no_leaking_pii(
            "see http://10.0.0.1//long_path_segment_value_here"
        ));
        assert!(has_no_leaking_pii(
            "see host:1//long_path_segment_value_here"
        ));
        assert!(has_no_leaking_pii("see a/1//long_path_segment_value_here"));
    }

    #[test]
    fn blocks_meta_eaa_but_not_short_eaa_prose() {
        assert!(!has_no_leaking_pii(&format!("fb EAAB{}", alnum(40))));
        assert!(has_no_leaking_pii("The EAAB meeting and EAACCESS notes"));
    }

    #[test]
    fn blocks_telegram_bot_tokens_but_not_times_or_ts_hash() {
        assert!(!has_no_leaking_pii(&format!(
            "bot 123456789:AA{}",
            alnum(33)
        )));
        assert!(has_no_leaking_pii("meet at 12:34 or 09:15:00"));
        // A 40-char sha1 after a unix timestamp is not the fixed 34/35-char
        // secret. (The bare 10-digit timestamp still trips the phone
        // detector, which — unlike the TS gate — this gate blocks on.)
        let ts_hash = "1700000000:da39a3ee5e6b4b0d3255bfef95601890afd80709";
        assert!(!case_sensitive_secret_pattern().is_match(ts_hash));
        assert!(phone_pattern().is_match(ts_hash));
    }

    #[test]
    fn blocks_slack_app_tokens_but_not_xapp_words() {
        assert!(!has_no_leaking_pii(&format!(
            "slack xapp-1-A0123456789-{}",
            alnum(20)
        )));
        assert!(has_no_leaking_pii("the xapp-config file"));
    }

    #[test]
    fn blocks_bearer_tokens_but_not_prose_or_short_operands() {
        let token = format!("{}.{}", alnum(20), alnum(12));
        assert!(!has_no_leaking_pii(&format!(
            "Authorization: Bearer {token}"
        )));
        assert!(!has_no_leaking_pii(&format!(
            "authorization: bearer\t{}",
            alnum(24)
        )));
        assert!(has_no_leaking_pii(
            "Use bearer authentication for the Bearer authorization scheme"
        ));
        assert!(has_no_leaking_pii("Bearer abc123"));
        assert!(has_no_leaking_pii("Bearer <API_KEY_001>"));
    }

    #[test]
    fn blocks_env_secret_assignments() {
        for text in [
            "DB_PASSWORD=hunter22hunter",
            r#"export STRIPE_WEBHOOK_SECRET="whsec_abcdef12""#,
            "HF_TOKEN: hf_abcdefgh",
            "AWS_SECRET_ACCESS_KEY = wJalrXUtnFEMI/K7MDENG",
            "SERVICE_CREDENTIALS='c0rrect-horse'",
            r#"{"MY_APP_PRIVATE_KEY": "shortkey1"}"#,
            "AWS_ACCESS_KEY_ID=notAkiaShaped1",
        ] {
            assert!(!has_no_leaking_pii(text), "allowed {text}");
        }
    }

    #[test]
    fn allows_short_env_values_references_and_code() {
        for text in [
            "FOO_KEY=1\nMAX_TOKEN=4096\nAPP_SECRET=short",
            "OPENAI_API_KEY=$OPENAI_API_KEY_FROM_VAULT",
            "GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
            "const API_KEY = process.env.API_KEY",
            "cache_key = build_cache_key(user)",
            "OPENAI_API_KEY=<API_KEY_001>",
        ] {
            assert!(has_no_leaking_pii(text), "blocked {text}");
        }
    }

    #[test]
    fn credential_paths_are_not_blocking() {
        assert!(has_no_leaking_pii("how do I set up ~/.ssh/config?"));
        assert!(has_no_leaking_pii("cat ~/.ssh/id_ed25519"));
    }

    #[test]
    fn normalize_strips_escapes_controls_and_bidi() {
        let text = "\u{1b}[31mred\u{1b}[0m \u{1b}]0;title\u{7}ok\u{1b}]8;;x\u{1b}\\ a\u{0}b\u{202E}c\u{2066}d\u{2069}";
        assert_eq!(normalize_for_redaction(text), "red ok abcd");
        let plain = "a\tb\nc\r\n张伟 — café ✓";
        assert_eq!(normalize_for_redaction(plain), plain);
    }

    #[test]
    fn gate_sees_secrets_split_by_escapes_or_controls() {
        assert!(!has_no_leaking_pii(
            "sk-proj-abcdefgh\u{1b}[0mijklmnop12345678"
        ));
        assert!(!has_no_leaking_pii("ghp_abcdefghij\u{202E}klmnopqrst1234"));
        assert!(has_no_leaking_pii("\u{1b}[32mPASS\u{1b}[0m 12 tests"));
    }

    #[test]
    fn placeholder_parity_accepts_canonical_kinds_and_blocks_embedded_suffixes() {
        for text in [
            "SERVER_KEY=<IP_ADDR_001>",
            "USER_ID_KEY=<CN_ID_001>",
            "USER_SSN_TOKEN=<SSN_001>",
            "API_KEY=<API_KEY_001>,",
            "API_KEY=<DRIVER_LICENSE_001>",
            "SECRET=<CREDENTIAL_PATH_001>",
            "token: <DRIVER_LICENSE_001>",
            "SECRET_TOKEN=<token>",
        ] {
            assert!(has_no_leaking_pii(text), "blocked canonical placeholder: {text}");
        }
        assert!(
            !has_no_leaking_pii("OPENAI_API_KEY=<EMAIL_001>_real_secret_suffix"),
            "embedded placeholder must not conceal a trailing credential"
        );
    }

    #[test]
    fn ssn_bank_card_and_passport_match_ts_false_positive_guards() {
        for benign in [
            "fake ssn 000-12-3456",
            "fake ssn 666-12-3456",
            "fake ssn 900-12-3456",
            "fake ssn 123-00-4567",
            "fake ssn 123-45-0000",
            // 13-digit ms Unix timestamp that passes Luhn (starts with 1, len != 15)
            "createdAt: 1733443200006",
            // Lowercase identifier with 7-8 digits is not an uppercase passport code
            "id12345678 and tx87654321",
        ] {
            assert!(has_no_leaking_pii(benign), "false positive on {benign}");
        }
        for sensitive in [
            "ssn 123-45-6789",
            // 15-digit UATP card starting with 1 (passes Luhn)
            "card 123456789012347",
            "passport AB1234567",
            "passport e12345678",
            "passport g12345678",
            "passport eh1234567",
            "passport ej1234567",
            // Special-prefix secrets must NOT bypass env_reference_pattern
            "password=$2b$12$abcdefghijklmnopqrstuv",
            "password=$uperSecretPassword2026!",
            "api_key=%2FrealSecretTokenValue12345",
            "secret={{real_leaked_secret_value_12345}}",
        ] {
            assert!(!has_no_leaking_pii(sensitive), "missed sensitive {sensitive}");
        }
        assert!(has_no_leaking_pii("api_key=$MY_API_KEY_REFERENCE_VALUE"));
        assert!(has_no_leaking_pii("api_key=${MY_API_KEY_REFERENCE_VALUE}"));
        assert!(has_no_leaking_pii("api_key={{ secrets.MY_API_KEY_VALUE }}"));
        assert!(contains_non_id_pii_or_secret("4111-1111-1111-1111"));
        assert!(contains_non_id_pii_or_secret("4111111111111111"));
    }

    #[test]
    fn coding_and_automation_parity_with_ts_redactor() {
        for benign in [
            "git clone git@github.com:cognia-labs/cognia-next.git",
            "ssh://git@github.com/org/repo.git",
            "git+ssh://git@github.com/org/repo.git",
            "Co-authored-by: Bot <123456+bot@users.noreply.github.com>",
            "Co-Authored-By: Claude <noreply@anthropic.com>",
            "Deploying release V20260418 to staging",
            "Fixes T12345678 and PR2026041",
            "commit e12345678 fixed the crash",
            "Build B20261220 passed CI",
            "Updated dependency from 1.2.3.4 to 20.11.0.1",
            "Upgrade to v1.2.3.4",
            r#""version": "1.2.3.4""#,
            "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
            "Internal tunnel 100.64.1.25 and benchmark 198.18.0.1",
            r#"const CACHE_KEY = "user_profile_v1""#,
            r#"const CACHE_KEY = "UserProfile""#,
            r#"export const STORAGE_KEY = "cognia-settings""#,
            r#"const STORAGE_KEY = "AppSettingsV2""#,
            "PRIMARY_KEY=session_id",
            r#"{ "token": "authorization_code_grant" }"#,
            r#"password: "must_be_at_least_12_chars""#,
            r#"secret: "my_k8s_secret_resource_name""#,
            "Processing message_id 123456789012345678 in channel",
            "msg_id=745123456789012347",
            "trace_id=987654321098765432",
            "Fixes T12345678. Passport parsing is next",
        ] {
            assert!(has_no_leaking_pii(benign), "Rust false positive on: {benign}");
        }
        assert!(!contains_non_id_pii_or_secret("123456789012345678"));
        assert!(!contains_non_id_pii_or_secret("745123456789012347"));
        assert!(contains_non_id_pii_or_secret("110105199001011234"));

        for sensitive in [
            "passport_number=E12345678",
            "passportNumber: G87654321",
            "护照 E12345678",
            "Updated server 8.8.8.8",
            "Release IP 203.0.113.42",
            "Upgrade node 8.8.8.8 now",
            "ID 110105199001011234",
            "MY_APP_KEY=xK9pQ2mR7vL4nW8z",
            "postgres://prod:S3cr3tP4ssword99@db.prod.example.com:5432/app",
        ] {
            assert!(!has_no_leaking_pii(sensitive), "Rust missed sensitive: {sensitive}");
        }
    }

    #[test]
    fn parity_with_ts_redactor_review_fixes() {
        for sensitive in [
            // Public IPv4 after a slash that is not a product token.
            "call https://52.14.22.1:8443/api",
            "GET /hosts/52.14.22.1",
            "see example.com/52.14.22.1",
            // Hyphen-joined passphrases under a password / secret hint.
            r#"password: "blue-river-mountain-seven""#,
            "secret: 'keyboard-cat-is-the-best'",
            // Generic *_KEY values with digits or long lowercase runs.
            "MAPBOX_KEY=0123456789abcdef0123",
            "LICENSE_KEY=12345678",
            "MAPBOX_KEY=qwhdkslapzmxncbvqwhdksla",
            // URL passwords on loopback / .local hosts (tunnels, port-forwards).
            "DATABASE_URL=postgres://admin:Pr0dS3cret@localhost:5432/app",
            "REDIS_URL=redis://default:devpass123@127.0.0.1:6379/0",
            "postgres://postgres:postgres@db.local:5432/app",
            // Passport hint after the number.
            "E12345678 (passport)",
            "G12345678 is my passport",
            "E12345678（护照）",
        ] {
            assert!(
                !has_no_leaking_pii(sensitive),
                "Rust missed sensitive: {sensitive}"
            );
        }
    }
}
