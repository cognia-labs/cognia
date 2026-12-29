// The code index writer's thread (see index-writer.ts).
//
// This module is both halves. Loaded in a worker started with the writer's
// role, it runs one writer and answers its port; imported anywhere else, its
// top level does nothing and `spawnIndexWriterWorker` starts that worker.
//
// `writerWorkerEntry` (`resources.ts`) says what the worker loads: this module
// from source, the staged `worker.mjs` in a bundle, the embedded entrypoint in
// a compiled Bun executable (`scripts/build/build-cli-bun.mjs`).

import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads"

import { createIndexWriter } from "./index-writer.ts"
import type { ExtractionEvent, IndexWriter, WriterFiles, WriterSyncReport } from "./index-writer.ts"
import { writerWorkerEntry } from "./resources.ts"
import { CodeGraphUnavailableError } from "./store.ts"
import type { CodeGraphUnavailableReason } from "./store.ts"

const ROLE = "cognia-code-index-writer"

/** What a writer thread is started with. */
export interface WriterWorkerData {
  role: typeof ROLE
  root: string
  dbPath: string
  extractionWorkers?: 0 | 2
  fileOrder?: "lexical"
}

type Request = { type: "sync"; id: number; files: WriterFiles } | { type: "dispose" }

/** A failure, as it crosses the thread boundary. */
interface WireError {
  message: string
  unavailable?: CodeGraphUnavailableReason
  unavailableMessage?: string
}

type Reply =
  | { type: "ready" }
  | { type: "synced"; id: number; report: WriterSyncReport }
  | { type: "failed"; id: number; error: WireError }
  | { type: "extraction"; event: ExtractionEvent }

function toWire(error: unknown): WireError {
  if (error instanceof CodeGraphUnavailableError)
    return { message: error.message, unavailable: error.reason, unavailableMessage: error.message }
  return { message: error instanceof Error ? error.message : String(error) }
}

function fromWire(error: WireError): Error {
  if (error.unavailable) {
    const restored = new CodeGraphUnavailableError(error.unavailable, "")
    // The message carries the original detail; the reason drives behaviour.
    Object.defineProperty(restored, "message", { value: error.unavailableMessage ?? error.message })
    return restored
  }
  return new Error(error.message)
}

// ---- the worker half ----

if (!isMainThread && parentPort && (workerData as WriterWorkerData | null)?.role === ROLE) {
  const port = parentPort
  const data = workerData as WriterWorkerData
  const send = (reply: Reply) => port.postMessage(reply)
  const writer = createIndexWriter({
    root: data.root,
    dbPath: data.dbPath,
    ...(data.extractionWorkers !== undefined ? { extractionWorkers: data.extractionWorkers } : {}),
    ...(data.fileOrder ? { fileOrder: data.fileOrder } : {}),
    onExtraction: (event) => send({ type: "extraction", event }),
  })
  port.on("message", (request: Request) => {
    if (request.type === "dispose") {
      writer.dispose()
      port.close()
      return
    }
    writer.sync(request.files).then(
      (report) => send({ type: "synced", id: request.id, report }),
      (error: unknown) => send({ type: "failed", id: request.id, error: toWire(error) })
    )
  })
  send({ type: "ready" })
}

// ---- the spawning half ----

export interface WriterWorkerOptions {
  root: string
  dbPath: string
  extractionWorkers?: 0 | 2
  fileOrder?: "lexical"
  onExtraction?: (event: ExtractionEvent) => void
}

/** The worker this module runs as, on every host (see the header). */
function defaultWorkerFactory(data: WriterWorkerData): Worker {
  return new Worker(writerWorkerEntry(import.meta.url), {
    workerData: data,
    // Inheriting --eval/--test/preloads could start a host inside the worker.
    execArgv: [],
    name: "cognia-code-index-writer",
  })
}

let workerFactory = defaultWorkerFactory

/** Replace how the writer's thread starts (tests only); returns the previous factory. */
export function setWriterWorkerFactory(
  factory: (data: WriterWorkerData) => Worker
): (data: WriterWorkerData) => Worker {
  const previous = workerFactory
  workerFactory = factory
  return previous
}

/**
 * Start a writer on its own thread. Resolves once the thread runs; rejects
 * when it cannot start, so the caller can write in-thread instead. A thread
 * that dies later fails its pending syncs and every later one.
 */
export function spawnIndexWriterWorker(opts: WriterWorkerOptions): Promise<IndexWriter> {
  const data: WriterWorkerData = {
    role: ROLE,
    root: opts.root,
    dbPath: opts.dbPath,
    ...(opts.extractionWorkers !== undefined ? { extractionWorkers: opts.extractionWorkers } : {}),
    ...(opts.fileOrder ? { fileOrder: opts.fileOrder } : {}),
  }
  return new Promise((resolveStart, rejectStart) => {
    let worker: Worker
    try {
      worker = workerFactory(data)
    } catch (error) {
      rejectStart(error)
      return
    }
    let started = false
    let dead: Error | null = null
    let nextId = 0
    let disposed = false
    const pending = new Map<
      number,
      { resolve: (report: WriterSyncReport) => void; reject: (error: Error) => void }
    >()

    const die = (error: Error) => {
      if (dead) return
      dead = error
      for (const job of pending.values()) job.reject(error)
      pending.clear()
      if (!started) rejectStart(error)
    }
    // An idle writer never keeps the process alive; a sync in flight does.
    const settleRef = () => (pending.size > 0 ? worker.ref() : worker.unref())

    worker.on("error", (error) => die(error instanceof Error ? error : new Error(String(error))))
    worker.on("exit", (code) => {
      if (!disposed) die(new Error(`code index writer thread exited (${code})`))
    })
    worker.on("message", (reply: Reply) => {
      if (reply.type === "ready") {
        started = true
        settleRef()
        resolveStart(writer)
        return
      }
      if (reply.type === "extraction") {
        try {
          opts.onExtraction?.(reply.event)
        } catch {
          /* Diagnostics cannot affect indexing. */
        }
        return
      }
      const job = pending.get(reply.id)
      if (!job) return
      pending.delete(reply.id)
      settleRef()
      if (reply.type === "synced") job.resolve(reply.report)
      else job.reject(fromWire(reply.error))
    })

    const writer: IndexWriter = {
      sync(files) {
        if (disposed) return Promise.reject(new Error("code graph index is disposed"))
        if (dead) return Promise.reject(dead)
        const id = ++nextId
        return new Promise<WriterSyncReport>((resolve, reject) => {
          pending.set(id, { resolve, reject })
          settleRef()
          try {
            worker.postMessage({ type: "sync", id, files } satisfies Request)
          } catch (error) {
            pending.delete(id)
            settleRef()
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        })
      },
      dispose() {
        if (disposed) return
        disposed = true
        const error = new Error("code graph index is disposed")
        for (const job of pending.values()) job.reject(error)
        pending.clear()
        try {
          // The writer releases its lease and closes its store, then exits.
          worker.postMessage({ type: "dispose" } satisfies Request)
        } catch {
          /* already gone */
        }
        worker.unref()
        // A writer stuck in a long commit still ends when the process does.
        setTimeout(() => void worker.terminate(), 5_000).unref()
      },
    }
  })
}
