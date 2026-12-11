"use client"

// State machine for the external-agent session-history import flow:
//   idle → scanning → list → importing → done | error
//
// Two entry paths converge on the same `list` state:
//   - scan()        desktop auto-scan of every registered source
//   - pickFiles()   file/folder picker (web + desktop fallback)
// The parsed `SessionScanInput` is retained so the selected refs can be
// re-parsed on import without re-reading disk. Mirrors `useChatImport`.

import { useCallback, useMemo, useRef, useState } from "react"
import { pickAndReadFiles } from "@/lib/files/file-bridge"
import { createLogger } from "@cognia/logging"
import {
  attributePickedFiles,
  detectSourcesForFiles,
  getAcceptedPickerExtensions as getAcceptedPickerExtensionsDefault,
  importSessions as importSessionsDefault,
  scanAllSources as scanAllSourcesDefault,
  listSessionsForSource as listSessionsForSourceDefault,
  resolveScanInput as resolveScanInputDefault,
  type ImportPhase,
  type PickedSessionFile,
  type SessionRef,
  type SessionScanError,
  type SessionScanInput,
  type SessionSummary,
} from "@/lib/session-import"
import { normalizePickedSessionFiles } from "@/lib/session-import/scan"

const log = createLogger("session-import")
const LAST_RECEIPT_STORAGE_KEY = "cognia:session-import:last-receipt"

export interface SessionImportReceipt {
  at: number
  sessionsAdded: number
  messagesAdded: number
  failedCount: number
  cancelled?: boolean
}

function saveLastReceipt(receipt: SessionImportReceipt): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(LAST_RECEIPT_STORAGE_KEY, JSON.stringify(receipt))
    }
  } catch {
    // Storage quota / restricted environment is non-fatal.
  }
}

export function loadLastSessionImportReceipt(): SessionImportReceipt | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null
    const raw = window.localStorage.getItem(LAST_RECEIPT_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<SessionImportReceipt>
    if (typeof parsed.at !== "number" || typeof parsed.sessionsAdded !== "number") return null
    return {
      at: parsed.at,
      sessionsAdded: parsed.sessionsAdded,
      messagesAdded: typeof parsed.messagesAdded === "number" ? parsed.messagesAdded : 0,
      failedCount: typeof parsed.failedCount === "number" ? parsed.failedCount : 0,
      ...(parsed.cancelled ? { cancelled: true } : {}),
    }
  } catch {
    return null
  }
}

export type SessionImportState =
  | { status: "idle" }
  | { status: "scanning"; discovered?: number }
  | { status: "list"; summaries: SessionSummary[]; warnings?: SessionScanError[] }
  | { status: "importing"; phase: ImportPhase; done: number; total: number }
  | {
      status: "done"
      sessionsAdded: number
      messagesAdded: number
      cancelled?: boolean
      /** Per-source conversion fidelity of this import (ADR-0090 Phase 8). */
      lossBySource?: Record<
        string,
        import("@cognia/agent-config-types/canonical-session").SessionLossReport
      >
      details?: import("@/lib/session-import").SessionImportDetail[]
      failures?: import("@/lib/session-import").SessionImportFailure[]
    }
  | { status: "error"; message: string }

/** Stable key for a summary (source + on-disk locator). */
export function summaryKey(ref: SessionRef): string {
  return `${ref.sourceId}::${ref.locator}`
}

export interface SessionImportOutcome {
  sessionsAdded: number
  messagesAdded: number
  failedCount: number
  cancelled?: boolean
  error?: string
}

export interface UseSessionImportDeps {
  resolveScanInput?: typeof resolveScanInputDefault
  scanAllSources?: typeof scanAllSourcesDefault
  listSessionsForSource?: typeof listSessionsForSourceDefault
  importSessions?: typeof importSessionsDefault
  pick?: typeof pickAndReadFiles
  detect?: typeof detectSourcesForFiles
  acceptedExtensions?: typeof getAcceptedPickerExtensionsDefault
}

