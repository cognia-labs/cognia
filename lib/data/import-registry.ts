// Dispatcher for external-format conversation imports. Tries each registered
// importer's `detect` predicate in order and returns the first match. Pure
// function — `applyImported` (separate) is what writes to Dexie.

import { detectChatGPT, parseChatGPT } from "./importers/chatgpt-import"
import { detectClaude, parseClaude } from "./importers/claude-import"
import { detectGemini, parseGemini } from "./importers/gemini-import"
import {
  detectCogniaJson,
  detectCogniaJsonl,
  parseCogniaJson,
  parseCogniaJsonl,
} from "./importers/cognia-import"
import {
  applyImportedMerged,
  type ApplyImportedOptions,
  type ApplyImportedResult,
} from "./import-merge"
import { isEncryptedEnvelope } from "./migrate"
import type {
  ChatImporter,
  ChatImportFormat,
  ChatImportOptions,
  ChatImportResult,
  ChatImportWarning,
  ImportedConversation,
} from "./importers/types"

/** What an importer that declares no `extensions` accepts. */
const DEFAULT_IMPORT_EXTENSIONS = ["json"] as const

const REGISTRY: ChatImporter[] = [
  {
    format: "cognia-json",
    extensions: ["json", "zip"],
    detect: detectCogniaJson,
    parse: (data, opts) => parseCogniaJson(data as Parameters<typeof parseCogniaJson>[0], opts),
  },
  {
    format: "chatgpt",
    extensions: ["json", "zip"],
    detect: detectChatGPT,
    parse: (data, opts) => parseChatGPT(data as Parameters<typeof parseChatGPT>[0], opts),
  },
  {
    format: "claude",
    extensions: ["json", "zip"],
    detect: detectClaude,
    parse: (data, opts) => parseClaude(data as Parameters<typeof parseClaude>[0], opts),
  },
  {
    format: "gemini",
    extensions: ["json", "zip"],
    detect: detectGemini,
    parse: (data, opts) => parseGemini(data as Parameters<typeof parseGemini>[0], opts),
  },
  {
    format: "cognia-jsonl",
    extensions: ["jsonl", "zip"],
    detect: detectCogniaJsonl,
    parse: (data, opts) => parseCogniaJsonl(data as Parameters<typeof parseCogniaJsonl>[0], opts),
  },
]

// §A-4 — runtime overlay so plugins can contribute new chat-export importers
// (e.g., a Slack-export importer, a Discord importer). The static REGISTRY
// stays authoritative; dynamic importers are appended so static formats win
// when a plugin registers an importer that detects the same format.
interface RegisteredImporter {
  // The importer's parse signature is invariant in `TData` so the registry
  // stores it under the loosest possible type. Public registration is
  // generic — see `registerChatImporter` below — so callers keep their
  // narrow `TData` at the call site.
  importer: ChatImporter<unknown>
  pluginId?: string
}

const dynamicImporters: RegisteredImporter[] = []

/**
 * Register a chat importer at runtime. Dynamic importers are evaluated AFTER
 * the static REGISTRY, so a plugin cannot accidentally shadow one of the
 * three shipping formats. Plugins may register multiple importers.
 *
 * The function is generic so a plugin can register a strongly-typed importer
 * (`registerChatImporter<MyShape>(...)`) without us widening every parse to
 * `ChatImporter<unknown>` at the call site.
 */
export function registerChatImporter<TData>(
  importer: ChatImporter<TData>,
  opts?: { pluginId?: string }
): void {
  dynamicImporters.push({ importer: importer as ChatImporter<unknown>, pluginId: opts?.pluginId })
}

/**
 * Drop a single dynamic importer by reference (e.g., when the plugin returns
 * its registration handle). Returns true when an entry was removed.
 */
export function unregisterChatImporter<TData>(importer: ChatImporter<TData>): boolean {
  const idx = dynamicImporters.findIndex((d) => d.importer === (importer as ChatImporter<unknown>))
  if (idx === -1) return false
  dynamicImporters.splice(idx, 1)
  return true
}

