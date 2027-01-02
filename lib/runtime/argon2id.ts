import { argon2idAsync } from "@noble/hashes/argon2.js"

export interface Argon2Parameters {
  memoryKiB: number
  timeCost: number
  parallelism: number
}

/**
 * How long a worker may take before the derivation runs here instead. A webview
 * that neither runs the worker nor reports its failure must not keep an account
 * locked. A slow phone answers well within this.
 */
export const ARGON2_WORKER_LIMIT_MS = 5_000

/**
 * Derive 32 bytes with Argon2id, in a worker where there is one.
 *
 * The work is meant to be slow: about 100 ms on a fast desktop, several times
 * that on a phone. On the page's own thread it took that time from everything
 * else a start has to load. Both places run the same code.
 */
export async function deriveArgon2id(
  secret: Uint8Array,
  salt: Uint8Array,
  parameters: Argon2Parameters
): Promise<Uint8Array> {
  const options: Argon2Options = {
    t: parameters.timeCost,
    m: parameters.memoryKiB,
    p: parameters.parallelism,
    version: 0x13,
    dkLen: 32,
    maxmem: parameters.memoryKiB * 1024 + 1024 * 1024,
  }
  if (typeof window !== "undefined" && typeof Worker !== "undefined") {
    try {
      return await deriveInWorker({ secret, salt, options })
    } catch {
      // Derived here instead. Parameters Argon2 refuses fail again below, with its own message.
    }
  }
  return argon2idAsync(secret, salt, { ...options, asyncTick: 8 })
}

export type Argon2Options = Parameters<typeof argon2idAsync>[2]

export interface Argon2WorkerRequest {
  secret: Uint8Array
  salt: Uint8Array
  options: Argon2Options
}

/** One worker per derivation: its memory, and whatever it knew, go with it. */
function deriveInWorker(request: Argon2WorkerRequest): Promise<Uint8Array> {
  const worker = new Worker(new URL("./argon2id-worker.ts", import.meta.url), { type: "module" })
  let limit: ReturnType<typeof setTimeout> | undefined
  return new Promise<Uint8Array>((resolve, reject) => {
    limit = setTimeout(
      () => reject(new Error("The key derivation worker did not answer")),
      ARGON2_WORKER_LIMIT_MS
    )
    worker.onmessage = (event: MessageEvent<Uint8Array>) => resolve(event.data)
    worker.onerror = (event) => reject(new Error(event.message))
    worker.postMessage(request)
  }).finally(() => {
    clearTimeout(limit)
    worker.terminate()
  })
}
