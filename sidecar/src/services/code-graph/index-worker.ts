// An index in a thread of its own.
//
// Building, committing and answering all wait for the disk, and SQLite makes the
// thread it runs on wait along. In here that thread is the index's; the one that
// serves agent sessions only sends questions and hears answers.
//
// This module is both halves. Loaded in a worker started with its role, it runs one
// index service and answers its port; imported anywhere else, its top level does
// nothing and `createThreadedIndex` starts that worker with the first question.
//
// `indexWorkerEntry` (`resources.ts`) says what the worker loads: this module from
// source, the staged `worker.mjs` in a bundle, the embedded entrypoint in a
// compiled Bun executable (`scripts/build/build-cli-bun.mjs`).

import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads"

import { createIndexService } from "./index-service.ts"
import type { IndexService, IndexServiceOptions, QueryOptions } from "./index-service.ts"
import { indexWorkerEntry } from "./resources.ts"
import { CodeGraphUnavailableError, type CodeGraphUnavailableReason } from "./store.ts"

const ROLE = "cognia-code-index"

/** What can cross to the thread. */
type ThreadOptions = Pick<
  IndexServiceOptions,
  "root" | "dbPath" | "watch" | "extractionWorkers" | "onExtraction"
>

/** What an index's thread is started with. */
export interface IndexWorkerData {
  role: typeof ROLE
  options: Omit<ThreadOptions, "onExtraction">
}

/** The questions, as `IndexService` answers them. */
type Method = "refresh" | "search" | "inspect" | "traverse" | "files" | "status" | "statistics"

type Request =
  /** `options` go last, without their signal. */
  | { type: "ask"; id: number; method: Method; args: unknown[]; options: object | null }
  | { type: "abort"; id: number }
  | { type: "changes"; paths: readonly string[] }
  | { type: "watch" }
  | { type: "dispose" }

/** A failure, as it crosses the thread boundary. */
interface WireError {
  message: string
  unavailable?: CodeGraphUnavailableReason
}

type Reply =
  | { type: "ready" }
  | { type: "answer"; id: number; value: unknown }
  | { type: "failed"; id: number; error: WireError }
  | { type: "busy"; isBusy: boolean }
  | { type: "extraction"; event: Parameters<NonNullable<ThreadOptions["onExtraction"]>>[0] }

const toWire = (error: unknown): WireError => ({
  message: error instanceof Error ? error.message : String(error),
  ...(error instanceof CodeGraphUnavailableError ? { unavailable: error.reason } : {}),
})

function fromWire({ message, unavailable }: WireError): Error {
  if (!unavailable) return new Error(message)
  const error = new CodeGraphUnavailableError(unavailable, "")
  // With the detail of the other side; the reason drives behaviour.
  Object.defineProperty(error, "message", { value: message })
  return error
}

const CLOSED = "code index is closed"

// ---- in the thread ----

if (!isMainThread && parentPort && (workerData as IndexWorkerData | null)?.role === ROLE) {
  const port = parentPort
  const send = (reply: Reply) => port.postMessage(reply)
  const service = createIndexService({
    ...(workerData as IndexWorkerData).options,
    onBusy: (isBusy) => send({ type: "busy", isBusy }),
    onExtraction: (event) => send({ type: "extraction", event }),
  })
  const asked = new Map<number, AbortController>()
  const answer = async ({ id, method, args, options }: Request & { type: "ask" }) => {
    const abort = new AbortController()
    asked.set(id, abort)
    try {
      const ask = service[method] as (...args: unknown[]) => Promise<unknown>
      const value = await ask(...args, ...(options ? [{ ...options, signal: abort.signal }] : []))
      send({ type: "answer", id, value })
    } catch (error) {
      send({ type: "failed", id, error: toWire(error) })
    } finally {
      asked.delete(id)
    }
  }
  port.on("message", (request: Request) => {
    if (request.type === "ask") void answer(request)
    else if (request.type === "abort") asked.get(request.id)?.abort()
    else if (request.type === "changes") service.reportChanges(request.paths)
    else if (request.type === "watch") service.watch()
    else {
      service.dispose()
      port.close()
    }
  })
  send({ type: "ready" })
}

// ---- on the asking side ----

/** The worker this module runs as, on every host (see the header). */
function defaultWorkerFactory(data: IndexWorkerData): Worker {
  return new Worker(indexWorkerEntry(import.meta.url), {
    workerData: data,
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
  close(): void
}

/** Start the thread. Rejects when it cannot run, so that the caller can do without. */
function startThread(options: ThreadOptions): Promise<Thread> {
  const { onExtraction, ...crossing } = options
  return new Promise((resolveStart, rejectStart) => {
    const worker = workerFactory({ role: ROLE, options: crossing })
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
    worker.on("exit", (code) => die(new Error(`the code index's thread ended (${code})`)))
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
        case "extraction":
          try {
            onExtraction?.(reply.event)
          } catch {
            /* Diagnostics cannot affect indexing. */
          }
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
        thread.tell({ type: "dispose" })
        die(new Error(CLOSED))
        worker.unref()
        // One stuck in a long commit still ends when the process does.
        setTimeout(() => void worker.terminate(), 5_000).unref()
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
export function createThreadedIndex(opts: ThreadedIndexOptions): IndexService {
  const { onThread, ...options } = opts
  let isClosed = false
  let isWatching = options.watch === true
  let thread: Thread | null = null
  let starting: Promise<Thread | IndexService> | null = null
  /** The index in this thread, and why it is here. */
  let local: { service: IndexService; reason: string } | null = null

  async function start(): Promise<Thread | IndexService> {
    try {
      const started = await startThread({ ...options, watch: isWatching })
      if (isClosed) {
        started.close()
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
      const status = await ask<Awaited<ReturnType<IndexService["status"]>>>("status", [], null)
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
    dispose() {
      if (isClosed) return
      isClosed = true
      thread?.close()
      thread = null
      local?.service.dispose()
    },
  }
}
