/**
 * Session-scoped in-memory Files transfer store (Zustand).
 *
 * Tracks per-file upload, zip export, and team file transfer tasks with byte
 * progress, `AbortSignal` cancellation, and session-scoped retry callbacks,
 * without persisting `File` blobs in Dexie or coupling to the desktop SFTP queue.
 */

import { create } from "zustand"

/**
 * Transfer category: `team-upload` and `team-download` transfer team files
 * to or from the collaboration server (ADR-0262).
 */
export type FilesTransferKind = "upload" | "export-zip" | "team-upload" | "team-download"

export type FilesTransferStatus = "queued" | "running" | "completed" | "failed" | "cancelled"

export type FilesTransferPhase = "hashing" | "sending" | "committing"

export interface FilesTransferTask {
  id: string
  kind: FilesTransferKind
  name: string
  status: FilesTransferStatus
  /** Sub-stage while `status === "running"`. */
  phase?: FilesTransferPhase
  /** True when cancellation was requested during `committing` and is awaiting server outcome. */
  cancelling?: boolean
  loadedBytes: number
  totalBytes: number
  error?: string
  createdAt: number
  updatedAt: number
  abortController?: AbortController
  retryFn?: () => Promise<void>
}

export interface EnqueueFilesTransferInput {
  kind: FilesTransferKind
  name: string
  totalBytes: number
  status?: "queued" | "running"
  abortController?: AbortController
  retryFn?: () => Promise<void>
}

interface FilesTransferState {
  tasks: FilesTransferTask[]
  open: boolean
  enqueueTask: (input: EnqueueFilesTransferInput) => string
  markRunning: (id: string, abortController?: AbortController) => void
  setPhase: (id: string, phase: FilesTransferPhase) => void
  updateProgress: (id: string, loadedBytes: number, totalBytes?: number) => void
  markCompleted: (id: string) => void
  markCancelled: (id: string) => void
  markFailed: (id: string, error: string) => void
  cancelTask: (id: string) => void
  retryTask: (id: string) => Promise<void>
  dismissTask: (id: string) => void
  clearFinished: () => void
  setOpen: (open: boolean) => void
  reset: () => void
}

let transferSeq = 0

function nextTransferId(): string {
  transferSeq += 1
  return `fxf_${Date.now()}_${transferSeq}`
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const name = (error as { name?: unknown }).name
  return name === "AbortError"
}

function updateTaskById(
  state: FilesTransferState,
  id: string,
  updater: (task: FilesTransferTask) => FilesTransferTask | null,
  extra?: Partial<Pick<FilesTransferState, "open">>
): FilesTransferState | Partial<FilesTransferState> {
  const idx = state.tasks.findIndex((t) => t.id === id)
  if (idx === -1) return state
  const next = updater(state.tasks[idx])
  if (!next) return state
  const tasks = state.tasks.slice()
  tasks[idx] = next
  return extra ? { tasks, ...extra } : { tasks }
}

