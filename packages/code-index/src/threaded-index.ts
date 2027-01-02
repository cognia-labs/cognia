// An index in a thread of its own, from the side that asks.
//
// Building, committing and answering all wait for the disk, and SQLite makes the
// thread it runs on wait along. That thread is the index's (`worker.ts`); the one of
// the host only sends questions and hears answers.

import { Worker } from "node:worker_threads"

import type { CodeIndex, QueryOptions } from "./api.ts"
import { createIndexService } from "./index-service.ts"
import {
  fromWire,
  ROLE,
  type IndexWorkerData,
  type Method,
  type Reply,
  type Request,
  type ThreadOptions,
} from "./protocol.ts"
import { workerEntry } from "./resources.ts"

const CLOSED = "code index is closed"
/** How long closing waits for a thread in a long commit before ending it. */
const CLOSE_MS = 5_000

function defaultWorkerFactory({ role, options }: IndexWorkerData): Worker {
  // Where its entry is, is of no use to the thread, and a `URL` cannot cross to it.
  const { worker, ...resources } = options.resources ?? {}
  return new Worker(workerEntry({ worker }), {
    workerData: { role, options: { ...options, resources } } satisfies IndexWorkerData,
    // Inheriting --eval/--test/preloads could start a host inside the worker.
    execArgv: [],
    name: ROLE,
  })
}

let workerFactory = defaultWorkerFactory

/** Replace how the thread starts (tests only); returns the previous factory. */
export function setIndexWorkerFactory(
  factory: (data: IndexWorkerData) => Worker
): (data: IndexWorkerData) => Worker {
  const previous = workerFactory
  workerFactory = factory
  return previous
}

/** A running thread, or a dead one. */
interface Thread {
  ask(method: Method, args: unknown[], options: QueryOptions | null): Promise<unknown>
  tell(request: Request): void
  isDead(): boolean
  isBusy(): boolean
  /** Resolves when the thread has ended. */
  close(): Promise<void>
}

/** Start the thread. Rejects when it cannot run, so that the caller can do without. */
function startThread(options: ThreadOptions): Promise<Thread> {
  return new Promise((resolveStart, rejectStart) => {
    const worker = workerFactory({ role: ROLE, options })
    let isReady = false
    let isBusy = false
    let dead: Error | null = null
    let nextId = 0
    const waiting = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (error: unknown) => void }
    >()

    const die = (error: Error) => {
      if (dead) return
      dead = error
      isBusy = false
      for (const question of waiting.values()) question.reject(error)
      waiting.clear()
      if (!isReady) rejectStart(error)
    }
    // Only a question or an update keeps the process alive, not an idle index.
    const settle = () => (waiting.size > 0 || isBusy ? worker.ref() : worker.unref())

    worker.on("error", (error) => die(error instanceof Error ? error : new Error(String(error))))
    const ended = new Promise<void>((resolve) => {
      worker.on("exit", (code) => {
        die(new Error(`the code index's thread ended (${code})`))
        resolve()
      })
    })
    worker.on("message", (reply: Reply) => {
      if (dead) return
      switch (reply.type) {
        case "ready":
          isReady = true
          settle()
          resolveStart(thread)
          return
        case "busy":
          isBusy = reply.isBusy
          settle()
          return
        default: {
          const question = waiting.get(reply.id)
          if (!question) return
          waiting.delete(reply.id)
          settle()
          if (reply.type === "answer") question.resolve(reply.value)
          else question.reject(fromWire(reply.error))
        }
      }
    })

    const thread: Thread = {
      ask(method, args, options) {
        if (dead) return Promise.reject(dead)
        const { signal, ...crossing } = options ?? {}
        signal?.throwIfAborted()
        const id = ++nextId
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            waiting.delete(id)
            settle()
            thread.tell({ type: "abort", id })
            reject(signal!.reason)
          }
          const finished =
            <T>(settled: (value: T) => void) =>
            (value: T) => {
              signal?.removeEventListener("abort", onAbort)
              settled(value)
            }
          waiting.set(id, { resolve: finished(resolve), reject: finished(reject) })
          signal?.addEventListener("abort", onAbort, { once: true })
          settle()
          thread.tell({ type: "ask", id, method, args, options: options ? crossing : null })
        })
      },
      tell(request) {
        if (!dead) worker.postMessage(request)
      },
      isDead: () => dead !== null,
      isBusy: () => isBusy || waiting.size > 0,
      close() {
        // The index gives up its lease and closes its files, then the thread ends.
        thread.tell({ type: "close" })
        die(new Error(CLOSED))
        // Whoever awaits this must not see the process end first.
        worker.ref()
        // One stuck in a long commit holds it no longer than this.
        setTimeout(() => void worker.terminate(), CLOSE_MS).unref()
        return ended
      },
    }
  })
}

