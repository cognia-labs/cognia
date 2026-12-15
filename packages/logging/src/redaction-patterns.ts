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
  "([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|key|password|sig|signature)=)[^&#\\s\"']+",
  // Embedded URL credentials (https://user:pass@host).
  "(https?:\\/\\/)[^\\s/:@\"']+:[^\\s/@\"']+(?=@)",
  // API key / token / secret style assignments.
  "(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)\\s*[:=]\\s*[A-Za-z0-9\\-._~+/=]{8,}",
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
