/**
 * @jest-environment jsdom
 */
import { argon2id } from "@noble/hashes/argon2.js"

import { ARGON2_WORKER_LIMIT_MS, deriveArgon2id, type Argon2WorkerRequest } from "./argon2id"

const PARAMETERS = { memoryKiB: 32, timeCost: 2, parallelism: 1 }
const SALT = new Uint8Array(16).fill(7)
const secretBytes = () => new TextEncoder().encode("correct horse")
const EXPECTED = Array.from(
  argon2id(secretBytes(), SALT, { t: 2, m: 32, p: 1, version: 0x13, dkLen: 32 })
)

const savedWorker = globalThis.Worker
afterEach(() => {
  globalThis.Worker = savedWorker
  jest.useRealTimers()
})

/** A worker that answers a request with `answer`. */
function installWorker(answer: (worker: FakeWorker, request: Argon2WorkerRequest) => void) {
  const workers: FakeWorker[] = []
  globalThis.Worker = class extends FakeWorker {
    constructor() {
      super(answer)
      workers.push(this)
    }
  } as unknown as typeof Worker
  return workers
}

class FakeWorker {
  onmessage: ((event: { data: Uint8Array }) => void) | null = null
  onerror: ((event: { message: string }) => void) | null = null
  terminate = jest.fn()
  requests: Argon2WorkerRequest[] = []
  constructor(private readonly answer: (w: FakeWorker, request: Argon2WorkerRequest) => void) {}
  postMessage(request: Argon2WorkerRequest) {
    this.requests.push(request)
    queueMicrotask(() => this.answer(this, request))
  }
}

it("derives here where there is no worker", async () => {
  expect(globalThis.Worker).toBeUndefined()
  expect(Array.from(await deriveArgon2id(secretBytes(), SALT, PARAMETERS))).toEqual(EXPECTED)
})

it("takes the worker's answer and lets the worker go", async () => {
  const workers = installWorker((worker, { secret, salt, options }) =>
    worker.onmessage!({ data: argon2id(secret, salt, options) })
  )
  expect(Array.from(await deriveArgon2id(secretBytes(), SALT, PARAMETERS))).toEqual(EXPECTED)
  expect(workers).toHaveLength(1)
  expect(workers[0].terminate).toHaveBeenCalledTimes(1)
  // The cost is the record's own: the worker must not pick another.
  expect(workers[0].requests[0].options).toMatchObject({ t: 2, m: 32, p: 1, dkLen: 32 })
})

it("derives here when the worker cannot be loaded", async () => {
  const workers = installWorker((worker) => worker.onerror!({ message: "blocked" }))
  expect(Array.from(await deriveArgon2id(secretBytes(), SALT, PARAMETERS))).toEqual(EXPECTED)
  expect(workers[0].terminate).toHaveBeenCalledTimes(1)
})

it("derives here when a worker cannot even be created", async () => {
  globalThis.Worker = class {
    constructor() {
      throw new Error("refused by the content security policy")
    }
  } as unknown as typeof Worker
  expect(Array.from(await deriveArgon2id(secretBytes(), SALT, PARAMETERS))).toEqual(EXPECTED)
})

it("does not wait for ever for a worker that never answers", async () => {
  jest.useFakeTimers()
  const workers = installWorker(() => undefined)
  const derived = deriveArgon2id(secretBytes(), SALT, PARAMETERS)
  await jest.advanceTimersByTimeAsync(ARGON2_WORKER_LIMIT_MS)
  expect(Array.from(await derived)).toEqual(EXPECTED)
  expect(workers[0].terminate).toHaveBeenCalledTimes(1)
})