export interface ThreadedIndexOptions extends ThreadOptions {
  /** Where the index ended up, once it is needed: "fallback" when no thread can be started. */
  onThread?: (placement: "worker" | "fallback") => void
}

/**
 * The index of `root`, in its own thread, which starts with the first question.
 * Where none can be started the index runs here instead, and its status says why:
 * a packaged host that lost its worker file still works, only not smoothly, which
 * nobody would look for. A thread that dies later fails what it was asked; the next
 * question starts another.
 */
export function createThreadedIndex(opts: ThreadedIndexOptions): CodeIndex {
  const { onThread, ...options } = opts
  let isClosed = false
  let isWatching = options.watch === true
  let thread: Thread | null = null
  let starting: Promise<Thread | CodeIndex> | null = null
  /** The index in this thread, and why it is here. */
  let local: { service: CodeIndex; reason: string } | null = null
  /** Closing threads that started after the index was closed. */
  let closing: Promise<void> = Promise.resolve()

  async function start(): Promise<Thread | CodeIndex> {
    try {
      const started = await startThread({ ...options, watch: isWatching })
      if (isClosed) {
        closing = started.close()
        throw new Error(CLOSED)
      }
      thread = started
      onThread?.("worker")
      return started
    } catch (error) {
      if (isClosed) throw error
      const service = createIndexService({ ...options, watch: isWatching })
      local = { service, reason: error instanceof Error ? error.message : String(error) }
      onThread?.("fallback")
      return service
    }
  }

  async function ask<T>(method: Method, args: unknown[], options: QueryOptions | null): Promise<T> {
    if (isClosed) throw new Error(CLOSED)
    options?.signal?.throwIfAborted()
    if (thread?.isDead()) thread = null
    const at =
      thread ??
      local?.service ??
      (await (starting ??= start().finally(() => {
        starting = null
      })))
    if (isClosed) throw new Error(CLOSED)
    if ("ask" in at) return at.ask(method, args, options) as Promise<T>
    const here = at[method] as (...args: unknown[]) => Promise<T>
    return here(...args, ...(options ? [options] : []))
  }

  return {
    root: options.root,
    refresh: (options = {}) => ask("refresh", [], options),
    search: (query, options = {}) => ask("search", [query], options),
    inspect: (target, options = {}) => ask("inspect", [target], options),
    traverse: (target, options) => ask("traverse", [target], options),
    files: (options) => ask("files", [], options),
    async status() {
      const status = await ask<Awaited<ReturnType<CodeIndex["status"]>>>("status", [], null)
      return local ? { ...status, sharesThread: local.reason } : status
    },
    statistics: () => ask("statistics", [], null),
    // Before the first question there is nothing to be behind.
    reportChanges(paths) {
      local?.service.reportChanges(paths)
      thread?.tell({ type: "changes", paths })
    },
    watch() {
      isWatching = true
      local?.service.watch()
      thread?.tell({ type: "watch" })
    },
    isBusy: () => starting !== null || (thread?.isBusy() ?? local?.service.isBusy() ?? false),
    async close() {
      if (!isClosed) {
        isClosed = true
        closing = thread?.close() ?? local?.service.close() ?? closing
        thread = null
      }
      // One that is still starting is closed as soon as it has.
      await starting?.catch(() => undefined)
      await closing
    },
  }
}
