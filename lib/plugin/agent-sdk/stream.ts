/**
 * Push-queue backing for {@link PluginAgentRun}.
 *
 * The executor produces stream events imperatively (text deltas + tool calls);
 * the plugin author consumes them with `for await`. This adapter bridges the
 * two: producers call `push()` / `close()` / `fail()`, consumers async-iterate.
 * Modeled on the external-agent streaming shape
 * (`lib/ai/agent/external/protocol-adapter.ts`).
 *
 * Replay events in order. Coalesce adjacent text when a reader falls behind,
 * without merging across tool or result boundaries.
 */

import type {
  PluginAgentRun,
  PluginAgentRunResult,
  PluginAgentStreamEvent,
} from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"

export interface PluginAgentRunController {
  /** The live handle handed to the plugin. */
  run: PluginAgentRun
  /** Emit one event to consumers. No-op after close/fail. */
  push: (event: PluginAgentStreamEvent) => void
  /** Resolve the run with its final result (also emits a `result` event). */
  close: (result: PluginAgentRunResult) => void
  /** Reject the run + terminate iteration with an error. */
  fail: (error: unknown) => void
}

/**
 * Create a controllable {@link PluginAgentRun}. `onCancel` is invoked once when
 * the consumer calls `run.cancel()` (wire it to the run's AbortController).
 */
export function createPluginAgentRun(
  agentId: string,
  onCancel: () => void
): PluginAgentRunController {
  const queue: PluginAgentStreamEvent[] = []
  let head = 0
  type Pull = IteratorResult<PluginAgentStreamEvent>
  const readers: Array<{ resolve: (value: Pull) => void; reject: (error: unknown) => void }> = []
  let detached = false
  let ended = false
  let failure: unknown = null
  let cancelled = false

  let resolveResult!: (r: PluginAgentRunResult) => void
  let rejectResult!: (err: unknown) => void
  const resultPromise = new Promise<PluginAgentRunResult>((res, rej) => {
    resolveResult = res
    rejectResult = rej
  })
  // The result promise may settle before anyone awaits it; swallow the default
  // unhandled-rejection so a fail() without an awaiter doesn't crash the process.
  resultPromise.catch(() => undefined)

  const done = { done: true, value: undefined } as const
  const finishReaders = () => {
    for (const reader of readers.splice(0)) {
      if (!detached && failure !== null) reader.reject(failure)
      else reader.resolve(done)
    }
  }

  const push = (event: PluginAgentStreamEvent) => {
    if (ended || detached) return
    const reader = readers.shift()
    if (reader) {
      reader.resolve({ value: event, done: false })
      return
    }
    const tail = queue[queue.length - 1]
    if (queue.length - head >= 1024 && event.type === "text-delta" && tail.type === "text-delta") {
      queue[queue.length - 1] = { type: "text-delta", delta: tail.delta + event.delta }
    } else {
      queue.push(event)
    }
  }

  const close = (result: PluginAgentRunResult) => {
    if (ended) return
    push({ type: "result", result })
    ended = true
    resolveResult(result)
    finishReaders()
  }

  const fail = (error: unknown) => {
    if (ended) return
    ended = true
    failure = error ?? new Error("plugin agent run failed")
    rejectResult(failure)
    finishReaders()
  }

  const iterator: AsyncIterator<PluginAgentStreamEvent> = {
    next() {
      if (detached) return Promise.resolve(done)
      if (head < queue.length) {
        const value = queue[head++]
        if (head === queue.length || (head >= 1024 && head * 2 >= queue.length)) {
          queue.splice(0, head)
          head = 0
        }
        return Promise.resolve({ value, done: false })
      }
      if (failure !== null) return Promise.reject(failure)
      if (ended) return Promise.resolve(done)
      return new Promise<Pull>((resolve, reject) => readers.push({ resolve, reject }))
    },
    return() {
      // Stopping event consumption doesn't cancel the producer or settle its result.
      detached = true
      queue.length = head = 0
      finishReaders()
      return Promise.resolve(done)
    },
  }

  const run: PluginAgentRun = {
    agentId,
    result: resultPromise,
    cancel() {
      if (cancelled) return
      cancelled = true
      onCancel()
    },
    [Symbol.asyncIterator]() {
      return iterator
    },
  }

  return { run, push, close, fail }
}
