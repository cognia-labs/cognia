// The index's thread: one index service that answers its port.
//
// Building, committing and answering all wait for the disk, and SQLite makes the
// thread it runs on wait along. Here that is this one; the thread of the host only
// sends questions and hears answers (`threaded-index.ts`).

import { isMainThread, parentPort, workerData } from "node:worker_threads"

import { createIndexService } from "./index-service.ts"
import { ROLE, toWire, type IndexWorkerData, type Reply, type Request } from "./protocol.ts"

if (!isMainThread && parentPort && (workerData as IndexWorkerData | null)?.role === ROLE) {
  const port = parentPort
  const send = (reply: Reply) => port.postMessage(reply)
  const service = createIndexService({
    ...(workerData as IndexWorkerData).options,
    onBusy: (isBusy) => send({ type: "busy", isBusy }),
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
      void service.close()
      port.close()
    }
  })
  send({ type: "ready" })
}
