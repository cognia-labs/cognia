import type { ObservabilityEventV1 } from "./observability-event"
import { isSensitiveLogKey } from "./redaction"
import {
  AWS_ACCESS_KEY_PATTERN,
  BEARER_AUTH_PATTERN,
  KEY_ASSIGNMENT_PATTERN,
  PEM_PRIVATE_KEY_BLOCK_PATTERN,
  PEM_PRIVATE_KEY_HEADER_PATTERN,
  PROVIDER_SECRET_PATTERN,
  RAW_JWT_PATTERN,
  URL_EMBEDDED_CREDENTIAL_PATTERN,
  URL_QUERY_SECRET_PATTERN,
} from "./redaction-patterns"

export interface ClientPrivacyManifest {
  version: string
  blockedContentKeys: readonly string[]
  secretKeys: readonly string[]
  replacement: string
}

export const CLIENT_PRIVACY_MANIFEST_V1: ClientPrivacyManifest = {
  version: "privacy-v1-2026-08-01",
  blockedContentKeys: [
    "prompt",
    "prompts",
    "messages",
    "messageContent",
    "input",
    "output",
    "toolInput",
    "toolOutput",
    "fileBody",
    "fileContent",
    "requestBody",
    "responseBody",
  ],
  secretKeys: [
    "password",
    "passwd",
    "pwd",
    "token",
    "accessToken",
    "refreshToken",
    "secret",
    "apiKey",
    "authorization",
    "cookie",
    "clientSecret",
    "privateKey",
    "bearer",
  ],
  replacement: "[REDACTED]",
}

export interface LocalDebugCaptureSession {
  id: string
  startedAt: string
  expiresAt: string
  remoteAllowed: false
}

export interface PrivacyApplicationOptions {
  manifest?: ClientPrivacyManifest
  debugSession?: LocalDebugCaptureSession
  now?: Date
}

export type HighConfidenceCredentialKind =
  "aws-access-key" | "jwt" | "private-key" | "provider-secret"

export interface HighConfidenceCredentialFinding {
  kind: HighConfidenceCredentialKind
  occurrences: number
}

export interface CredentialScanResult {
  reject: boolean
  findings: HighConfidenceCredentialFinding[]
}

const CREDENTIAL_PATTERNS: ReadonlyArray<{
  kind: HighConfidenceCredentialKind
  pattern: RegExp
}> = [
  { kind: "aws-access-key", pattern: new RegExp(AWS_ACCESS_KEY_PATTERN, "g") },
  { kind: "jwt", pattern: new RegExp(RAW_JWT_PATTERN, "g") },
  { kind: "private-key", pattern: new RegExp(PEM_PRIVATE_KEY_HEADER_PATTERN, "g") },
  { kind: "provider-secret", pattern: new RegExp(PROVIDER_SECRET_PATTERN, "g") },
]

const TEXT_REDACTIONS: ReadonlyArray<{
  pattern: RegExp
  replacement: string
  preserveGroup1?: boolean
}> = [
  { pattern: new RegExp(PEM_PRIVATE_KEY_BLOCK_PATTERN, "g"), replacement: "[REDACTED]" },
  { pattern: new RegExp(AWS_ACCESS_KEY_PATTERN, "g"), replacement: "[REDACTED]" },
  { pattern: new RegExp(RAW_JWT_PATTERN, "g"), replacement: "[REDACTED]" },
  { pattern: new RegExp(PROVIDER_SECRET_PATTERN, "g"), replacement: "[REDACTED]" },
  { pattern: new RegExp(BEARER_AUTH_PATTERN, "gi"), replacement: "[REDACTED]" },
  {
    pattern: new RegExp(URL_QUERY_SECRET_PATTERN, "gi"),
    replacement: "[REDACTED]",
    preserveGroup1: true,
  },
  {
    pattern: new RegExp(URL_EMBEDDED_CREDENTIAL_PATTERN, "gi"),
    replacement: "[REDACTED]",
    preserveGroup1: true,
  },
  {
    pattern: new RegExp(KEY_ASSIGNMENT_PATTERN, "gi"),
    replacement: "[REDACTED]",
    preserveGroup1: true,
  },
  {
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: "[REDACTED_EMAIL]",
  },
  {
    pattern: /(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|private|opt|etc)\/)[^\s"']+/g,
    replacement: "[REDACTED_PATH]",
  },
]

const MAX_PRIVACY_DEPTH = 16

