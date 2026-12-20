"use client"

/**
 * Twin worker hooks — wire the `twin-runtime` and retrieval settings to the
 * job worker.
 *
 * Two consumers, one config:
 *
 *  • {@link useBackgroundTwinWorker} runs ONE app-level, all-twins polling
 *    worker (mounted by `TwinWorkerInitializer` in `app/layout.tsx`). This is
 *    what lets cron-enqueued ingest/distill jobs actually drain even when the
 *    `/twin` workbench isn't open — `twinJobs` is an IndexedDB (renderer) table
 *    the scheduler executor can only enqueue into, never execute.
 *  • {@link useTwinWorkerStatus} is a pure, side-effect-free status derivation
 *    for the workbench header. It must NOT start a second worker (that would
 *    double the polling + per-kind concurrency budget against the same queue).
 *
 * Ingest always runs — with vectors once the retrieval embedding is
 * configured, by keyword before that. The twin worker switch and the distill
 * LLM key only decide whether distill jobs run; the status reports that.
 */

import { useEffect, useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { observeTwinRuntimeSettings } from "@/lib/db/twin-runtime-settings"
import { observeRetrievalSettings } from "@/lib/retrieval/settings-store"
import { buildRetrievalRuntime } from "@/lib/retrieval/runtime"
import { startJobWorker } from "@/lib/twin/job-worker"
import { buildTwinWorkerConfig, isTwinDistillConfigComplete } from "@/lib/twin/worker-runtime"
import { DEFAULT_TWIN_RUNTIME_SETTINGS } from "@cognia/plugin-contract/types/twin/index"
import { DEFAULT_RETRIEVAL_SETTINGS } from "@/types/retrieval/settings"

export { buildTwinWorkerConfig, isTwinDistillConfigComplete } from "@/lib/twin/worker-runtime"

export type TwinWorkerReason = "noTwinSelected" | "disabled" | "incompleteConfig"

export interface UseTwinWorkerStatus {
  /** True while distillation runs (ingest always does). */
  active: boolean
  /**
   * i18n key (under `twin.panel.workerStatus`) describing why distillation
   * isn't running. Components translate it at the call site so the hook
   * stays free of `useTranslations`.
   */
  reasonKey?: TwinWorkerReason
}

function distillStatus(settings: typeof DEFAULT_TWIN_RUNTIME_SETTINGS): UseTwinWorkerStatus {
  if (!settings.workerEnabled) return { active: false, reasonKey: "disabled" }
  if (!isTwinDistillConfigComplete(settings))
    return { active: false, reasonKey: "incompleteConfig" }
  return { active: true }
}

/**
 * App-level, all-twins job worker. Mounted ONCE via `TwinWorkerInitializer`
 * so queued ingest/distill jobs (including cron-enqueued ones) drain whenever
 * the app is open — no need to sit on the `/twin` page. Idempotent across
 * renders; a settings change tears the old worker down and starts a fresh one.
 */
export function useBackgroundTwinWorker(): UseTwinWorkerStatus {
  const settings = useLiveQuery(
    () => observeTwinRuntimeSettings(),
    [],
    DEFAULT_TWIN_RUNTIME_SETTINGS
  )
  const retrieval = useLiveQuery(() => observeRetrievalSettings(), [], DEFAULT_RETRIEVAL_SETTINGS)

  useEffect(() => {
    let disposed = false
    let handle: ReturnType<typeof startJobWorker> | undefined
    void buildRetrievalRuntime({ settings: retrieval })
      .then((runtime) => buildTwinWorkerConfig(settings, runtime))
      .then((config) => {
        if (disposed) return
        // No twinId → claim across every twin's queue.
        handle = startJobWorker(config)
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      if (handle) void handle.stop()
    }
  }, [settings, retrieval])

  return useMemo(() => distillStatus(settings), [settings])
}

/**
 * Pure status derivation for the workbench header — reports whether the
 * background worker distills for this twin. Starts NO worker (the app-level
 * {@link useBackgroundTwinWorker} owns the single loop).
 */
export function useTwinWorkerStatus(twinId: string | null): UseTwinWorkerStatus {
  const settings = useLiveQuery(
    () => observeTwinRuntimeSettings(),
    [],
    DEFAULT_TWIN_RUNTIME_SETTINGS
  )
  return useMemo<UseTwinWorkerStatus>(() => {
    if (!twinId) return { active: false, reasonKey: "noTwinSelected" }
    return distillStatus(settings)
  }, [twinId, settings])
}
