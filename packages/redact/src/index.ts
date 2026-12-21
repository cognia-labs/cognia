/**
 * PII redaction for the twin ingest pipeline.
 *
 * Per the plan's privacy decision (5b), every chunk that goes to the cloud
 * (embedding API, distill LLM) must be scrubbed of personally-identifying
 * information first. This module scans for the common PII shapes and
 * substitutes opaque placeholders, returning both the scrubbed text and
 * the mapping table so the workbench UI can show originals while the
 * cloud only ever sees placeholders.
 *
 * Coverage:
 *   • Emails        — RFC-5322 simplified
 *   • Phone numbers — Mainland China mobile (11 digits) + intl E.164 + US
 *   • CN national ID (18 digits, optional X check char)
 *   • US SSN       — dashed 9-digit form, excluding unassigned area/group/serial ranges
 *   • Bank cards    — 13–19 digits, contiguous OR single space/dash separated
 *                     (the human-written `4111 1111 1111 1111` form), Luhn-checked;
 *                     a run starting with 1 counts only at UATP's 15 digits, so
 *                     ms/µs/ns Unix timestamps are not read as cards
 *   • Names         — only the names passed in `nameHints` (chat speakers, email
 *                     "From" headers). There is NO free-text name heuristic — a
 *                     name that isn't seeded as a hint is NOT redacted. PII
 *                     coverage is best-effort, not a proof-of-correctness.
 *   • IP addresses  — IPv4 (with private-range exclusions) + IPv6 (uncompressed
 *                     and `::`-compressed forms)
 *   • API keys      — `sk-…` / Stripe `sk_live_…` `rk_live_…` (+ `_test_`) /
 *                     GitHub `gh[pousr]_…` `github_pat_…` / Slack `xox[abprs]-…`
 *                     `xapp-…` / Google `AIza…` + OAuth refresh `1//…` / AWS
 *                     `AKIA…` `ASIA…` / Meta `EAA…` / Telegram bot `123456:AA…`
 *                     + a high-entropy fallback for long tokens preceded by an
 *                     obvious key hint (`api_key`, `apikey`, `secret`, `token`,
 *                     `bearer`, `password`, the AWS secret-key names, …). The
 *                     hinted value stops at whitespace/quote so dotted secrets
 *                     (JWT-after-hint) are captured whole.
 *   • Bearer tokens — `Bearer <token>` (whitespace form, case-insensitive,
 *                     ≥16 chars, token must carry a digit or inner capital so
 *                     prose like "bearer authentication" is left alone)
 *   • Env secrets   — `NAME_KEY=…` / `NAME_TOKEN=…` / `_SECRET` / `_PASSWORD` /
 *                     `_CREDENTIAL(S)` / `_PRIVATE_KEY` assignments and the
 *                     well-known provider names (`ANTHROPIC_API_KEY`, `HF_TOKEN`,
 *                     `AWS_ACCESS_KEY_ID`, …). Only the value (≥8 chars) is
 *                     redacted, the name stays so the text still reads;
 *                     references (`$VAR`, `process.env.X`) are left alone.
 *   • Cred. paths   — `~/.ssh/…`, `.aws`, `.kube`, `.config/gcloud`, `.gnupg`:
 *                     the path from the credential directory onward. Redacted
 *                     by `redactText` but NOT a `hasNoLeakingPii` failure (like
 *                     PHONE / NAME): naming a path leaks no secret, and failing
 *                     the gate on it would block ordinary "how do I set up
 *                     ~/.ssh/config" prompts.
 *   • JWT           — three-segment `eyJ…`.`…`.`…` JSON Web Tokens
 *   • PEM keys      — `-----BEGIN … PRIVATE KEY-----` … `-----END … PRIVATE KEY-----`
 *   • URL creds     — the password in `scheme://user:password@host`
 *   • Passport      — ICAO machine-readable + CN passport prefixes (E/G/EH/EJ)
 *   • Driver lic.   — CN driver-license card numbers (12 digits, hint-driven)
 *
 * Terminal escapes (ANSI CSI / OSC), C0/C1 controls and bidi overrides are
 * NOT stripped by `redactText`: its contract is "text unchanged except PII"
 * (`unredactText` round-trips it and `translateOffsetsThroughRedaction`
 * relies on it). They are handled by the separate, exported
 * {@link normalizeForRedaction} pre-normalization step, and `hasNoLeakingPii`
 * scans the normalized view too, so a secret split by an escape sequence or
 * visually reordered by a bidi override cannot slip past the gate.
 *
 * The emitted placeholder format is `<KIND_NNN>` (e.g. `<EMAIL_001>`,
 * `<PHONE_002>`); the mapping is keyed by placeholder so we can run
 * deterministic replays during tests.
 */

/**
 * Canonical list of every placeholder kind this module can emit. `PiiKind`
 * derives from it, so adding a kind here automatically widens the type AND
 * every pattern built from this array — downstream placeholder scanners
 * (see `PII_PLACEHOLDER_SOURCE`) must derive from this instead of
 * hand-copying the alternation, which is how `unredact-draft.ts` drifted
 * out of sync (missing JWT / PEM_KEY) in the first place.
 */
export const PII_KINDS = [
  "EMAIL",
  "PHONE",
  "CN_ID",
  "SSN",
  "BANK_CARD",
  "NAME",
  "IP_ADDR",
  "API_KEY",
  "JWT",
  "PEM_KEY",
  "PASSPORT",
  "DRIVER_LICENSE",
  "CREDENTIAL_PATH",
] as const

export type PiiKind = (typeof PII_KINDS)[number]

/**
 * Regex source matching one emitted placeholder, e.g. `<EMAIL_001>`.
 * Counters are padStart(3)-formatted but grow past three digits on
 * PII-heavy documents — hence `\d{3,}`. Consumers wrap it in
 * `new RegExp(PII_PLACEHOLDER_SOURCE, "g")` (or embed it) so every
 * scanner stays in lockstep with `PII_KINDS`.
 */
export const PII_PLACEHOLDER_SOURCE = `<(?:${PII_KINDS.join("|")})_\\d{3,}>`

export interface RedactionRecord {
  placeholder: string
  original: string
  kind: PiiKind
}

export interface RedactionResult {
  redacted: string
  /** Map keyed by placeholder so callers can hydrate originals back. */
  map: Record<string, RedactionRecord>
}

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g
// CN mobile: starts with 1, 11 digits total. Intl E.164: leading + and 8-15
// digits. Generic 10–11 digit US/CA numbers with optional separators.
// The negative lookbehind prevents matching the tail of a longer digit run (e.g.
// the last 11 digits of a 16-digit non-Luhn card that the bank-card pass
// already skipped).
const PHONE_RE =
  /(?<!\w)(?:\+\d{8,15}|(?:\+\d{1,3}[\s-]?)?(?:\d{3}[\s-]?\d{3,4}[\s-]?\d{4}|\d{10,11}))\b/g
