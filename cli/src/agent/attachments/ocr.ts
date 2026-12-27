/**
 * Node-safe OCR runner for the CLI. Reuses `@cognia/ocr`'s `extract` with a
 * hand-built `ExtractDeps` (fresh registry holding only the vision providers,
 * the CLI config's own provider connections, cache disabled) so it pulls in NO
 * OCR runtime, Tauri or keyring code and never touches a database.
 * Used as the PDF fallback when the active model cannot accept a native PDF
 * block.
 *
 * Import discipline: ONLY `@cognia/ocr` subpaths — the pure, zero-`@/` core —
 * plus the Prompt Center resolver the CLI's base prompt already loads (it reads
 * the in-memory snapshot the session primed and never opens the database).
 * Never `lib/ocr`'s index (its `extract` wrapper meters through
 * `@/lib/db/session-usage` → Dexie), `runtime.ts` / `deps.ts` /
 * `credentials.ts` / `cache.ts` / `lib/keyring` / `lib/db/*` (Tauri/Dexie at
 * module top level).
 */
import { createNullOcrCache, createNullOcrPageCache } from "@cognia/ocr/cache-contract"
import { extract as realExtract, type ExtractDeps } from "@cognia/ocr"
import { createOcrRegistry } from "@cognia/ocr/registry"
import { anthropicVisionProvider } from "@cognia/ocr/providers/anthropic-vision"
import { openAiVisionProvider } from "@cognia/ocr/providers/openai-vision"
import { geminiVisionProvider } from "@cognia/ocr/providers/gemini-vision"
import {
  DEFAULT_OCR_SETTINGS,
  type OcrInput,
  type OcrProviderConnection,
  type OcrResult,
} from "@cognia/ocr/types"
import { CLI_OCR_VISION_PROMPT } from "@/lib/agent/prompts/cli-prompts"
import { resolvePrompt } from "@/lib/prompts/resolve"
import type { ResolvedConfig } from "../../config/schema"

const VISION_PROVIDERS = [
  { ocrId: "anthropic-vision", mainId: "anthropic" },
  { ocrId: "openai-vision", mainId: "openai" },
  { ocrId: "gemini-vision", mainId: "google" },
] as const

/** The connection of a chat provider vision OCR can run on; `null` without a key. */
export type VisionProviderLookup = (
  mainId: (typeof VISION_PROVIDERS)[number]["mainId"]
) => OcrProviderConnection | null

/**
 * Vision OCR reuses a configured provider's key together with its base URL. An
 * entry that speaks another protocol cannot serve the call.
 */
export function visionProvidersOf(config: ResolvedConfig): VisionProviderLookup {
  return (mainId) => {
    const row =
      config.providers[mainId] ?? (mainId === "google" ? config.providers.gemini : undefined)
    if (!row?.apiKey || (row.protocol && row.protocol !== mainId)) return null
    return { apiKey: row.apiKey, ...(row.baseURL ? { baseURL: row.baseURL } : {}) }
  }
}

export interface OcrRunDeps {
  visionProvider?: VisionProviderLookup
  /** Preferred active provider id (`"openai"`, `"google"`, `"anthropic"`, etc.). */
  preferredProvider?: string
  /** Injectable for tests; defaults to the real `lib/ocr` extract. */
  extract?: (input: OcrInput, deps: ExtractDeps) => Promise<OcrResult>
}

export type OcrRunResult = { ok: true; text: string } | { ok: false; reason?: string }

function bytesToBase64(data: ArrayBuffer): string {
  return Buffer.from(data).toString("base64")
}

export async function ocrExtractText(
  data: ArrayBuffer,
  mimeType: string,
  deps: OcrRunDeps
): Promise<OcrRunResult> {
  // The active provider when it can, else the first configured one.
  const preferred = deps.preferredProvider === "gemini" ? "google" : deps.preferredProvider
  const available = VISION_PROVIDERS.flatMap(({ ocrId, mainId }) => {
    const connection = deps.visionProvider?.(mainId)
    return connection ? [{ ocrId, mainId, connection }] : []
  })
  const chosen = available.find(({ mainId }) => mainId === preferred) ?? available[0]
  if (!chosen) return { ok: false, reason: "no-vision-ocr-key" }
  const extract = deps.extract ?? realExtract

  const registry = createOcrRegistry()
  registry.register(anthropicVisionProvider)
  registry.register(openAiVisionProvider)
  registry.register(geminiVisionProvider)

  const promptTemplate = resolvePrompt(CLI_OCR_VISION_PROMPT).text
  const extractDeps: ExtractDeps = {
    registry,
    settings: {
      ...DEFAULT_OCR_SETTINGS,
      defaultProviderId: chosen.ocrId,
      // The `knowledge.ocr.vision` slot (ADR-0236), read from the snapshot the
      // turn's session setup primed; the provider sends it as the page prompt.
      providerConfig: {
        [chosen.ocrId]: { promptTemplate },
      },
    },
    platform: "web",
    osTag: "browser",
    credentialsResolver: async () => ({
      secrets: {},
      getMainProviderConnection: async (id) => (id === chosen.mainId ? chosen.connection : null),
    }),
    // The CLI runs in Node (no IndexedDB) and dispatches with `useCache: false`,
    // so persistence is explicitly opted out rather than silently unavailable.
    cache: createNullOcrCache(),
    pageCache: createNullOcrPageCache(),
  }

  const input: OcrInput = {
    source: {
      kind: "data-url",
      dataUrl: `data:${mimeType};base64,${bytesToBase64(data)}`,
      mimeType,
    },
    providerId: chosen.ocrId,
    useCache: false,
  }

  try {
    const result = await extract(input, extractDeps)
    const text = (result.combinedMarkdown || result.combinedText || "").trim()
    if (!text) return { ok: false, reason: "empty" }
    return { ok: true, text }
  } catch {
    return { ok: false, reason: "extract-failed" }
  }
}
