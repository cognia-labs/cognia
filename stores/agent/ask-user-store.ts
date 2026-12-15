// Promise-resolving controller for the `ask_user` tool. The renderer-side
// `handlePluginToolExec` branch calls `runAskUser(args)`, which enqueues a
// request and returns a promise that settles when the AskUserDialog submits
// or cancels. One prompt shows at a time; concurrent calls (e.g. team runs)
// queue behind the active one.

import { create } from "zustand"

import {
  parseAskUserArgs,
  formatAskUserAnswer,
  type AskUserAnswer,
  type AskUserRequest,
} from "@/lib/ai/agent/execution/ask-user-tool"

interface PendingAsk {
  id: string
  request: AskUserRequest
  sessionId?: string
  /**
   * The `ask_user` tool call this prompt answers, when the caller knows it. It
   * is what lets the summary card's "waiting for you" row land on the turn
   * that asked rather than on whatever message happens to be newest.
   */
  toolUseId?: string
  resolve: (answer: AskUserAnswer) => void
}

interface AskUserState {
  active: PendingAsk | null
  queue: PendingAsk[]
  /** Enqueue a prompt; returns the promise the tool call awaits. */
  enqueue: (
    request: AskUserRequest,
    sessionId?: string,
    signal?: AbortSignal,
    /** The tool call asking; see {@link PendingAsk.toolUseId}. */
    toolUseId?: string
  ) => Promise<AskUserAnswer>
  /** Resolve the active prompt and promote the next queued one. */
  resolveActive: (answer: AskUserAnswer) => void
  /**
   * Resolve one prompt, active or still queued, by id. A surface that shows
   * each session its own questions (the CLI's panes) answers its own without
   * waiting for another session's to be answered first.
   */
  resolveRequest: (id: string, answer: AskUserAnswer) => void
}

export const useAskUserStore = create<AskUserState>((set, get) => ({
  active: null,
  queue: [],
  enqueue: (request, sessionId, signal, toolUseId) =>
    new Promise<AskUserAnswer>((resolve) => {
      const cancelled = { selected: [], text: "", cancelled: true }
      if (signal?.aborted) {
        resolve(cancelled)
        return
      }
      const pending: PendingAsk = {
        id: crypto.randomUUID(),
        request,
        sessionId,
        ...(toolUseId ? { toolUseId } : {}),
        resolve: (answer) => {
          signal?.removeEventListener("abort", onAbort)
          resolve(answer)
        },
      }
      const onAbort = () => {
        pending.resolve(cancelled)
        set((state) => {
          if (state.active === pending) {
            const [next, ...rest] = state.queue
            return { active: next ?? null, queue: rest }
          }
          return { queue: state.queue.filter((item) => item !== pending) }
        })
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      set((s) => (s.active ? { queue: [...s.queue, pending] } : { active: pending }))
    }),
  resolveActive: (answer) => {
    const { active, queue } = get()
    if (!active) return
    active.resolve(answer)
    const [next, ...rest] = queue
    set({ active: next ?? null, queue: rest })
  },
  resolveRequest: (id, answer) => {
    const { active, queue } = get()
    if (active?.id === id) {
      get().resolveActive(answer)
      return
    }
    const pending = queue.find((item) => item.id === id)
    if (!pending) return
    pending.resolve(answer)
    set({ queue: queue.filter((item) => item !== pending) })
  },
}))

/**
 * Tool entry point used by `handlePluginToolExec`. Parses the model args,
 * shows the dialog, and returns the formatted answer string the model reads.
 */
export async function runAskUser(
  args: Record<string, unknown>,
  ctx: { sessionId?: string; signal?: AbortSignal; toolUseId?: string } = {}
): Promise<string> {
  const request = parseAskUserArgs(args)
  const answer = await useAskUserStore
    .getState()
    .enqueue(request, ctx.sessionId, ctx.signal, ctx.toolUseId)
  return formatAskUserAnswer(request, answer)
}