// CN national ID: 17 digits + (digit | X | x).
const CN_ID_RE = /\b\d{17}[\dXx]\b/g
// US Social Security number in its unambiguous dashed form. Bare 9-digit
// strings are intentionally excluded to avoid treating timestamps and ids as
// SSNs. Area 000/666/900-999, group 00, and serial 0000 are unassigned.
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g
// Bank cards: 13–19 digits, contiguous OR with a single space/dash between each
// digit (the human-written `4111 1111 1111 1111` / `4111-1111-1111-1111` form).
// The `\b…\b` anchors keep it from grabbing a slice of a longer digit run. The
// match still has to clear Luhn (on the separator-stripped digits) before it's
// treated as a card, so the looser shape doesn't inflate false positives.
const BANK_CARD_CANDIDATE_RE = /\b\d(?:[ -]?\d){12,18}\b/g
// JSON Web Tokens — header always starts `eyJ` (base64 of `{"`). Three
// dot-separated base64url segments.
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g
// PEM private-key blocks (RSA/EC/OPENSSH/generic). Non-greedy body so two
// adjacent blocks don't merge into one match.
const PEM_BEGIN_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g
const PEM_END_RE = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g
// Credentials embedded in a URL: `scheme://user:password@host`. We redact the
// password (capture group 2); the scheme + user are kept so the URL still reads.
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):(?!<API_KEY_\d{3,}>@)([^\s:/@]+)@/gi
// IPv4: four 0-255 octets. We exclude the obviously non-PII ranges
// (loopback 127.0.0.0/8, link-local 169.254.0.0/16, private 10.* + 192.168.*
// + 172.16-31.*) so example/log addresses don't trigger false positives.
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/g
// Uncompressed IPv6: 8 groups of 1-4 hex digits.
const IPV6_RE = /\b(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}\b/g
// Compressed IPv6, restricted to the `≥2 leading groups :: …` form
// (e.g. `2001:db8::1`, `2001:db8::8a2e:370:7334`). Requiring two real hex
// groups before the `::` keeps this away from `namespace::member` in ingested
// code (`std::vector`, `Self::add`) — the bare `hex::hex` shape (`fe80::1`,
// `::1`) is structurally indistinguishable from such code, so we skip it; those
// forms are link-local / loopback anyway (non-PII), mirroring the private-IPv4
// exclusions above.
// The compressed form is scanned around `::` below. The previous optional
// colon / repeated hex-group regex both retried each leading group and could
// exponentially backtrack while partitioning a long trailing hex run.
// Known API key prefixes — covers OpenAI, Anthropic, Stripe, GitHub, Slack,
// Google, AWS, Meta, Telegram and a few others that ship recognisable
// prefixes. Shapes ported from ai-memory's sanitizer, tightened where the
// upstream class would eat ordinary code:
//   • Stripe `(?:sk|rk)_(?:live|test)_` takes an alphanumeric body only (real
//     keys have no `_`), so `sk_live_connection_pool` is not a key.
//   • Google OAuth refresh tokens `1//…` refuse a preceding `.` `:` `/` so a
//     URL like `http://10.0.0.1//long_path_segment` is not a token.
//   • Telegram bot tokens `<bot id>:<35-char secret>`; the fixed secret length
//     keeps `12:34` times and `ts:<sha1>` pairs out.
const API_KEY_PREFIX_RE =
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,}|GOCSPX-[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{16,}|(?<![.:/])1\/\/[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|EAA[A-Za-z0-9]{20,}|\d{6,10}:(?:AA[A-Za-z0-9_-]{30,}|[A-Za-z0-9_-]{34,35}))\b/g
// `Bearer <token>` with whitespace (the HTTP `Authorization` header form).
// `m[1]` is the token. `isTokenLike` then drops prose ("bearer
// authentication") — see there. The colon/equals form (`bearer: …`) stays with
// the hinted-secret pass below.
const BEARER_RE = /\bbearer\s+([A-Za-z0-9._~+/=-]{16,})/gi
// Env-style secret assignments: `<NAME>"?\s*[=:]\s*["']?<value>`. Group 1 is
// the variable name, kept so the text stays readable; group 2 is the value,
// the only part redacted. Case-sensitive on purpose: the upper-case env
// convention is what separates `OPENAI_API_KEY=…` from code such as
// `cache_key = build_key(…)`. The explicit provider names are listed even
// where the generic suffix rule already covers them, and they add the
// `AWS_ACCESS_KEY_ID` family, whose `_ID` suffix the generic rule misses.
// `isRedactableEnvValue` applies the ≥8-char floor (so `FOO_KEY=1` config is
// left alone), skips placeholders and variable references.
const ENV_SECRET_RE =
  /\b((?:ANTHROPIC_API_KEY|OPENAI_API_KEY|OPENROUTER_API_KEY|VOYAGE_API_KEY|MISTRAL_API_KEY|GROQ_API_KEY|DEEPSEEK_API_KEY|HF_TOKEN|HUGGINGFACE_TOKEN|AWS_(?:SECRET_)?ACCESS_KEY[A-Z_]*|AWS_SESSION_TOKEN|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|GOOGLE_API_KEY|GEMINI_API_KEY|OLLAMA_API_KEY)|[A-Z][A-Z0-9_]*_(?:PRIVATE_KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS|CREDENTIAL))(?:\\*["'])?\s*[=:]\s*(?:\\*["'])?((?:[^\s"'\\]|\\(?!["']))+)/g
// Credential directories. Matches from the directory onward (the part before
// it — `~/`, `/home/alice/`, `C:\\Users\\alice\\` — is kept; identifying
// home paths are `project-path-normalize.ts`'s concern). The directory must
// follow a path separator and end at a separator or a non-name char, so prose
// (".ssh folder"), hostnames (`foo.aws.com`) and `~/.sshrc` don't match.
const CREDENTIAL_PATH_RE =
  /(?<=[\\/])\.(?:ssh|aws|kube|gnupg|config[\\/]gcloud)(?![\w.-])(?:[\\/][^\s"'`<>()[\]{},;]*)?/gi
// High-entropy fallback: matches `<hint>\s*[:=]\s*"?<value>"?` where `<value>`
// is ≥20 non-whitespace, non-quote chars. The captured group `m[1]` is the
// secret. The value class is `[^\s"']` (not a base64 whitelist) so dotted /
// punctuation-bearing secrets — JWTs, AWS secret access keys, URL-safe tokens —
// are captured whole instead of being truncated at the first symbol. The hint
// list includes the underscore-joined AWS secret-key names, which `\bsecret\b`
// alone would miss (the `_` is a word char, so there's no boundary before
// `secret` in `aws_secret_access_key`).
const API_KEY_HINT_RE =
  /\b(?:aws[_-]?secret[_-]?access[_-]?key|aws[_-]?secret|secret[_-]?access[_-]?key|client[_-]?secret|app[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|user[_-]?access[_-]?token|tenant[_-]?access[_-]?token|private[_-]?key|api[_-]?key|apikey|secret|token|bearer|password)\b(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?((?:[^\s"',;}\])\\]|\\(?!["'])){20,})/gi
// Passport: ICAO machine-readable (1 letter + 8 digits) and the CN-specific
// prefixes E/G/EH/EJ etc. Hint-driven (case-insensitive look-back within 48
// chars) so release tags (`V20260418`), ticket/PR IDs (`T12345678`,
// `PR2026041`), build numbers (`B20261220`), and short hex hashes (`e12345678`)
// are not mistaken for passports.
const PASSPORT_RE = /\b(?:[A-Z]{1,2}\d{7,8}|[Ee]\d{8}|[Gg]\d{8}|[Ee][Hh]\d{7}|[Ee][Jj]\d{7})\b/g
const PASSPORT_HINT_RE =
  /(?:(?:^|[^a-z])passports?(?:$|[^a-z]|number|no|id)|\bpp[\s#:]|\btravel[\s_-]?doc(?:ument)?s?\b|护照|旅行证)/i
const PASSPORT_HINT_LOOKBACK = 48
const PASSPORT_HINT_LOOKAHEAD = 24
const PASSPORT_HINT_STOP_RE = /[\n.!?。！？]/
// CN driver-license card numbers are 12 digits. We require a hint context
// to avoid swallowing every 12-digit string (timestamps, hashes, etc.).
// `\b` isn't useful around CJK glyphs (they're non-word chars under the
// default flavour), so we list the CJK hints without word boundaries.
const DRIVER_LICENSE_HINT_RE =
  /(?:\b(?:driver[_\s-]?license|driver[_\s-]?lic|dl[\s#]?|driving[\s_-]?license)\b|驾驶证|驾照)[^\d]{0,20}(\d{12})/gi

// Terminal escape sequences: CSI (`ESC [ … final`), OSC (`ESC ] … BEL` or
// `ESC \\`) and the two-character forms, removed whole so a colour code does
// not leave `[31m` behind. Then the C0/C1 controls except tab / LF / CR, DEL,
// and the bidi embedding / override / isolate chars (U+202A–202E,
// U+2066–2069) that make text render in an order other than its bytes.
const ESCAPE_SEQUENCE_RE =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g
const STRIPPED_CONTROL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200B\u200C\u200E\u200F\u2060\uFEFF\u00AD]/g
// Strip ZWJ (\u200D) unless joining Extended_Pictographic emoji sequences (e.g. 👩‍💻, 🏳️‍🌈).
const NON_EMOJI_ZWJ_RE =
  /(?<![\p{Extended_Pictographic}\uFE0F\u{1F3FB}-\u{1F3FF}])\u200D|\u200D(?![\p{Extended_Pictographic}])/gu

/**
 * Pre-normalization step for text headed to a model: drops terminal escape
 * sequences, C0/C1 control characters (keeping `\t` `\n` `\r`) and bidi
 * overrides. An escape inside a secret would otherwise split it out of reach
 * of every detector, and a bidi override lets text read differently from
 * what is sent.
 *
 * Deliberately separate from `redactText`, whose output must equal its input
 * outside the placeholders (round-trip and offset translation depend on it).
 * Call it BEFORE `redactText` when char offsets into the original are not
 * needed; `hasNoLeakingPii` applies it internally to its second scan.
 */
export function normalizeForRedaction(text: string): string {
  return text
    .replace(ESCAPE_SEQUENCE_RE, "")
    .replace(STRIPPED_CONTROL_RE, "")
    .replace(NON_EMOJI_ZWJ_RE, "")
}

// Accept only a whole known placeholder, optionally followed by prose punctuation.
// A placeholder embedded in a larger value must not conceal a credential suffix.
const ENV_PLACEHOLDER_RE = new RegExp(
  `^(?:${PII_PLACEHOLDER_SOURCE}|<(?:token|api[_-]?key|secret|password|credential)>)[.,;:!?)]*$`,
  "i"
)

/**
 * Whether a `Bearer` operand looks like a credential rather than a word.
 * Random tokens of ≥16 chars virtually always carry a digit or an upper-case
 * letter past the first char; English words ("authentication",
 * "Authentication") carry neither.
 */
function isTokenLike(token: string): boolean {
  return /\d/.test(token) || /[A-Z]/.test(token.slice(1))
}

// Values that point at a secret instead of containing one.
const ENV_REFERENCE_RE =
  /^(?:\$[A-Z_][A-Z0-9_]*$|\$\{[A-Za-z_]\w*\}$|%[A-Za-z_]\w*%$|\{\{|process\.env\b|import\.meta\.env\b|os\.environ\b|os\.getenv\b|getenv\(|env\()/

// Strong secret env names / suffixes — always redacted once the value clears
// the length / reference / placeholder checks. Bare `*_KEY` names (e.g.
// `CACHE_KEY`, `STORAGE_KEY`, `PRIMARY_KEY`) are checked separately so common
// non-secret code constants are not treated as credentials.
const STRONG_ENV_SECRET_NAME_RE =
  /^(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|OPENROUTER_API_KEY|VOYAGE_API_KEY|MISTRAL_API_KEY|GROQ_API_KEY|DEEPSEEK_API_KEY|HF_TOKEN|HUGGINGFACE_TOKEN|AWS_(?:SECRET_)?ACCESS_KEY[A-Z_]*|AWS_SESSION_TOKEN|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|GOOGLE_API_KEY|GEMINI_API_KEY|OLLAMA_API_KEY)$|_(?:API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|AUTH_KEY|MASTER_KEY|CLIENT_KEY|SESSION_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS|CREDENTIAL)$/

const PLAIN_SNAKE_OR_KEBAB_RE = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+$/
const PLAIN_CAMEL_OR_PASCAL_RE =
  /^(?:[A-Z][a-z]{1,15}|[a-z]{2,15})(?:[A-Z][a-z]{1,15})+(?:V\d{1,3})?$/

/**
 * True when `value` looks like an ordinary lowercase snake_case or kebab-case
 * code identifier or validation label (e.g. `user_profile_v1`,
 * `cognia-settings`, `authorization_code_grant`, `must_be_at_least_12_chars`),
 * rather than a random secret token.
 */
function isPlainCodeIdentifier(value: string, minSegments = 2): boolean {
  if (!PLAIN_SNAKE_OR_KEBAB_RE.test(value)) return false
  const segments = value.split(/[_-]/)
  if (segments.length < minSegments) return false
  // A long opaque segment or an 8+ digit run inside a token could still be a key.
  return segments.every((seg) => seg.length < 16 && !/^\d{8,}$/.test(seg))
}

function isRedactableEnvValue(value: string): boolean {
  if (value.length < 8) return false
  if (ENV_PLACEHOLDER_RE.test(value)) return false
  return !ENV_REFERENCE_RE.test(value)
}

function isRedactableEnvAssignment(name: string, value: string): boolean {
  if (!isRedactableEnvValue(value)) return false
  if (STRONG_ENV_SECRET_NAME_RE.test(name)) return true
  // Generic bare `*_KEY` constant (e.g. CACHE_KEY, STORAGE_KEY, PRIMARY_KEY):
  // leave plain code identifiers (snake_case, kebab-case, camelCase,
  // PascalCase like `UserProfile` / `AppSettingsV2`) and plain words alone;
  // redact only values with secret-like entropy/structure.
  if (
    isPlainCodeIdentifier(value, 2) ||
    PLAIN_CAMEL_OR_PASCAL_RE.test(value) ||
    /^[a-z]{1,23}$/.test(value)
  ) {
    return false
  }
  // Anything else with a digit is key material (`0123456789abcdef0123`,
  // a numeric licence key), as are mixed-case, base64-punctuated or long values.
  return (
    /\d/.test(value) ||
    (/[A-Z]/.test(value) && /[a-z]/.test(value)) ||
    /[+/=]/.test(value) ||
    value.length >= 24
  )
}

function isRedactableHintedSecret(value: string): boolean {
  if (value.length < 20) return false
  if (ENV_PLACEHOLDER_RE.test(value)) return false
  if (ENV_REFERENCE_RE.test(value)) return false
  // Reject plain multi-word lowercase identifiers / error-message keys such as
  // `authorization_code_grant`, `must_be_at_least_12_chars`, or
  // `my_k8s_secret_resource_name`. Underscore-joined only: a hyphen-joined
  // word list (`blue-river-mountain-seven`) is the default shape of a
  // generated passphrase, so it stays a secret.
  if (!value.includes("-") && isPlainCodeIdentifier(value, 3)) return false
  return true
}

// Non-global clones of the detectors used by the no-leak gate. Derived from
// the canonical `/g` patterns above so the two never drift, but with the `g`
// flag stripped: `.test()` on these is stateless (no shared `lastIndex`).
function stateless(re: RegExp): RegExp {
  return new RegExp(re.source, re.flags.replace("g", ""))
}
const INTL_PHONE_DETECT = /(?<!\w)\+(?:\d{8,15}|\d{1,3}[\s-]?\d{3}[\s-]?\d{3,4}[\s-]?\d{4})\b/
const API_KEY_DETECT = stateless(API_KEY_PREFIX_RE)
const IPV6_DETECT = stateless(IPV6_RE)

/** Valid two-digit GB/T 2260 province codes for 18-digit CN national IDs. */
const VALID_CN_PROVINCE_CODES = new Set([
  11, 12, 13, 14, 15, 21, 22, 23, 31, 32, 33, 34, 35, 36, 37, 41, 42, 43, 44, 45, 46, 50, 51, 52,
  53, 54, 61, 62, 63, 64, 65, 71, 81, 82, 83,
])

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    return leap ? 29 : 28
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31
}

/**
 * Structural check for 18-digit Chinese national IDs: valid GB/T 2260 province
 * prefix plus a real calendar birth date (`YYYYMMDD`, 1900–2099). Eliminates
 * false positives on 18-digit Snowflake, Discord, Feishu, and trace IDs while
 * catching real IDs (even with a mistyped check digit).
 */
export function isPlausibleCnId(candidate: string): boolean {
  if (candidate.length !== 18) return false
  const province = Number.parseInt(candidate.slice(0, 2), 10)
  if (!VALID_CN_PROVINCE_CODES.has(province)) return false
  const year = Number.parseInt(candidate.slice(6, 10), 10)
  const month = Number.parseInt(candidate.slice(10, 12), 10)
  const day = Number.parseInt(candidate.slice(12, 14), 10)
  if (year < 1900 || year > 2099 || month < 1 || month > 12) return false
  return day >= 1 && day <= daysInMonth(year, month)
}

function* passportMatches(text: string): Generator<RegExpExecArray> {
  for (const match of text.matchAll(PASSPORT_RE)) {
    const idx = match.index ?? 0
    const lookback = text.slice(Math.max(0, idx - PASSPORT_HINT_LOOKBACK), idx)
    // A label after the number (`E12345678 (passport)`, `G12345678 is my
    // passport`), within the same line or sentence.
    const end = idx + match[0].length
    const lookahead = text
      .slice(end, end + PASSPORT_HINT_LOOKAHEAD)
      .split(PASSPORT_HINT_STOP_RE, 1)[0]!
    if (PASSPORT_HINT_RE.test(lookback) || PASSPORT_HINT_RE.test(lookahead)) yield match
  }
}

/**
 * Try only the first eligible prefix in each maximal run. URL schemes and
 * JWT headers can start after `-` (a word boundary), so adding a stronger
 * lookbehind would lose existing matches. Later starts in the same run reach
 * the same delimiters with a shorter prefix and cannot rescue a failed match.
 */
function* matchesFromRuns(
  text: string,
  runs: RegExp,
  prefix: RegExp | null,
  pattern: RegExp
): Generator<RegExpExecArray> {
  const runScanner = new RegExp(runs.source, runs.flags)
  const matcher = new RegExp(pattern.source, pattern.flags.replace("g", "y"))
  let run: RegExpExecArray | null
  while ((run = runScanner.exec(text))) {
    // Include the preceding character so `\b` keeps its original meaning
    // even when a run follows an underscore or another word character.
    matcher.lastIndex = run.index
    if (prefix) {
      const contextStart = Math.max(0, run.index - 1)
      const candidate = prefix.exec(text.slice(contextStart, runScanner.lastIndex))
      if (!candidate) continue
      matcher.lastIndex = contextStart + candidate.index
    }
    const match = matcher.exec(text)
    if (!match) continue
    yield match
    runScanner.lastIndex = matcher.lastIndex
  }
}

const ANONYMIZED_NOREPLY_EMAIL_RE =
  /@(?:users\.)?noreply\.(?:github|gitlab)\.com$|^noreply@(?:anthropic|github|gitlab)\.com$/i

function* emailMatches(text: string): Generator<RegExpExecArray> {
  // Resume at a successful match's end, even inside the same local-part run:
  // `a@b.co-c@d.io` contains two adjacent matches under the original pattern.
  for (const match of matchesFromRuns(text, /[a-zA-Z0-9._%+-]+/g, null, EMAIL_RE)) {
    const raw = match[0]
    const end = match.index + raw.length
    // Exclude Git SSH remotes: SCP style (`git@github.com:org/repo.git`) and
    // URL style (`ssh://git@github.com/org/repo.git`, `git+ssh://git@...`).
    if (/^git@/i.test(raw)) {
      if (text[end] === ":" && /[^\s"'>)]/.test(text[end + 1] ?? "")) continue
      if (match.index >= 3 && text.slice(match.index - 3, match.index) === "://") continue
    }
    // Exclude public anonymized Git / service noreply addresses.
    if (ANONYMIZED_NOREPLY_EMAIL_RE.test(raw)) continue
    yield match
  }
}

// Every host counts, loopback included: an SSH tunnel or port-forward reaches a
// production database as `localhost`, so the host says nothing about the password.
function urlCredentialMatches(text: string): Generator<RegExpExecArray> {
  return matchesFromRuns(text, /[a-z0-9+.-]+/gi, /\b[a-z]/i, URL_CRED_RE)
}

function jwtMatches(text: string): Generator<RegExpExecArray> {
  return matchesFromRuns(text, /[A-Za-z0-9_-]+/g, /\beyJ(?=[A-Za-z0-9_-])/, JWT_RE)
}

function* pemMatches(text: string): Generator<RegExpExecArray> {
  const begins = new RegExp(PEM_BEGIN_RE.source, "g")
  const ends = new RegExp(PEM_END_RE.source, "g")
  let begin: RegExpExecArray | null
  while ((begin = begins.exec(text))) {
    ends.lastIndex = begins.lastIndex
    const end = ends.exec(text)
    // No later BEGIN can have an END either; don't rescan the remaining body.
    if (!end) return
    begin[0] = text.slice(begin.index, ends.lastIndex)
    yield begin
    begins.lastIndex = ends.lastIndex
  }
}

interface TextMatch {
  0: string
  index: number
}

function* compressedIpv6Matches(text: string): Generator<TextMatch> {
  const hex = /[0-9a-f]/i
  const word = /\w/
  let consumed = 0
  let separator = text.indexOf("::")
  while (separator !== -1) {
    let start = separator
    let cursor = separator
    let groups = 0
    while (cursor > consumed) {
      const end = cursor
      while (cursor > consumed && end - cursor < 5 && hex.test(text.charAt(cursor - 1))) cursor--
      if (end === cursor || end - cursor > 4 || word.test(text[cursor - 1] ?? "")) break
      start = cursor
      groups++
      if (text[cursor - 1] !== ":") break
      cursor--
    }
    if (groups >= 2) {
      cursor = separator + 2
      let end = cursor
      // The old optional-colon groups allowed arbitrarily long contiguous hex
      // segments. Preserve that language and its last word-boundary endpoint.
      while (hex.test(text[cursor] ?? "")) {
        while (hex.test(text[cursor] ?? "")) cursor++
        if (!word.test(text[cursor] ?? "")) end = cursor
        if (text[cursor] !== ":") break
        cursor++
      }
      if (end > separator + 2) {
        yield { 0: text.slice(start, end), index: start }
        consumed = end
      }
    }
    separator = text.indexOf("::", Math.max(separator + 2, consumed))
  }
}

function replaceMatches<T extends TextMatch>(
  text: string,
  matches: Iterable<T>,
  replace: (match: T) => string
): string {
  const parts: string[] = []
  let cursor = 0
  for (const match of matches) {
    parts.push(text.slice(cursor, match.index), replace(match))
    cursor = match.index + match[0].length
  }
  if (parts.length === 0) return text
  parts.push(text.slice(cursor))
  return parts.join("")
}

/**
 * Is a bank-card candidate (digits, optionally space/dash separated) a
 * plausible card number?
 *
 * Luhn alone is a one-in-ten check, so it cannot tell a card from any other
 * long number. The leading digit narrows it: major industry identifier 1 is
 * airlines, and the only card range issued under it is UATP, at 15 digits.
 * A 13-, 16- or 19-digit run starting with 1 is instead what a Unix timestamp
 * in milliseconds, microseconds or nanoseconds looks like (every value from
 * 2001-09 to 2286); app data carries those by the dozen (`createdAt`,
 * `updatedAt`), and one in ten passing Luhn by chance made a saved tool
 * result look like card data and blocked the whole conversation from being
 * sent.
 */
function isLikelyBankCard(candidate: string): boolean {
  const digits = candidate.replace(/[ -]/g, "")
  // ISO/IEC 7812 payment cards only start with MII 1–6 (0, 7, 8, 9 are never
  // bank/payment cards — ruling out 18-digit Feishu/Snowflake IDs starting
  // with 7/8/9). MII 1 is restricted to 15-digit UATP cards.
  const first = digits.charCodeAt(0)
  if (first < 49 || first > 54) return false
  if (first === 49 && digits.length !== 15) return false
  return passesLuhn(digits)
}

/** Luhn mod-10 checksum over an ASCII digit string (non-empty). */
export function passesLuhn(digits: string): boolean {
  if (digits.length === 0) return false
  let sum = 0
  let alt = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48
    if (n < 0 || n > 9) return false
    if (alt) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
    alt = !alt
  }
  return sum % 10 === 0
}

function isValidUsSsn(value: string): boolean {
  const [area, group, serial] = value.split("-").map((part) => Number.parseInt(part, 10))
  if (area === undefined || group === undefined || serial === undefined) return false
  return area > 0 && area !== 666 && area < 900 && group > 0 && serial > 0
}

function pad(n: number): string {
  return String(n).padStart(3, "0")
}

interface RedactState {
  counters: Record<PiiKind, number>
  /** original → placeholder, so the same value always maps to the same token. */
  reuse: Map<string, string>
  map: Record<string, RedactionRecord>
}

function freshState(): RedactState {
  return {
    counters: Object.fromEntries(PII_KINDS.map((kind) => [kind, 0])) as Record<PiiKind, number>,
    reuse: new Map(),
    map: {},
  }
}

const VERSION_CONTEXT_RE = /\b(?:versions?|ver|semver|dependenc(?:y|ies)|packages?)\b/gi
// `Chrome/` / `Edg/` right before an address: a word that starts the text or
// follows a space or delimiter (not `/`, `:` or `.`, so URL authorities and
// path segments do not qualify).
const PRODUCT_TOKEN_SLASH_RE = /(?:^|[\s(;,"'=])[A-Za-z][A-Za-z0-9_-]{0,39}\/$/
const NETWORK_CONTEXT_RE =
  /\b(?:ip|ipv4|hosts?|servers?|addr(?:ess)?|endpoints?|nameserver|dns|peer|gateway|proxy)\b/gi

function lastMatchEnd(re: RegExp, text: string): number {
  let end = -1
  for (const m of text.matchAll(re)) end = (m.index ?? 0) + m[0].length
  return end
}

/**
 * Decide whether an IPv4 string looks like real PII or like a private /
 * link-local / loopback / documentation / software-version string that's
 * almost certainly *not* a user. Keeps the redactor from churning on log
 * lines, example configs, and dependency versions.
 */
function isLikelyPublicIPv4(addr: string, text?: string, index?: number): boolean {
  const parts = addr.split(".").map((p) => Number.parseInt(p, 10))
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return false
  const [a, b] = parts as [number, number, number, number]
  if (a === 0 || a === 127 || a >= 224) return false // 0/8, loopback, multicast & reserved (incl. 255)
  if (a === 10) return false // private 10.0.0.0/8
  if (a === 192 && b === 168) return false // private 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return false // private 172.16.0.0/12
  if (a === 169 && b === 254) return false // link-local 169.254.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return false // RFC 6598 CGNAT 100.64.0.0/10
  if (a === 198 && (b === 18 || b === 19)) return false // RFC 2544 benchmark
  if (text !== undefined && index !== undefined) {
    const prev = index > 0 ? text[index - 1] : ""
    const next = text.slice(index + addr.length, index + addr.length + 2)
    // `v1.2.3.4`, `Chrome/130.0.0.0`, `1.2.3.4-alpha`. A `/` counts only after a
    // standalone product token: `https://52.14.22.1` and `/hosts/52.14.22.1`
    // are addresses.
    if (prev === "v" || prev === "V") return false
    if (prev === "/" && PRODUCT_TOKEN_SLASH_RE.test(text.slice(Math.max(0, index - 42), index))) {
      return false
    }
    if (/^-[A-Za-z]/.test(next)) return false
    const lookback = text.slice(Math.max(0, index - 40), index)
    const verEnd = lastMatchEnd(VERSION_CONTEXT_RE, lookback)
    if (verEnd >= 0 && verEnd > lastMatchEnd(NETWORK_CONTEXT_RE, lookback)) return false
  }
  return true
}

function tokenize(state: RedactState, kind: PiiKind, original: string): string {
  const cached = state.reuse.get(original)
  if (cached) return cached
  state.counters[kind] += 1
  const placeholder = `<${kind}_${pad(state.counters[kind])}>`
  state.reuse.set(original, placeholder)
  state.map[placeholder] = { placeholder, original, kind }
  return placeholder
}

/**
 * Redact PII in `text`. The `nameHints` set lets callers seed extra names
 * known from the source-row metadata (chat exports' speaker list, email
 * "From" headers, …) so the heuristic name pass catches them too.
 *
 * Idempotent — running on already-redacted text is a no-op as long as the
 * placeholders match `<KIND_NNN>`.
 */
export function redactText(text: string, nameHints: Iterable<string> = []): RedactionResult {
  const state = freshState()

  // PEM blocks first: the base64 body would otherwise feed the card / key
  // passes a stream of false candidates. Redact the whole block as one token.
  let out = replaceMatches(text, pemMatches(text), (m) => tokenize(state, "PEM_KEY", m[0]))
  // URL-embedded credentials before EMAIL, so the `password@host` tail can't be
  // mistaken for an email address. Only the password (group 2) is redacted.
  out = replaceMatches(out, urlCredentialMatches(out), (match) => {
    // URL_CRED_RE requires a non-empty password in capture group 2.
    const password = match[2]!
    return match[0].replace(`:${password}@`, `:${tokenize(state, "API_KEY", password)}@`)
  })
  out = replaceMatches(out, emailMatches(out), (m) => tokenize(state, "EMAIL", m[0]))
  // API keys come *before* anything else digit-heavy so a key like
  // `sk-proj-abc...123` doesn't get half-eaten by the bank-card regex.
  out = out.replace(API_KEY_PREFIX_RE, (m) => tokenize(state, "API_KEY", m))
  // JWTs before the hinted-secret pass so a `token: eyJ…` is claimed as a JWT
  // (and the short placeholder no longer trips the ≥20-char hint matcher).
  out = replaceMatches(out, jwtMatches(out), (m) => tokenize(state, "JWT", m[0]))
  // Bearer and env-style values after JWT (so `Bearer eyJ…` is a JWT) and
  // after the prefix pass (so `OPENAI_API_KEY=sk-…` is already a placeholder
  // and the env pass skips it). Only the token / value is replaced; the
  // `Bearer ` keyword and the variable name stay.
  out = out.replace(BEARER_RE, (full, token: string) =>
    isTokenLike(token) ? full.replace(token, tokenize(state, "API_KEY", token)) : full
  )
  out = out.replace(ENV_SECRET_RE, (full, name: string, value: string) =>
    isRedactableEnvAssignment(name, value)
      ? full.slice(0, full.length - value.length) +
        tokenize(state, "API_KEY", unredactText(value, state.map))
      : full
  )
  out = out.replace(API_KEY_HINT_RE, (full, secret: string) => {
    if (!isRedactableHintedSecret(secret)) return full
    const valueOffset = full.lastIndexOf(secret)
    if (valueOffset < 0) return full
    return (
      full.slice(0, valueOffset) +
      tokenize(state, "API_KEY", unredactText(secret, state.map)) +
      full.slice(valueOffset + secret.length)
    )
  })
  // Credential paths before the digit passes so `id_rsa_2024…` segments are
  // claimed whole instead of being probed as phones / cards.
  out = out.replace(CREDENTIAL_PATH_RE, (m) => tokenize(state, "CREDENTIAL_PATH", m))
  // A country-code prefix disambiguates E.164 even when its digits pass Luhn.
  out = out.replace(/(?<!\w)\+\d{8,15}\b/g, (m) => tokenize(state, "PHONE", m))
  out = out.replace(BANK_CARD_CANDIDATE_RE, (m) =>
    isLikelyBankCard(m) ? tokenize(state, "BANK_CARD", m) : m
  )
  out = out.replace(CN_ID_RE, (m) => (isPlausibleCnId(m) ? tokenize(state, "CN_ID", m) : m))
  out = out.replace(SSN_RE, (m) => (isValidUsSsn(m) ? tokenize(state, "SSN", m) : m))
  // Passport before phone: phones don't have leading letters, but passport
  // numbers often share digit lengths. Run passport first to claim them.
  out = replaceMatches(out, passportMatches(out), (m) => tokenize(state, "PASSPORT", m[0]))
  out = out.replace(DRIVER_LICENSE_HINT_RE, (full, dl: string) =>
    full.replace(dl, tokenize(state, "DRIVER_LICENSE", dl))
  )
  out = out.replace(PHONE_RE, (m) => {
    // Avoid double-tokenizing chunks that look like already-claimed placeholders.
    if (/^\s*<[A-Z_]+_\d{3,}>\s*$/.test(m)) return m
    return tokenize(state, "PHONE", m)
  })
  // IPv4 / IPv6 last so a bare 192.0.2.1 in a log line doesn't get mistaken
  // for a phone number first.
  out = out.replace(IPV4_RE, (m, offset: number, source: string) =>
    isLikelyPublicIPv4(m, source, offset) ? tokenize(state, "IP_ADDR", m) : m
  )
  out = out.replace(IPV6_RE, (m) => tokenize(state, "IP_ADDR", m))
  out = replaceMatches(out, compressedIpv6Matches(out), (match) => {
    const m = match[0]
    // Skip anything already swapped for a placeholder this pass.
    if (/^\s*<[A-Z_]+_\d{3,}>\s*$/.test(m)) return m
    return tokenize(state, "IP_ADDR", m)
  })

  for (const hint of nameHints) {
    const trimmed = hint.trim()
    if (!trimmed) continue
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    out = out.replace(new RegExp(`(?<=[^\\p{L}]|^)${escaped}(?=[^\\p{L}]|$)`, "gu"), (m) =>
      tokenize(state, "NAME", m)
    )
  }

  return { redacted: out, map: state.map }
}

/**
 * Reverse `redactText`. Used by the workbench when displaying provenance —
 * the chunk row stores the original, but reconstructed views (LLM critique
 * output, exported reports) round-trip through this function.
 */
// Derived from PII_KINDS so the scanner can never drift from the emitter.
// Safe to share across replace/matchAll: both reset/clone `lastIndex`.
const PLACEHOLDER_SCAN_RE = new RegExp(PII_PLACEHOLDER_SOURCE, "g")

export function unredactText(text: string, map: Record<string, RedactionRecord>): string {
  return text.replace(PLACEHOLDER_SCAN_RE, (placeholder) => {
    const record = map[placeholder]
    return record ? record.original : placeholder
  })
}

/** A char range in pre-redaction text space. Extra fields (page numbers,
 *  bounding boxes, …) pass through translation untouched via the generic. */
export interface RedactableOffsetEntry {
  charStart: number
  charEnd: number
}

interface RedactionSpan {
  origStart: number
  origEnd: number
  redStart: number
  redEnd: number
}

function redactionSpans(redacted: string, map: Record<string, RedactionRecord>): RedactionSpan[] {
  const spans: RedactionSpan[] = []
  let redCursor = 0
  let origCursor = 0
  for (const match of redacted.matchAll(PLACEHOLDER_SCAN_RE)) {
    const record = map[match[0]]
    if (!record) continue
    const redStart = match.index
    const origStart = origCursor + (redStart - redCursor)
    spans.push({
      origStart,
      origEnd: origStart + record.original.length,
      redStart,
      redEnd: redStart + match[0].length,
    })
    origCursor = origStart + record.original.length
    redCursor = redStart + match[0].length
  }
  return spans
}

/**
 * Translate char offsets from pre-redaction space into redacted space.
 *
 * Placeholders differ in length from the PII they replace, so offsets after
 * the first redaction are shifted (see the T1.1 regression in
 * `chunk-original-reconstruction.test.ts`). This walks the placeholders in
 * the redacted text in order, derives each one's exact (originalSpan,
 * redactedSpan) pair from the redaction map, and translates piecewise:
 *
 *   - offsets in identity segments shift by the accumulated delta;
 *   - offsets that fall INSIDE a redacted span have no exact twin and clamp
 *     to the placeholder's bounds; with `snap`, a start moves to the
 *     placeholder's start and an end to its end, so a slice holds either the
 *     whole placeholder or none of it;
 *   - everything clamps to `[0, redacted.length]`.
 *
 * Pure; used by the twin ingest job runner to move the PDF `pageMap` into
 * the same space as the chunker's `charStart`/`charEnd`.
 */
export function translateOffsetsThroughRedaction<T extends RedactableOffsetEntry>(
  entries: T[],
  redacted: string,
  map: Record<string, RedactionRecord>,
  options: { snap?: boolean } = {}
): T[] {
  const spans = redactionSpans(redacted, map)

  const translate = (offset: number, end: boolean): number => {
    let result = offset
    for (const span of spans) {
      if (offset < span.origStart) break
      if (offset > span.origStart && offset < span.origEnd) {
        // Inside a redacted span — snap to an edge, or clamp into the placeholder.
        result = options.snap
          ? end
            ? span.redEnd
            : span.redStart
          : Math.min(span.redStart + (offset - span.origStart), span.redEnd)
        return Math.max(0, Math.min(result, redacted.length))
      }
      if (offset === span.origStart) return Math.max(0, Math.min(span.redStart, redacted.length))
      // Past this span — accumulate its delta.
      result = span.redEnd + (offset - span.origEnd)
    }
    return Math.max(0, Math.min(result, redacted.length))
  }

  return entries.map((entry) => ({
    ...entry,
    charStart: translate(entry.charStart, false),
    charEnd: translate(entry.charEnd, true),
  }))
}

/**
 * Restore chunk ranges from redacted space to canonical original-text space.
 * A boundary inside a placeholder has no exact original position: expand the
 * start/end outwards to the original span. Callers must slice the original
 * text with these ranges, rather than unredacting an incomplete placeholder.
 * All offsets use UTF-16 half-open ranges, as String.slice does.
 */
export function restoreOffsetsThroughRedaction<T extends RedactableOffsetEntry>(
  entries: T[],
  redacted: string,
  map: Record<string, RedactionRecord>
): T[] {
  const spans = redactionSpans(redacted, map)
  const last = spans.at(-1)
  const originalLength = redacted.length + (last ? last.origEnd - last.redEnd : 0)
  const restore = (offset: number, end: boolean): number => {
    const bounded = Math.max(0, Math.min(offset, redacted.length))
    let delta = 0
    for (const span of spans) {
      if (bounded <= span.redStart) break
      if (bounded < span.redEnd) return end ? span.origEnd : span.origStart
      delta = span.origEnd - span.redEnd
    }
    return Math.max(0, Math.min(bounded + delta, originalLength))
  }
  return entries.map((entry) => {
    if (
      !Number.isSafeInteger(entry.charStart) ||
      !Number.isSafeInteger(entry.charEnd) ||
      entry.charEnd < entry.charStart
    ) {
      throw new RangeError("Redacted offsets must be ordered finite integers")
    }
    return {
      ...entry,
      charStart: restore(entry.charStart, false),
      charEnd: restore(entry.charEnd, true),
    }
  })
}

/**
 * Static helper for tests + the no-leak gate. Returns true when no
 * recognised PII shape survives in `text`.
 *
 * Used by the distill job runner as a post-flight check: every draft body
 * passes through this gate before being persisted, and a failure routes
 * the draft through a second redaction pass + audit log entry.
 */
export function hasNoLeakingPii(text: string): boolean {
  if (!scanIsClean(text)) return false
  // Second scan over the normalized view: an escape sequence or control char
  // spliced into a secret (`sk-abc\x1b[0mdef…`) hides it from the raw scan.
  const normalized = normalizeForRedaction(text)
  return normalized === text || scanIsClean(normalized)
}

/** What {@link gateTextForModel} lets reach a model. */
export type GatedText = { ok: true; text: string; redacted: boolean } | { ok: false }

/**
 * The gate for locally-derived text a model call sends: clean text passes
 * untouched; text that leaks is redacted on its NORMALIZED view (a secret split
 * by an escape or control character is only visible there, and survives a
 * redaction of the raw text) and checked again; anything still leaking is
 * withheld. Redacting without the second check is a hint, not a gate.
 */
export function gateTextForModel(text: string): GatedText {
  if (hasNoLeakingPii(text)) return { ok: true, text, redacted: false }
  const redacted = redactText(normalizeForRedaction(text)).redacted
  return hasNoLeakingPii(redacted) ? { ok: true, text: redacted, redacted: true } : { ok: false }
}

/** What {@link gateValueForModel} lets reach a model. */
export type GatedValue<T> = { ok: true; value: T; redacted: boolean } | { ok: false }

/**
 * {@link gateTextForModel} over every string leaf of a JSON-like value
 * (arrays and plain objects), for a call that sends several fields at once: a
 * role prompt beside the question, a list of lenses, the answers a synthesizer
 * reads. One leaf that still leaks after redaction withholds the whole value,
 * and so does a cycle or a value that is not JSON-like, which cannot be
 * walked. `gateLeaf` is the per-string gate, {@link gateTextForModel} unless a
 * caller (or a test) supplies its own.
 */
export function gateValueForModel<T>(
  value: T,
  gateLeaf: (text: string) => GatedText = gateTextForModel
): GatedValue<T> {
  let redacted = false
  const active = new WeakSet<object>()
  const walk = (node: unknown): { ok: true; value: unknown } | { ok: false } => {
    if (typeof node === "string") {
      const gated = gateLeaf(node)
      if (!gated.ok) return gated
      if (gated.redacted) redacted = true
      return { ok: true, value: gated.text }
    }
    if (node === null || node === undefined) return { ok: true, value: node }
    if (typeof node === "number" || typeof node === "boolean") return { ok: true, value: node }
    if (typeof node !== "object") return { ok: false }
    const isArray = Array.isArray(node)
    if (
      !isArray &&
      Object.getPrototypeOf(node) !== Object.prototype &&
      Object.getPrototypeOf(node) !== null
    )
      return { ok: false }
    if (active.has(node)) return { ok: false }
    active.add(node)
    try {
      if (isArray) {
        const items: unknown[] = []
        for (const item of node as unknown[]) {
          const gated = walk(item)
          if (!gated.ok) return gated
          items.push(gated.value)
        }
        return { ok: true, value: items }
      }
      const output: Record<string, unknown> = {}
      for (const [key, inner] of Object.entries(node as Record<string, unknown>)) {
        if (!hasNoLeakingPii(key)) return { ok: false }
        const gated = walk(inner)
        if (!gated.ok) return gated
        output[key] = gated.value
      }
      return { ok: true, value: output }
    } finally {
      active.delete(node)
    }
  }
  const gated = walk(value)
  return gated.ok ? { ok: true, value: gated.value as T, redacted } : { ok: false }
}

function scanSecretsClean(text: string): boolean {
  if (API_KEY_DETECT.test(text)) return false
  for (const match of text.matchAll(API_KEY_HINT_RE)) {
    if (isRedactableHintedSecret(match[1] ?? "")) return false
  }
  for (const match of text.matchAll(BEARER_RE)) {
    if (isTokenLike(match[1] ?? "")) return false
  }
  for (const match of text.matchAll(ENV_SECRET_RE)) {
    if (isRedactableEnvAssignment(match[1] ?? "", match[2] ?? "")) return false
  }
  if (!jwtMatches(text).next().done) return false
  if (!pemMatches(text).next().done) return false
  if (!urlCredentialMatches(text).next().done) return false
  return true
}

function scanIsClean(text: string): boolean {
  // Presence checks run on NON-global detector clones: `.test()` on a
  // non-global regex is stateless (no `lastIndex` to track or reset), so the
  // gate is idempotent and safe under concurrent / interleaved calls. The
  // IPv4 / bank-card / CN-ID passes need every match (to apply a predicate),
  // so they use `matchAll`, which clones the regex internally and never mutates
  // the shared global's `lastIndex`.
  if (!scanSecretsClean(text)) return false
  if (!emailMatches(text).next().done) return false
  if (INTL_PHONE_DETECT.test(text)) return false
  for (const match of text.matchAll(CN_ID_RE)) {
    if (isPlausibleCnId(match[0])) return false
  }
  if (!text.matchAll(DRIVER_LICENSE_HINT_RE).next().done) return false
  for (const match of text.matchAll(SSN_RE)) {
    if (isValidUsSsn(match[0])) return false
  }
  if (!passportMatches(text).next().done) return false
  if (IPV6_DETECT.test(text)) return false
  if (!compressedIpv6Matches(text).next().done) return false
  // IPv4 — restrict to public non-version addresses so log/example lines don't leak.
  for (const match of text.matchAll(IPV4_RE)) {
    if (isLikelyPublicIPv4(match[0], text, match.index)) return false
  }
  // Bank cards — Luhn-check the separator-stripped digits so the spaced /
  // dashed human form is caught, not just contiguous runs; timestamp-shaped
  // runs are not cards (see `isLikelyBankCard`).
  for (const match of text.matchAll(BANK_CARD_CANDIDATE_RE)) {
    if (isLikelyBankCard(match[0])) return false
  }
  return true
}

/**
 * Redact high-risk credentials and secrets only (PEM keys, remote URL
 * passwords, recognized API key prefixes, JWTs, Bearer tokens, secret env
 * assignments, and hinted high-entropy secrets) while leaving emails, public
 * DNS IPs, and document IDs untouched. Designed for coding-agent and developer
 * automation paths that must inspect real `git log`, `package.json`, and DNS
 * configs without ever leaking credentials.
 */
export function redactSecrets(text: string): RedactionResult {
  const state = freshState()
  let out = replaceMatches(text, pemMatches(text), (m) => tokenize(state, "PEM_KEY", m[0]))
  out = replaceMatches(out, urlCredentialMatches(out), (match) => {
    const password = match[2]!
    return match[0].replace(`:${password}@`, `:${tokenize(state, "API_KEY", password)}@`)
  })
  out = out.replace(API_KEY_PREFIX_RE, (m) => tokenize(state, "API_KEY", m))
  out = replaceMatches(out, jwtMatches(out), (m) => tokenize(state, "JWT", m[0]))
  out = out.replace(BEARER_RE, (full, token: string) =>
    isTokenLike(token) ? full.replace(token, tokenize(state, "API_KEY", token)) : full
  )
  out = out.replace(ENV_SECRET_RE, (full, name: string, value: string) =>
    isRedactableEnvAssignment(name, value)
      ? full.slice(0, full.length - value.length) +
        tokenize(state, "API_KEY", unredactText(value, state.map))
      : full
  )
  out = out.replace(API_KEY_HINT_RE, (full, secret: string) => {
    if (!isRedactableHintedSecret(secret)) return full
    const valueOffset = full.lastIndexOf(secret)
    if (valueOffset < 0) return full
    return (
      full.slice(0, valueOffset) +
      tokenize(state, "API_KEY", unredactText(secret, state.map)) +
      full.slice(valueOffset + secret.length)
    )
  })
  return { redacted: out, map: state.map }
}

/**
 * Secret-only companion to {@link hasNoLeakingPii}: returns true when no
 * credential / API key / JWT / PEM private key / remote URL password survives
 * in raw or escape-normalized `text`.
 */
export function hasNoLeakingSecrets(text: string): boolean {
  if (!scanSecretsClean(text)) return false
  const normalized = normalizeForRedaction(text)
  return normalized === text || scanSecretsClean(normalized)
}

function payloadStringCleanWith(value: string, check: (text: string) => boolean): boolean {
  const dataUrl = /^data:/i.test(value) ? BASE64_DATA_URL_RE.exec(value) : null
  if (dataUrl) {
    const [, mediaType = "", params = "", payload = ""] = dataUrl
    if (!check(params)) return false
    if (!isTextLikeMediaType(mediaType)) return true
    const decoded = decodeBase64Text(payload)
    return decoded !== undefined && check(decoded)
  }
  if (
    value.length >= OPAQUE_BASE64_MIN_CHARS &&
    value.length % 4 === 0 &&
    BARE_BASE64_RE.test(value)
  ) {
    return true
  }
  return check(value)
}

/** Deep variant of {@link hasNoLeakingSecrets} over structured payloads. */
export function hasNoLeakingSecretsDeep(
  value: unknown,
  seen: WeakSet<object> = new WeakSet()
): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === "string") return payloadStringCleanWith(value, hasNoLeakingSecrets)
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return true
  }
  if (value instanceof Date) return true
  if (typeof value === "object") {
    if (seen.has(value)) return false
    seen.add(value)
    try {
      if (Array.isArray(value)) {
        return value.every((item) => hasNoLeakingSecretsDeep(item, seen))
      }
      if (value instanceof Map) {
        for (const [k, v] of value) {
          if (!hasNoLeakingSecretsDeep(k, seen) || !hasNoLeakingSecretsDeep(v, seen)) return false
        }
        return true
      }
      if (value instanceof Set) {
        for (const item of value) {
          if (!hasNoLeakingSecretsDeep(item, seen)) return false
        }
        return true
      }
      return Object.entries(value as Record<string, unknown>).every(
        ([k, v]) => hasNoLeakingSecrets(k) && hasNoLeakingSecretsDeep(v, seen)
      )
    } finally {
      seen.delete(value)
    }
  }
  try {
    return hasNoLeakingSecrets(String(value))
  } catch {
    return false
  }
}

/** `data:<mime>[;params];base64,<payload>`, the whole string. */
const BASE64_DATA_URL_RE =
  /^data:([\w.+-]+\/[\w.+-]+)((?:;[\w.+-]+=[^;,]*)*);base64,([A-Za-z0-9+/]*={0,2})$/i
/** A bare base64 run with no separators, padded to a whole quantum. */
const BARE_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
/**
 * Shorter than this, a base64-alphabet string is scanned like any text: API
 * keys, AWS ids and tokens are that alphabet and well under it.
 */
const OPAQUE_BASE64_MIN_CHARS = 1024

function isTextLikeMediaType(mediaType: string): boolean {
  const mime = mediaType.toLowerCase()
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/yaml" ||
    mime === "image/svg+xml" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  )
}

function decodeBase64Text(payload: string): string | undefined {
  try {
    if (payload.length % 4 === 1 || (payload.endsWith("=") && payload.length % 4 !== 0))
      return undefined
    if (typeof Buffer !== "undefined") return Buffer.from(payload, "base64").toString("utf-8")
    const binary = atob(payload)
    return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)))
  } catch {
    return undefined
  }
}

/**
 * One string leaf of a structured payload.
 *
 * A base64 transport field (an image's bytes, a `data:` URL, a resource blob)
 * is not text, and scanning its characters as text finds PII-shaped runs by
 * chance: about one 300 KB photo in twenty tripped the gate, refusing image
 * turns at random. Nothing real is lost by not scanning it raw, because base64
 * hides whatever it encodes from a text detector anyway. So such a field is
 * read for what it encodes instead: a text-like `data:` URL is decoded and
 * scanned, binary bytes carry no text, and a bare run counts as base64 only
 * from {@link OPAQUE_BASE64_MIN_CHARS} on, above any key or token.
 */
function payloadStringIsClean(value: string): boolean {
  const dataUrl = /^data:/i.test(value) ? BASE64_DATA_URL_RE.exec(value) : null
  if (dataUrl) {
    const [, mediaType = "", params = "", payload = ""] = dataUrl
    if (!hasNoLeakingPii(params)) return false
    if (!isTextLikeMediaType(mediaType)) return true
    const decoded = decodeBase64Text(payload)
    return decoded !== undefined && hasNoLeakingPii(decoded)
  }
  if (
    value.length >= OPAQUE_BASE64_MIN_CHARS &&
    value.length % 4 === 0 &&
    BARE_BASE64_RE.test(value)
  ) {
    return true
  }
  return hasNoLeakingPii(value)
}

/**
 * Deep variant of {@link hasNoLeakingPii}: recursively scans every string
 * leaf of a value so object- and array-shaped payloads can't smuggle PII
 * past the gate. Primitives other than strings are inherently safe; a value
 * that can't be traversed (cyclic / exotic) is treated as unsafe (returns
 * false) rather than silently allowed.
 *
 * Used by the shared-memory orchestrator's `publishEntry` so any value type
 * (not just strings) is vetted before persistence.
 */
export function hasNoLeakingPiiDeep(
  value: unknown,
  seen: WeakSet<object> = new WeakSet()
): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === "string") return payloadStringIsClean(value)
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return true
  }
  if (value instanceof Date) return true
  if (typeof value === "object") {
    if (seen.has(value)) return false // active ancestor → cycle
    seen.add(value)
    try {
      if (Array.isArray(value)) {
        return value.every((item) => hasNoLeakingPiiDeep(item, seen))
      }
      if (value instanceof Map) {
        for (const [k, v] of value) {
          if (!hasNoLeakingPiiDeep(k, seen) || !hasNoLeakingPiiDeep(v, seen)) return false
        }
        return true
      }
      if (value instanceof Set) {
        for (const item of value) {
          if (!hasNoLeakingPiiDeep(item, seen)) return false
        }
        return true
      }
      return Object.entries(value as Record<string, unknown>).every(
        ([k, v]) => hasNoLeakingPii(k) && hasNoLeakingPiiDeep(v, seen)
      )
    } finally {
      // Shared JSON-schema objects are aliases, not cycles; scan each occurrence.
      seen.delete(value)
    }
  }
  // Functions, symbols, and other exotic types: stringify-and-scan fallback.
  try {
    return hasNoLeakingPii(String(value))
  } catch {
    return false
  }
}

export { createCredentialEchoMask } from "./credential-echo"

export * from "./safe-pattern"
