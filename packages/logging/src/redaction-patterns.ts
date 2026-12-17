export const DEFAULT_REDACTION_REPLACEMENT = "[REDACTED]"

export const DEFAULT_REDACTION_KEYS = [
  "password",
  "passwd",
  "pwd",
  "token",
  "access_token",
  "refresh_token",
  "secret",
  "api_key",
  "apikey",
  "authorization",
  "cookie",
  "session",
  "client_secret",
  "private_key",
  "bearer",
] as const

export const BEARER_AUTH_PATTERN = "(?:Bearer|Basic)\\s+[A-Za-z0-9\\-._~+/]+=*"
export const PEM_PRIVATE_KEY_HEADER_PATTERN = "-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"
export const PEM_PRIVATE_KEY_BLOCK_PATTERN =
  "-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\\s\\S]*?(?:-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|$)"
export const AWS_ACCESS_KEY_PATTERN = "\\b(?:AKIA|ASIA)[A-Z0-9]{16}\\b"
export const RAW_JWT_PATTERN = "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b"
export const PROVIDER_SECRET_PATTERN = "\\b(?:sk|rk)-[A-Za-z0-9_-]{24,}\\b"
export const URL_QUERY_SECRET_PATTERN =
  "([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|secret|key|password|sig|signature)=)[^&#\\s\"']+"
export const URL_EMBEDDED_CREDENTIAL_PATTERN = "(https?:\\/\\/)[^\\s/:@\"']+:[^\\s/@\"']+(?=@)"
export const KEY_ASSIGNMENT_PATTERN =
  "(^|[^A-Za-z0-9])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|pwd|secret|token)[\"']?\\s*(?:=\\s*(?:\"[^\"\\r\\n\\[\\]]{4,}\"|'[^'\\r\\n\\[\\]]{4,}'|[^\\s,;\"'&#\\[\\]]{4,})|:\\s*(?:\"[^\"\\r\\n\\[\\]]{4,}\"|'[^'\\r\\n\\[\\]]{4,}'|[^\\s,;\"'&#\\[\\]]{8,}))"

export const DEFAULT_REDACTION_PATTERNS = [
  // Generic bearer/Basic auth header fragments.
  BEARER_AUTH_PATTERN,
  // PEM private key blocks (through END marker or end of string).
  PEM_PRIVATE_KEY_BLOCK_PATTERN,
  // High-confidence cloud / provider API secrets & raw JWTs.
  AWS_ACCESS_KEY_PATTERN,
  RAW_JWT_PATTERN,
  PROVIDER_SECRET_PATTERN,
  // Query-string secret parameters (e.g. ?key=AIza..., &api_key=..., &access_token=...).
  URL_QUERY_SECRET_PATTERN,
  // Embedded URL credentials (https://user:pass@host).
  URL_EMBEDDED_CREDENTIAL_PATTERN,
  // API key / token / secret style assignments.
  KEY_ASSIGNMENT_PATTERN,
] as const

export const CRASH_LOG_TEXT_REDACTION_PATTERNS = [
  ...DEFAULT_REDACTION_PATTERNS,
  "\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b",
  "[A-Za-z]:\\\\(?:[^\\\\\\s]+\\\\)*[^\\\\\\s]+",
  "(?:/Users|/home|/var|/tmp|/private|/opt|/etc)(?:/[^\\s\"']+)+",
  "https?:\\/\\/[^\\s\"']+",
] as const

export const CRASH_LOG_KEY_HINTS = [
  ...DEFAULT_REDACTION_KEYS,
  "path",
  "file",
  "directory",
  "url",
  "endpoint",
] as const