export function useSessionImport(deps: UseSessionImportDeps = {}) {
  const resolveScanInput = deps.resolveScanInput ?? resolveScanInputDefault
  const scanAllSources = deps.scanAllSources ?? scanAllSourcesDefault
  const listSessionsForSource = deps.listSessionsForSource ?? listSessionsForSourceDefault
  const importSessions = deps.importSessions ?? importSessionsDefault
  const pick = deps.pick ?? pickAndReadFiles
  const detect = deps.detect ?? detectSourcesForFiles
  const acceptedExtensions = deps.acceptedExtensions ?? getAcceptedPickerExtensionsDefault

  const [state, setState] = useState<SessionImportState>({ status: "idle" })
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [hasRetryableRefs, setHasRetryableRefs] = useState(false)
  const inputRef = useRef<SessionScanInput | null>(null)
  const lastRefsRef = useRef<SessionRef[]>([])
  const abortRef = useRef<AbortController | null>(null)
  // Monotonic operation token so late async resolutions after `reset()` or a
  // newer scan/pick/import can never clobber the current state (A12).
  const operationIdRef = useRef(0)

  const reset = useCallback(() => {
    operationIdRef.current += 1
    // Abort an in-flight import (e.g. the dialog is closing mid-run).
    abortRef.current?.abort()
    abortRef.current = null
    setState({ status: "idle" })
    setSelected(new Set())
    setHasRetryableRefs(false)
    inputRef.current = null
    lastRefsRef.current = []
  }, [])

  const showList = useCallback(
    (summaries: SessionSummary[], input: SessionScanInput, warnings?: SessionScanError[]) => {
      inputRef.current = input
      lastRefsRef.current = []
      setHasRetryableRefs(false)
      // Pre-select everything found — the common case is "import them all".
      setSelected(new Set(summaries.map((s) => summaryKey(s.ref))))
      setState({ status: "list", summaries, ...(warnings?.length ? { warnings } : {}) })
    },
    []
  )

  /** Desktop auto-scan of every source. Per-source failures surface as warnings. */
  const scan = useCallback(async () => {
    const opId = ++operationIdRef.current
    setState({ status: "scanning", discovered: 0 })
    try {
      const input = await resolveScanInput()
      if (operationIdRef.current !== opId) return
      let discovered = 0
      const { summaries, errors } = await scanAllSources(input, {
        onSourceComplete: ({ summaries: chunk }) => {
          if (operationIdRef.current !== opId || chunk.length === 0) return
          discovered += chunk.length
          setState({ status: "scanning", discovered })
        },
      })
      if (operationIdRef.current !== opId) return
      showList(summaries, input, errors)
    } catch (err) {
      if (operationIdRef.current !== opId) return
      log.error("session-import-scan-failed", { error: err })
      setState({
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }, [resolveScanInput, scanAllSources, showList])

  /** File-picker fallback. Optionally forces a source; else auto-detects. */
  const pickFiles = useCallback(
    async (sourceId?: string) => {
      const opId = ++operationIdRef.current
      setState({ status: "scanning" })
      try {
        // Derived from the registered adapters, not hard-coded: a fixed
        // ["jsonl","json"] made Aider (.md) and OpenCode (.db) unselectable
        // through the picker even though both ship as sources.
        const picked = await pick({
          multiple: true,
          filters: [{ name: "Agent session", extensions: acceptedExtensions() }],
        })
        if (operationIdRef.current !== opId) return
        if (picked.length === 0) {
          setState({ status: "idle" })
          return
        }
        const files: PickedSessionFile[] = normalizePickedSessionFiles(
          picked.map((p) => ({
            name: p.name,
            path: p.path,
            content: p.content,
          }))
        )
        const input = await resolveScanInput({ pickedFiles: files, home: "" })
        if (operationIdRef.current !== opId) return
        // EVERY source that claims the batch, not just the first winner: a
        // mixed selection (a Claude Code transcript plus a Codex rollout) used
        // to import one and silently drop the rest.
        const resolvedSources = sourceId ? [sourceId] : detect(files)
        attributePickedFiles(input, resolvedSources)
        const perSource = await Promise.all(
          resolvedSources.map(async (id) => {
            try {
              return { id, summaries: await listSessionsForSource(id, input) }
            } catch (err) {
              return {
                id,
                summaries: [] as SessionSummary[],
                error: err instanceof Error ? err.message : String(err),
              }
            }
          })
        )
        if (operationIdRef.current !== opId) return
        const summaries = perSource.flatMap((entry) => entry.summaries)
        if (summaries.length === 0) {
          setState({ status: "error", message: "unrecognized" })
          return
        }
        // A source that claimed the files but could not read them is a warning,
        // not a silent omission — same contract as the desktop scan.
        const warnings = perSource
          .filter((entry) => entry.error)
          .map((entry) => ({ sourceId: entry.id, message: entry.error as string }))
        showList(summaries, input, warnings)
      } catch (err) {
        if (operationIdRef.current !== opId) return
        log.error("session-import-pick-failed", { error: err })
        setState({
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        })
      }
    },
    [pick, resolveScanInput, detect, listSessionsForSource, showList, acceptedExtensions]
  )

  const toggle = useCallback((key: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const setAll = useCallback((on: boolean) => {
    setState((s) => {
      if (s.status === "list") {
        setSelected(on ? new Set(s.summaries.map((x) => summaryKey(x.ref))) : new Set())
      }
      return s
    })
  }, [])

  /**
   * Import the currently-selected sessions into the given workspace, or retry
   * only the failed sessions when invoked after a partial (`done` with
   * `failures`) or failed (`error`) attempt (C03).
   */
  const importSelected = useCallback(
    async (projectId?: string): Promise<SessionImportOutcome | null> => {
      const input = inputRef.current
      if (!input) return null

      let refs: SessionRef[]
      let priorSessionsAdded = 0
      let priorMessagesAdded = 0
      let priorDetails: import("@/lib/session-import").SessionImportDetail[] | undefined
      let priorLossBySource:
        | Record<string, import("@cognia/agent-config-types/canonical-session").SessionLossReport>
        | undefined

      if (state.status === "list") {
        refs = state.summaries.filter((s) => selected.has(summaryKey(s.ref))).map((s) => s.ref)
      } else if (state.status === "done" && state.failures && state.failures.length > 0) {
        const failedRefs = state.failures
          .map((failure) => failure.ref)
          .filter((ref): ref is SessionRef => Boolean(ref && typeof ref.sourceId === "string"))
        refs = failedRefs.length > 0 ? failedRefs : lastRefsRef.current
        priorSessionsAdded = state.sessionsAdded
        priorMessagesAdded = state.messagesAdded
        priorDetails = state.details
        priorLossBySource = state.lossBySource
      } else if (state.status === "error" && lastRefsRef.current.length > 0) {
        refs = lastRefsRef.current
      } else {
        return null
      }

      if (refs.length === 0) return { sessionsAdded: 0, messagesAdded: 0, failedCount: 0 }
      const opId = ++operationIdRef.current
      lastRefsRef.current = refs
      setHasRetryableRefs(true)
      const controller = new AbortController()
      abortRef.current = controller
      setState({ status: "importing", phase: "parsing", done: 0, total: refs.length })
      try {
        const counts = await importSessions(refs, input, projectId, {
          signal: controller.signal,
          onProgress: (p) => {
            if (operationIdRef.current !== opId) return
            setState({ status: "importing", ...p })
          },
        })
        if (operationIdRef.current !== opId) return null
        const failedCount = counts.failures?.length ?? 0
        const sessionsAdded = priorSessionsAdded + counts.sessions
        const messagesAdded = priorMessagesAdded + counts.messages
        const mergedDetails =
          priorDetails || counts.details?.length
            ? [...(priorDetails ?? []), ...(counts.details ?? [])]
            : undefined
        const mergedLoss =
          priorLossBySource || (counts.lossBySource && Object.keys(counts.lossBySource).length > 0)
            ? { ...(priorLossBySource ?? {}), ...(counts.lossBySource ?? {}) }
            : undefined
        saveLastReceipt({
          at: Date.now(),
          sessionsAdded,
          messagesAdded,
          failedCount,
          ...(controller.signal.aborted ? { cancelled: true } : {}),
        })
        setState({
          status: "done",
          sessionsAdded,
          messagesAdded,
          ...(mergedLoss && Object.keys(mergedLoss).length > 0 ? { lossBySource: mergedLoss } : {}),
          ...(mergedDetails?.length ? { details: mergedDetails } : {}),
          ...(counts.failures?.length ? { failures: counts.failures } : {}),
          ...(controller.signal.aborted ? { cancelled: true } : {}),
        })
        return {
          sessionsAdded,
          messagesAdded,
          failedCount,
          ...(controller.signal.aborted ? { cancelled: true } : {}),
        }
      } catch (err) {
        if (operationIdRef.current !== opId) return null
        const message = err instanceof Error ? err.message : String(err)
        log.error("session-import-apply-failed", { error: err })
        saveLastReceipt({
          at: Date.now(),
          sessionsAdded: priorSessionsAdded,
          messagesAdded: priorMessagesAdded,
          failedCount: refs.length,
        })
        setState({ status: "error", message })
        return {
          sessionsAdded: priorSessionsAdded,
          messagesAdded: priorMessagesAdded,
          failedCount: refs.length,
          error: message,
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null
      }
    },
    [state, selected, importSessions]
  )

  /** Abort an in-flight import; already-persisted sessions are kept. */
  const cancelImport = useCallback(() => {
    abortRef.current?.abort()
  }, [])

  const selectedCount = useMemo(() => selected.size, [selected])
  const canRetryImport =
    (state.status === "done" && Boolean(state.failures && state.failures.length > 0)) ||
    (state.status === "error" && hasRetryableRefs)

  return {
    state,
    selected,
    selectedCount,
    canRetryImport,
    scan,
    pickFiles,
    toggle,
    setAll,
    importSelected,
    cancelImport,
    reset,
  }
}
