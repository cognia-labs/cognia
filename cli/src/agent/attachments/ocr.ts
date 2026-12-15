/**
 * Node-safe OCR runner for the CLI. Reuses `@cognia/ocr`'s `extract` with a
 * hand-built `ExtractDeps` (fresh registry holding only `anthropic-vision`,
 * injected credentials from the CLI's Anthropic key, cache disabled) so it
 * pulls in NO OCR runtime, Tauri or keyring code and never touches a database.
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
import { DEFAULT_OCR_SETTINGS, type OcrInput, type OcrResult } from "@cognia/ocr/types"
import { CLI_OCR_VISION_PROMPT } from "@/lib/agent/prompts/cli-prompts"
import { resolvePrompt } from "@/lib/prompts/resolve"

export interface OcrRunDeps {
  /** Resolves the Anthropic API key (from CLI config / env). */
  anthropicKey: () => string | null
  /** Optional OpenAI API key resolver for multi-provider vision OCR (P72). */
  openaiKey?: () => string | null
  /** Optional Google/Gemini API key resolver for multi-provider vision OCR (P72). */
  geminiKey?: () => string | null
  /** Preferred active provider id (`"openai"`, `"google"`, `"anthropic"`, etc.). */
  preferredProvider?: string
  /** Injectable for tests; defaults to the real `lib/ocr` extract. */
  extract?: (input: OcrInput, deps: ExtractDeps) => Promise<OcrResult>
}

export type OcrRunResult = { ok: true; text: string } | { ok: false; reason?: string }

function bytesToBase64(data: ArrayBuffer): string {
  return Buffer.from(new Uint8Array(data)).toString("base64")
}

export async function ocrExtractText(
  data: ArrayBuffer,
  mimeType: string,
  deps: OcrRunDeps
): Promise<OcrRunResult> {
  const anthropicKey = deps.anthropicKey()
  const openaiKey = deps.openaiKey?.() ?? null
  const geminiKey = deps.geminiKey?.() ?? null

  // Pick the best available vision OCR provider, preferring the active provider
  // when configured and falling back across Anthropic/OpenAI/Gemini (P72).
  const candidates: Array<{
    providerId: "anthropic-vision" | "openai-vision" | "gemini-vision"
    mainId: "anthropic" | "openai" | "google"
    key: string | null
  }> = [
    { providerId: "anthropic-vision", mainId: "anthropic", key: anthropicKey },
    { providerId: "openai-vision", mainId: "openai", key: openaiKey },
    { providerId: "gemini-vision", mainId: "google", key: geminiKey },
  ]
  if (deps.preferredProvider === "openai") {
    candidates.unshift(candidates.splice(1, 1)[0])
  } else if (deps.preferredProvider === "google" || deps.preferredProvider === "gemini") {
    candidates.unshift(candidates.splice(2, 1)[0])
  }
  const chosen = candidates.find((c) => Boolean(c.key))
  if (!chosen || !chosen.key) {
    return {
      ok: false,
      reason: deps.openaiKey || deps.geminiKey ? "no-vision-ocr-key" : "no-anthropic-key",
    }
  }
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
      defaultProviderId: chosen.providerId,
      // The `knowledge.ocr.vision` slot (ADR-0236), read from the snapshot the
      // turn's session setup primed; the provider sends it as the page prompt.
      providerConfig: {
        [chosen.providerId]: { promptTemplate },
      },
    },
    platform: "web",
    osTag: "browser",
    credentialsResolver: async () => ({
      secrets: {},
      getMainProviderKey: async (id) => {
        if (id === "anthropic") return anthropicKey
        if (id === "openai") return openaiKey
        if (id === "google" || id === "gemini") return geminiKey
        return null
      },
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
    providerId: chosen.providerId,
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
