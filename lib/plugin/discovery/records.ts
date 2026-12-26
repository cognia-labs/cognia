/**
 * What an adapter returned, made safe to show (ADR-0279).
 *
 * The rows come from another program through a plugin. They are plain text for
 * the page: control characters go, a row without what its kind needs goes, and
 * a path counts as one of this Host only when the endpoint itself is on it.
 */

import type {
  DiscoveryFailureReason,
  DiscoveryPlace,
  DiscoveryReadResult,
  DiscoveryRecord,
  DiscoveryRecordKind,
} from "@cognia/plugin-contract/types/plugin/plugin-discovery-source"
import type { PluginEndpointErrorCode } from "@cognia/plugin-contract/types/plugin/plugin-endpoint"

import { MAX_DISCOVERY_RECORDS, type DiscoveryFailureCode } from "./protocol"

const MAX_ID = 512
const MAX_PATH = 4096
const MAX_TEXT = 200
const MAX_MODELS = 500

/** Control characters, and the marks that turn the direction of text around. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g

/** One plain line, or `undefined` when nothing is left of it. */
export function plainLine(value: unknown, max = MAX_TEXT): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.replace(UNSAFE, " ").replace(/\s+/g, " ").trim()
  if (!text) return undefined
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** Kept exactly as it is, so a path with odd characters is left out. */
function absolutePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_PATH) return undefined
  if (value.search(UNSAFE) !== -1) return undefined
  return /^(\/|[A-Za-z]:[\\/])/.test(value) ? value : undefined
}

const PLACES: readonly unknown[] = ["this-host", "another-host", "unknown"]

function place(value: unknown, isThisHost: boolean): DiscoveryPlace {
  if (!PLACES.includes(value)) return "unknown"
  return value === "this-host" && !isThisHost ? "unknown" : (value as DiscoveryPlace)
}

type Optional = Record<string, string | undefined>

function defined(fields: Optional): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined)
  )
}

/** `null` when the row cannot be shown. `cut` when a part of it was left out. */
function checkRecord(
  raw: unknown,
  isThisHost: boolean
): { record: DiscoveryRecord; cut: boolean } | null {
  if (!raw || typeof raw !== "object") return null
  const row = raw as Record<string, unknown>
  const name = plainLine(row.name)
  if (typeof row.id !== "string" || !row.id || row.id.length > MAX_ID || !name) return null
  const base = {
    id: row.id,
    name,
    ...defined({
      nameKey: plainLine(row.nameKey),
      detail: plainLine(row.detail),
      detailKey: plainLine(row.detailKey),
    }),
  }
  switch (row.kind as DiscoveryRecordKind) {
    case "service": {
      const given = Array.isArray(row.models) ? row.models : []
      const models = given.slice(0, MAX_MODELS).flatMap((model) => plainLine(model) ?? [])
      return {
        record: {
          ...base,
          kind: "service",
          models,
          ...defined({ engine: plainLine(row.engine) }),
        },
        cut: !Array.isArray(row.models) || models.length < given.length,
      }
    }
    case "worktree":
    case "project": {
      const path = absolutePath(row.path)
      if (!path) return null
      const where = { path, place: place(row.place, isThisHost) }
      return {
        record:
          row.kind === "project"
            ? { ...base, kind: "project", ...where }
            : {
                ...base,
                kind: "worktree",
                ...where,
                ...defined({ branch: plainLine(row.branch) }),
              },
        cut: false,
      }
    }
    case "host":
      return {
        record: {
          ...base,
          kind: "host",
          ...defined({ sshAlias: plainLine(row.sshAlias), platform: plainLine(row.platform) }),
        },
        cut: false,
      }
    case "environment":
      return {
        record: {
          ...base,
          kind: "environment",
          ...defined({
            platform: plainLine(row.platform),
            toolVersion: plainLine(row.toolVersion),
          }),
        },
        cut: false,
      }
    default:
      return null
  }
}

/**
 * The rows that can be shown. A row that cannot, or that is too much, makes the
 * read incomplete. A kind that the read did not declare is left out silently.
 * Throws when the answer is not a read result at all.
 */
export function checkReadResult(
  raw: unknown,
  kinds: readonly DiscoveryRecordKind[],
  isThisHost: boolean
): DiscoveryReadResult {
  const result = raw as Partial<Record<keyof DiscoveryReadResult, unknown>> | null | undefined
  if (!result || typeof result !== "object" || !Array.isArray(result.records)) {
    throw Object.assign(new Error("the adapter returned no records"), {
      reason: "unexpected-output" satisfies DiscoveryFailureReason,
    })
  }
  const records: DiscoveryRecord[] = []
  const ids = new Set<string>()
  let complete = result.complete === true
  for (const raw of result.records) {
    const kind = (raw as { kind?: DiscoveryRecordKind } | null)?.kind
    if (kind !== undefined && !kinds.includes(kind)) continue
    const checked = checkRecord(raw, isThisHost)
    if (!checked || records.length === MAX_DISCOVERY_RECORDS) {
      complete = false
      continue
    }
    if (checked.cut) complete = false
    if (ids.has(checked.record.id)) continue
    ids.add(checked.record.id)
    records.push(checked.record)
  }
  return { records, complete, ...defined({ toolVersion: plainLine(result.toolVersion) }) }
}

const REASONS: readonly unknown[] = [
  "not-running",
  "unsupported-version",
  "unexpected-output",
  "sign-in-required",
  "access-denied",
  "unreachable",
] satisfies DiscoveryFailureReason[]

const BY_CODE: Partial<Record<PluginEndpointErrorCode, DiscoveryFailureCode>> = {
  TARGET_NOT_ALLOWED: "plugin-error",
  CONFIRMATION_REQUIRED: "confirmation-required",
  SIGN_IN_REQUIRED: "sign-in-required",
  DEPENDENCY_MISSING: "program-missing",
  UNAVAILABLE: "unreachable",
  TIMEOUT: "timeout",
  OUTPUT_TRUNCATED: "unexpected-output",
  CANCELLED: "cancelled",
}

/** Why a read failed. Anything the adapter did not explain is its own fault. */
export function failureCode(error: unknown): DiscoveryFailureCode {
  const { reason, code } = (error ?? {}) as { reason?: unknown; code?: unknown }
  if (REASONS.includes(reason)) return reason as DiscoveryFailureReason
  return BY_CODE[code as PluginEndpointErrorCode] ?? "plugin-error"
}