/**
 * Drop every dynamically registered importer tagged with `pluginId`. Returns
 * the number of importers removed.
 */
export function unregisterImportersByPlugin(pluginId: string): number {
  let removed = 0
  for (let i = dynamicImporters.length - 1; i >= 0; i -= 1) {
    if (dynamicImporters[i].pluginId === pluginId) {
      dynamicImporters.splice(i, 1)
      removed += 1
    }
  }
  return removed
}

/** Test-only escape hatch for cleaning up the dynamic overlay between tests. */
export function __resetDynamicImportersForTesting(): void {
  dynamicImporters.length = 0
}

function getImporters(): ChatImporter[] {
  return [...REGISTRY, ...dynamicImporters.map((d) => d.importer)]
}

/**
 * The display name a registered importer declared for `format`, if any. Only
 * plugin importers set one — built-ins are labelled by the import dialog's own
 * switch, which cannot know about formats registered at runtime.
 */
export function getImporterLabel(format: ChatImportFormat): string | undefined {
  return getImporters().find((i) => i.format === format)?.label
}

/**
 * Which Cognia backup `data` is, by its structure. A version number alone says
 * nothing: other apps write `schemaVersion: 1` and `version: "3.0"` too.
 */
function backupFormat(data: unknown): "cognia-v3" | "cognia-v1" | undefined {
  if (!data || typeof data !== "object") return undefined
  const obj = data as Record<string, unknown>
  const isObject = (value: unknown) => typeof value === "object" && value !== null
  if (obj.version === "3.0" && isObject(obj.manifest) && isObject(obj.payload)) return "cognia-v3"
  if (
    obj.schemaVersion === 1 &&
    typeof obj.exportedAt === "number" &&
    Array.isArray(obj.characters) &&
    Array.isArray(obj.promptPresets)
  )
    return "cognia-v1"
  return undefined
}

/** The importer that claims `data` decides; only what none claims can be a backup. */
export function detectFormat(data: unknown): ChatImportFormat {
  if (isEncryptedEnvelope(data)) return "unknown"
  for (const importer of getImporters()) {
    if (importer.detect(data)) return importer.format
  }
  return backupFormat(data) ?? "unknown"
}

/**
 * The union of every registered importer's accepted extensions, de-duped, bare
 * (no leading dot) — the shape a file-picker filter wants. Importers that omit
 * `extensions` contribute `json`.
 *
 * Deriving this is what makes a plugin-contributed format actually reachable:
 * the dialog used to hard-code `["json"]`, so a `.zip` Slack export or a
 * `.jsonl` transcript could not be selected at all.
 */
export function getAcceptedChatImportExtensions(): string[] {
  const seen = new Set<string>()
  for (const importer of getImporters()) {
    for (const ext of importer.extensions ?? DEFAULT_IMPORT_EXTENSIONS) {
      const bare = ext.replace(/^\./, "").toLowerCase()
      if (bare) seen.add(bare)
    }
  }
  return [...seen]
}

/**
 * Why a payload could not be imported as a conversation export. `unrecognized`
 * is the generic miss; the other two are payloads we DO recognize but that
 * belong to a different flow, and saying so is the difference between "try
 * another file" and "this is your backup — restore it instead".
 */
export type ChatImportRejection = "unrecognized" | "cognia-backup" | "encrypted" | "empty"

/** Thrown by {@link importChatExport} when no importer claims the payload. */
export class ChatImportUnsupportedError extends Error {
  readonly reason: ChatImportRejection
  /** The sniffed format, when one was identified (`cognia-v3` / `cognia-v1`). */
  readonly format: ChatImportFormat

  constructor(reason: ChatImportRejection, format: ChatImportFormat = "unknown") {
    super(`Could not import this file as a conversation export (${reason}).`)
    this.name = "ChatImportUnsupportedError"
    this.reason = reason
    this.format = format
  }
}