function normalizeKey(key: string): string {
  return key.replace(/[-_\s]/g, "").toLowerCase()
}

function keySet(keys: readonly string[]): Set<string> {
  return new Set(keys.map(normalizeKey))
}

function redactText(value: string, replacement: string): string {
  return TEXT_REDACTIONS.reduce((current, rule) => {
    const token = rule.replacement === "[REDACTED]" ? replacement : rule.replacement
    if (rule.preserveGroup1) {
      return current.replace(rule.pattern, (_match, group1: string) => `${group1}${token}`)
    }
    return current.replace(rule.pattern, () => token)
  }, value)
}

function sanitizeValue(
  value: unknown,
  path: string,
  allowContent: boolean,
  blockedKeys: ReadonlySet<string>,
  secretKeyList: readonly string[],
  removedFields: Set<string>,
  replacement: string,
  seen: WeakSet<object>,
  depth: number,
  keyHint?: string
): unknown {
  const normalizedKey = keyHint ? normalizeKey(keyHint) : undefined
  if (normalizedKey && blockedKeys.has(normalizedKey) && !allowContent) {
    removedFields.add(path)
    return undefined
  }

  if (keyHint && isSensitiveLogKey(keyHint, secretKeyList)) {
    return replacement
  }

  if (typeof value === "string") {
    return redactText(value, replacement)
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value
  }
  if (depth >= MAX_PRIVACY_DEPTH || seen.has(value as object)) {
    return replacement
  }
  seen.add(value as object)
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) =>
        sanitizeValue(
          item,
          `${path}[${index}]`,
          allowContent,
          blockedKeys,
          secretKeyList,
          removedFields,
          replacement,
          seen,
          depth + 1
        )
      )
    }

    const result: Record<string, unknown> = {}
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const nestedPath = `${path}.${key}`
      const sanitized = sanitizeValue(
        nested,
        nestedPath,
        allowContent,
        blockedKeys,
        secretKeyList,
        removedFields,
        replacement,
        seen,
        depth + 1,
        key
      )
      if (sanitized !== undefined) {
        result[key] = sanitized
      }
    }
    return result
  } finally {
    seen.delete(value as object)
  }
}

function isDebugSessionActive(session: LocalDebugCaptureSession | undefined, now: Date): boolean {
  if (!session || session.remoteAllowed !== false) {
    return false
  }
  const expiry = Date.parse(session.expiresAt)
  return Number.isFinite(expiry) && now.getTime() < expiry
}

export function createLocalDebugCaptureSession(now = new Date()): LocalDebugCaptureSession {
  const startedAt = now.getTime()
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `debug-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return {
    id,
    startedAt: new Date(startedAt).toISOString(),
    expiresAt: new Date(startedAt + 30 * 60_000).toISOString(),
    remoteAllowed: false,
  }
}

export function applyObservabilityPrivacy(
  event: ObservabilityEventV1,
  options: PrivacyApplicationOptions = {}
): ObservabilityEventV1 {
  const manifest = options.manifest ?? CLIENT_PRIVACY_MANIFEST_V1
  const now = options.now ?? new Date()
  const allowContent = isDebugSessionActive(options.debugSession, now)
  const removedFields = new Set(event.privacy.removedFields)
  const sanitizedPayload = sanitizeValue(
    event.payload,
    "payload",
    allowContent,
    keySet(manifest.blockedContentKeys),
    manifest.secretKeys,
    removedFields,
    manifest.replacement,
    new WeakSet<object>(),
    0
  ) as ObservabilityEventV1["payload"]

  return {
    ...event,
    payload: sanitizedPayload,
    privacy: {
      redactionVersion: manifest.version,
      capturePolicy: allowContent ? "debug-session" : "metadata-only",
      contentCaptured: allowContent,
      removedFields: [...removedFields].sort(),
    },
  }
}

export function scanHighConfidenceCredentials(input: string | Uint8Array): CredentialScanResult {
  const text = typeof input === "string" ? input : new TextDecoder().decode(input)
  const findings = CREDENTIAL_PATTERNS.flatMap(({ kind, pattern }) => {
    pattern.lastIndex = 0
    const occurrences = [...text.matchAll(pattern)].length
    return occurrences > 0 ? [{ kind, occurrences }] : []
  }).sort((left, right) => left.kind.localeCompare(right.kind))

  return { reject: findings.length > 0, findings }
}
