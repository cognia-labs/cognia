import { getTwinSource } from "@/lib/db/twin-sources"
import { readTwinSourceOriginal } from "@/lib/db/twin-source-originals"
import { currentRouterFusionGateSettings } from "@/lib/router-fusion/gate/current-settings"
import { ledgerUtilityCalls } from "@/lib/router-fusion/gate/utility-ledger"
import { createAnthropicLlmClient } from "@/lib/twin/distill"
import { type JobWorkerConfig, type SourceLoader } from "@/lib/twin/job-worker"
import { buildRetrievalRuntime, type RetrievalRuntime } from "@/lib/retrieval/runtime"
import type { TwinRuntimeSettings, TwinSource } from "@cognia/plugin-contract/types/twin/index"

/**
 * Load a source for ingest. A source with a kept original is parsed from the
 * file (its OCR fallback and page map need the bytes); one without — text
 * sources, and binary sources imported before originals were kept — from its
 * stored text. A kept original whose bytes are gone is read from the preview
 * text as Markdown, which is all that is left of it.
 */
export function buildSourceLoader(): SourceLoader {
  return async (source: TwinSource) => {
    const refreshed = await getTwinSource(source.id)
    if (!refreshed) throw new Error(`twin source ${source.id} disappeared mid-load`)
    const baseMetadata = refreshed.speakers?.length
      ? { baseMetadata: { speakers: refreshed.speakers } }
      : {}
    const original = await readTwinSourceOriginal(refreshed)
    if (original && refreshed.original) {
      return {
        id: refreshed.id,
        filename: refreshed.original.filename,
        format: refreshed.format,
        binary: new Uint8Array(await original.arrayBuffer()),
        mimeType: refreshed.original.mediaType,
        ...baseMetadata,
      }
    }
    return {
      id: refreshed.id,
      filename: refreshed.title,
      format: refreshed.original ? "markdown" : refreshed.format,
      text: refreshed.source,
      ...baseMetadata,
    }
  }
}

/**
 * Whether distillation can run: the twin worker switch is on and the distill
 * LLM has a key. Ingest does not depend on it.
 */
export function isTwinDistillConfigComplete(settings: TwinRuntimeSettings): boolean {
  return settings.workerEnabled && Boolean(settings.llm.apiKey)
}

/**
 * The background job worker's config. Ingest always runs: with vectors when
 * the retrieval embedding is configured, by keyword otherwise. Distill jobs
 * run only while distillation is configured; without its LLM the worker
 * leaves them queued.
 */
export async function buildTwinWorkerConfig(
  settings: TwinRuntimeSettings,
  retrieval?: RetrievalRuntime
): Promise<JobWorkerConfig> {
  const runtime = retrieval ?? (await buildRetrievalRuntime())
  const llm = isTwinDistillConfigComplete(settings) ? await buildDistillLlm(settings) : undefined
  return {
    ...(runtime.vector
      ? { vector: { embedding: runtime.vector.embedding, store: runtime.vector.store } }
      : {}),
    vectorBackend: runtime.settings.storage.vectorBackend,
    ...(runtime.cleanupStore ? { cleanupStore: runtime.cleanupStore } : {}),
    sourceLoader: buildSourceLoader(),
    nameHints: settings.extraNameHints,
    ...(llm ? { llm } : {}),
  }
}

async function buildDistillLlm(settings: TwinRuntimeSettings) {
  const llm = createAnthropicLlmClient({
    provider: settings.llm.provider,
    model: settings.llm.model,
    apiKey: settings.llm.apiKey,
    baseURL: settings.llm.baseURL,
  })
  // Distillation is background generation, so Router + Fusion reserves and
  // settles every sub-agent call the worker makes when `utilityLedger` is on
  // (ADR-0188). Off — the default — `ledgerUtilityCalls` hands `llm` back
  // untouched and no Router + Fusion module is loaded.
  return ledgerUtilityCalls(llm, {
    binding: {
      surface: "utilityLedger",
      origin: "utility",
      featureId: "twin-distill-worker",
      providerId: settings.llm.provider,
      modelId: settings.llm.model,
      workspaceId: null,
    },
    settings: await currentRouterFusionGateSettings(),
  })
}