/**
 * Parse one picked file's raw text into the payload the importers sniff.
 *
 * JSON when it parses, the raw string otherwise. The dialog used to
 * `JSON.parse` before dispatching, so a non-JSON export could never reach an
 * importer even when one was registered for it — the second half of the
 * hard-coded-`json` problem `getAcceptedChatImportExtensions` fixes.
 */
export function parseChatImportPayload(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/**
 * Detect + parse in one call. Returns conversations + the recognized format.
 *
 * Detection routes through {@link detectFormat} rather than re-running its own
 * loop: that is what makes the encrypted-envelope guard and the Cognia-backup
 * classifications reachable. Before this, both were dead branches — a backup
 * dropped into the chat-import dialog produced a generic "could not recognize"
 * instead of pointing at the restore flow.
 *
 * Throws {@link ChatImportUnsupportedError} when nothing claims the payload.
 */
export function aggregateImportWarnings(
  conversations: readonly ImportedConversation[],
  extra: readonly ChatImportWarning[] = []
): ChatImportWarning[] {
  const counts = new Map<ChatImportWarning["code"], number>()
  const details = new Map<ChatImportWarning["code"], string>()
  const add = (w: ChatImportWarning) => {
    counts.set(w.code, (counts.get(w.code) ?? 0) + (w.count ?? 1))
    if (w.detail && !details.has(w.code)) details.set(w.code, w.detail)
  }
  for (const w of extra) add(w)
  for (const conv of conversations) {
    for (const w of conv.warnings ?? []) add(w)
  }
  return [...counts.entries()].map(([code, count]) => ({
    code,
    count,
    ...(details.has(code) ? { detail: details.get(code) } : {}),
  }))
}

export async function importChatExport(
  data: unknown,
  opts: ChatImportOptions = {}
): Promise<ChatImportResult> {
  if (isEncryptedEnvelope(data)) throw new ChatImportUnsupportedError("encrypted")
  const format = detectFormat(data)
  const importer = getImporters().find((candidate) => candidate.format === format)
  if (!importer) {
    throw new ChatImportUnsupportedError(
      format === "cognia-v3" || format === "cognia-v1" ? "cognia-backup" : "unrecognized",
      format
    )
  }
  const conversations = await importer.parse(data, opts)
  const warnings = aggregateImportWarnings(conversations)
  return {
    format,
    conversations,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

export interface ChatImportSourceFile {
  name: string
  bytes?: Uint8Array
  content?: string
}

function isZipBytes(bytes: Uint8Array | undefined, name: string): boolean {
  if (bytes && bytes.byteLength >= 4) {
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) {
      return true
    }
  }
  return name.toLowerCase().endsWith(".zip")
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes)
}

/**
 * Import one or more picked files (including raw `.zip` archives and multi-file
 * shards such as ChatGPT's `conversations-000.json`, `conversations-001.json`,
 * or Cognia batch-export ZIPs, F4 / F10 / F26 / F27).
 */
export async function importChatExportFiles(
  files: readonly ChatImportSourceFile[],
  opts: ChatImportOptions = {}
): Promise<ChatImportResult> {
  if (files.length === 0) {
    throw new ChatImportUnsupportedError("unrecognized")
  }

  const expanded: Array<{ name: string; rawText: string; fromZip: boolean }> = []
  const extraWarnings: ChatImportWarning[] = []
  let sawZip = false

  for (const file of files) {
    if (isZipBytes(file.bytes, file.name) && file.bytes) {
      sawZip = true
      const { default: JSZip } = await import("jszip")
      const zip = await JSZip.loadAsync(file.bytes)
      const entries = Object.values(zip.files)
        .filter((entry) => {
          if (entry.dir) return false
          const lower = entry.name.toLowerCase()
          if (lower.startsWith("__macosx/") || lower.includes("/__macosx/")) return false
          const base = lower.split("/").pop() ?? lower
          if (base.startsWith("._")) return false
          return true
        })
        .sort((a, b) => a.name.localeCompare(b.name))

      // If this looks like a ChatGPT / vendor archive with conversations*.json, prioritize those JSON entries.
      const vendorJsonEntries = entries.filter((e) => {
        const base = (e.name.split("/").pop() ?? e.name).toLowerCase()
        return /^conversations(?:-\d+)?\.json$/i.test(base) || base === "myactivity.json"
      })
      const candidateEntries =
        vendorJsonEntries.length > 0
          ? vendorJsonEntries
          : entries.filter((e) => /\.(json|jsonl|txt)$/i.test(e.name))

      const skippedCount =
        vendorJsonEntries.length > 0 ? 0 : Math.max(0, entries.length - candidateEntries.length)
      if (skippedCount > 0) {
        extraWarnings.push({ code: "unsupported-zip-entries", count: skippedCount })
      }
      for (const entry of candidateEntries) {
        const rawText = await entry.async("string")
        expanded.push({ name: entry.name, rawText, fromZip: true })
      }
    } else {
      const rawText = file.content ?? (file.bytes ? decodeUtf8(file.bytes) : "")
      expanded.push({ name: file.name, rawText, fromZip: false })
    }
  }

  if (expanded.length === 0) {
    throw new ChatImportUnsupportedError("unrecognized")
  }

  // Try parsing each entry and merge compatible results (including multi-shard JSON arrays).
  const allConversations: ImportedConversation[] = []
  const seenSessionIds = new Set<string>()
  let detectedFormat: ChatImportFormat | null = null
  let firstUnsupportedError: ChatImportUnsupportedError | null = null
  let unsupportedEntries = 0

  for (const item of expanded) {
    const payload = parseChatImportPayload(item.rawText)
    try {
      const res = await importChatExport(payload, {
        ...opts,
        sourceFileName: item.name,
      })
      if (!detectedFormat) {
        detectedFormat = res.format
      } else if (detectedFormat !== res.format) {
        if (
          (detectedFormat === "cognia-json" || detectedFormat === "cognia-jsonl") &&
          (res.format === "cognia-json" || res.format === "cognia-jsonl")
        ) {
          detectedFormat = sawZip ? "cognia-zip" : detectedFormat
        }
      }
      for (const conv of res.conversations) {
        if (seenSessionIds.has(conv.session.id)) continue
        seenSessionIds.add(conv.session.id)
        allConversations.push(conv)
      }
    } catch (err) {
      if (err instanceof ChatImportUnsupportedError) {
        if (err.reason === "encrypted" || err.reason === "cognia-backup") {
          throw err
        }
        if (!firstUnsupportedError) firstUnsupportedError = err
        unsupportedEntries += 1
        continue
      }
      throw err
    }
  }

  if (!detectedFormat) {
    throw firstUnsupportedError ?? new ChatImportUnsupportedError("unrecognized")
  }

  if (sawZip && (detectedFormat === "cognia-json" || detectedFormat === "cognia-jsonl")) {
    detectedFormat = "cognia-zip"
  }
  if (unsupportedEntries > 0 && sawZip) {
    extraWarnings.push({ code: "unsupported-zip-entries", count: unsupportedEntries })
  }

  const totalMessages = allConversations.reduce((sum, c) => sum + c.messages.length, 0)
  if (allConversations.length === 0 || totalMessages === 0) {
    throw new ChatImportUnsupportedError("empty", detectedFormat)
  }

  const warnings = aggregateImportWarnings(allConversations, extraWarnings)
  return {
    format: detectedFormat,
    conversations: allConversations,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

/**
 * Persist parsed conversations to Dexie. Delegates to the guarded
 * `applyImportedMerged` (ADR-0062) so a RE-import never clobbers a session the
 * user has already continued in Cognia (preserves `sdkSessionId` + local
 * decorations; skips frozen rows). Returns counts written and skipped.
 */
export async function applyImported(
  conversations: ImportedConversation[],
  options?: ApplyImportedOptions
): Promise<ApplyImportedResult> {
  return applyImportedMerged(conversations, options)
}

export type {
  ChatImportConflictStrategy,
  ChatImportFormat,
  ChatImportResult,
  ChatImportWarning,
  ImportedConversation,
} from "./importers/types"
export type { ApplyImportedOptions, ApplyImportedResult } from "./import-merge"