export const useFilesTransferStore = create<FilesTransferState>((set, get) => ({
  tasks: [],
  open: false,

  enqueueTask: (input) => {
    const id = nextTransferId()
    const now = Date.now()
    const totalBytes = Math.max(0, Number.isFinite(input.totalBytes) ? input.totalBytes : 0)
    const task: FilesTransferTask = {
      id,
      kind: input.kind,
      name: input.name,
      status: input.status ?? "queued",
      loadedBytes: 0,
      totalBytes,
      createdAt: now,
      updatedAt: now,
      ...(input.abortController ? { abortController: input.abortController } : {}),
      ...(input.retryFn ? { retryFn: input.retryFn } : {}),
    }
    set((state) => ({
      tasks: [task, ...state.tasks].slice(0, 200),
      open: true,
    }))
    return id
  },

  markRunning: (id, abortController) =>
    set((state) =>
      updateTaskById(state, id, (task) => {
        if (task.status === "cancelled" && !abortController) return null
        return {
          ...task,
          status: "running",
          phase: undefined,
          cancelling: false,
          error: undefined,
          updatedAt: Date.now(),
          ...(abortController ? { abortController } : {}),
        }
      })
    ),

  setPhase: (id, phase) =>
    set((state) =>
      updateTaskById(state, id, (task) => {
        if (task.status !== "running" || task.phase === phase) return null
        return { ...task, phase, updatedAt: Date.now() }
      })
    ),

  updateProgress: (id, loadedBytes, totalBytes) =>
    set((state) =>
      updateTaskById(state, id, (task) => {
        if (task.status === "cancelled") return null
        const nextTotal =
          totalBytes !== undefined && Number.isFinite(totalBytes)
            ? Math.max(0, totalBytes)
            : task.totalBytes
        const clampedLoaded =
          nextTotal > 0 ? Math.min(Math.max(0, loadedBytes), nextTotal) : Math.max(0, loadedBytes)
        if (task.loadedBytes === clampedLoaded && task.totalBytes === nextTotal) return null
        return {
          ...task,
          loadedBytes: clampedLoaded,
          totalBytes: nextTotal,
          updatedAt: Date.now(),
        }
      })
    ),

  markCompleted: (id) =>
    set((state) =>
      updateTaskById(state, id, (task) => {
        if (task.status === "cancelled" || task.status === "completed") return null
        return {
          ...task,
          status: "completed",
          phase: undefined,
          cancelling: false,
          loadedBytes: task.totalBytes,
          error: undefined,
          abortController: undefined,
          updatedAt: Date.now(),
        }
      })
    ),

  markCancelled: (id) =>
    set((state) =>
      updateTaskById(state, id, (task) => {
        if (task.status === "completed" || task.status === "cancelled") return null
        return {
          ...task,
          status: "cancelled",
          phase: undefined,
          cancelling: false,
          abortController: undefined,
          updatedAt: Date.now(),
        }
      })
    ),

  markFailed: (id, error) =>
    set((state) =>
      updateTaskById(
        state,
        id,
        (task) => {
          if (task.status === "cancelled") return null
          return {
            ...task,
            status: "failed",
            phase: undefined,
            cancelling: false,
            error,
            abortController: undefined,
            updatedAt: Date.now(),
          }
        },
        { open: true }
      )
    ),

  cancelTask: (id) => {
    const target = get().tasks.find((task) => task.id === id)
    if (!target || (target.status !== "queued" && target.status !== "running")) return
    target.abortController?.abort()
    // While the server is finalizing (`committing`), wait for the commit/abort
    // outcome instead of prematurely claiming "cancelled" when the version may land.
    if (target.phase === "committing") {
      set((state) =>
        updateTaskById(state, id, (task) => ({
          ...task,
          cancelling: true,
          updatedAt: Date.now(),
        }))
      )
      return
    }
    set((state) =>
      updateTaskById(state, id, (task) => ({
        ...task,
        status: "cancelled",
        phase: undefined,
        cancelling: false,
        abortController: undefined,
        updatedAt: Date.now(),
      }))
    )
  },

  retryTask: async (id) => {
    const target = get().tasks.find((task) => task.id === id)
    if (!target?.retryFn) return
    if (target.status !== "failed" && target.status !== "cancelled") return
    // Re-activate before invoking retryFn so retrying a cancelled task succeeds
    // even when retryFn transitions directly to completed, while markCompleted
    // still blocks late completions on an unretried cancelled task.
    set((state) =>
      updateTaskById(state, id, (task) => ({
        ...task,
        status: "queued",
        phase: undefined,
        cancelling: false,
        error: undefined,
        updatedAt: Date.now(),
      }))
    )
    await target.retryFn()
  },

  dismissTask: (id) =>
    set((state) => {
      const target = state.tasks.find((task) => task.id === id)
      if (!target) return state
      if (target.status === "queued" || target.status === "running") {
        target.abortController?.abort()
      }
      return { tasks: state.tasks.filter((task) => task.id !== id) }
    }),

  clearFinished: () =>
    set((state) => {
      if (!state.tasks.some((task) => task.status === "completed" || task.status === "cancelled")) {
        return state
      }
      return {
        tasks: state.tasks.filter(
          (task) => task.status !== "completed" && task.status !== "cancelled"
        ),
      }
    }),

  setOpen: (open) => set({ open }),

  reset: () => set({ tasks: [], open: false }),
}))
