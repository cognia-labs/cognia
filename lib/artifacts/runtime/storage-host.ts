/**
 * The parent's end of a scripted Artifact frame's storage (ADR-0261 §4).
 *
 * `attachArtifactStorage` opens a `MessageChannel`, hands the frame one end
 * together with the data it starts from (`artifact-storage-init`), and answers
 * the frame's requests on the other end from a backend. The chat and dock
 * preview use the in-memory backend below; an installed Artifact App's shell
 * uses one that reaches the account database through the host.
 *
 * Requests from the frame are untrusted: each is parsed with the protocol's
 * strict parser and answered in arrival order, one at a time, so writes land
 * in the order the frame made them. A backend that throws, or does not answer
 * within the protocol's deadline, answers `timeout`: the frame learns the
 * outcome is unknown and reads the key back, and the queue moves on instead of
 * stalling behind it.
 */
import {
  STORAGE_LIMITS,
  checkStorageWrite,
  parseStorageRequest,
  requestIdOf,
  storageError,
  storageTotalBytes,
  type StorageEntry,
  type StorageJson,
  type StorageRequest,
  type StorageResponse,
} from "./storage-protocol"
import type { ArtifactStorageInitMessage } from "./artifact-storage-shim"

/** Where a frame's storage requests are answered. */
export interface ArtifactStorageBackend {
  handle(request: StorageRequest): Promise<StorageResponse>
}

export interface AttachedArtifactStorage {
  /** Close the port; requests still queued are dropped. */
  dispose(): void
}

export interface AttachArtifactStorageOptions {
  /** How long one request may take before it is answered `timeout`. */
  timeoutMs?: number
  /** Test seam. */
  channel?: MessageChannel
}

/** Where the init message goes: the frame's window, or a test's stand-in. */
export interface ArtifactStorageTarget {
  postMessage(message: unknown, targetOrigin: string, transfer: Transferable[]): void
}

/**
 * Hand `target` its storage. Call after the frame's shell reported ready and
 * before any artifact code is pushed, so the code finds storage installed.
 */
export function attachArtifactStorage(
  target: ArtifactStorageTarget,
  entries: readonly StorageEntry[],
  backend: ArtifactStorageBackend,
  options: AttachArtifactStorageOptions = {}
): AttachedArtifactStorage {
  const channel = options.channel ?? new MessageChannel()
  const timeoutMs = options.timeoutMs ?? STORAGE_LIMITS.timeoutMs
  const port = channel.port1
  let disposed = false
  let queued = 0
  let chain: Promise<void> = Promise.resolve()

  const reply = (response: StorageResponse) => {
    if (disposed) return
    try {
      port.postMessage(response)
    } catch {
      // The frame went away with its port.
    }
  }

  const answer = async (raw: unknown) => {
    const request = parseStorageRequest(raw)
    if (!request) {
      const requestId = requestIdOf(raw)
      if (requestId) reply(storageError(requestId, "invalid_request"))
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<StorageResponse>((resolve) => {
      timer = setTimeout(() => resolve(storageError(request.requestId, "timeout")), timeoutMs)
    })
    try {
      reply(await Promise.race([backend.handle(request), deadline]))
    } catch {
      reply(storageError(request.requestId, "timeout"))
    } finally {
      clearTimeout(timer)
    }
  }

  port.onmessage = (event: MessageEvent) => {
    if (disposed) return
    if (queued >= STORAGE_LIMITS.maxInFlight) {
      const requestId = requestIdOf(event.data)
      if (requestId) reply(storageError(requestId, "invalid_request"))
      return
    }
    queued += 1
    chain = chain
      .then(() => answer(event.data))
      .finally(() => {
        queued -= 1
      })
  }
  port.start()

  const init: ArtifactStorageInitMessage = {
    type: "artifact-storage-init",
    entries: entries.map(([key, value]) => [key, value] as const) as StorageEntry[],
  }
  target.postMessage(init, "*", [channel.port2])

  return {
    dispose() {
      if (disposed) return
      disposed = true
      try {
        port.close()
      } catch {
        // Already closed.
      }
    },
  }
}

/** A backend held in memory, for previews and trial runs. */
export interface MemoryArtifactStorageBackend extends ArtifactStorageBackend {
  /** The current entries, as the frame should start from them. */
  snapshot(): StorageEntry[]
}

/**
 * In-memory storage with the same limits as the real thing. `seed` is copied,
 * so a trial run on a copy of an app's data never writes back.
 */
export function createMemoryArtifactStorage(
  seed: readonly StorageEntry[] = []
): MemoryArtifactStorageBackend {
  const values = new Map<string, StorageJson>(seed.map(([key, value]) => [key, clone(value)]))
  let total = storageTotalBytes(values.entries())
  return {
    snapshot: () => [...values.entries()].map(([key, value]) => [key, clone(value)] as const),
    async handle(request) {
      const { requestId } = request
      switch (request.method) {
        case "storage.get": {
          const value = values.get(request.params.key)
          return {
            requestId,
            ok: true,
            result: {
              exists: value !== undefined,
              value: value === undefined ? null : clone(value),
            },
          }
        }
        case "storage.set": {
          const { key, value } = request.params
          const previous = values.get(key)
          const error = checkStorageWrite(key, value, total, previous)
          if (error) return storageError(requestId, error)
          total = total - entryCost(key, previous) + entryCost(key, value)
          values.set(key, clone(value))
          return { requestId, ok: true, result: null }
        }
        case "storage.delete": {
          const { key } = request.params
          total -= entryCost(key, values.get(key))
          values.delete(key)
          return { requestId, ok: true, result: null }
        }
      }
    },
  }
}

function entryCost(key: string, value: StorageJson | undefined): number {
  return value === undefined ? 0 : storageTotalBytes([[key, value]])
}

function clone(value: StorageJson): StorageJson {
  return value === null || typeof value !== "object" ? value : structuredClone(value)
}
