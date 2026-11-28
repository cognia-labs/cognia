import { attachArtifactStorage, createMemoryArtifactStorage } from "./storage-host"
import {
  STORAGE_LIMITS,
  type StorageEntry,
  type StorageRequest,
  type StorageResponse,
} from "./storage-protocol"

/** A frame stand-in: records what the host posted and keeps the port it got. */
function fakeFrame() {
  const posted: Array<{ message: unknown; transfer: Transferable[] }> = []
  return {
    posted,
    postMessage: (message: unknown, _origin: string, transfer: Transferable[] = []) => {
      posted.push({ message, transfer })
    },
    port: () => posted[0]?.transfer[0] as MessagePort,
  }
}

/** Send one request over `port` and resolve with the answer to it. */
function ask(port: MessagePort, request: unknown): Promise<StorageResponse> {
  return new Promise((resolve) => {
    const id = (request as { requestId?: string }).requestId
    const listener = (event: MessageEvent) => {
      if ((event.data as StorageResponse).requestId !== id) return
      port.removeEventListener("message", listener)
      resolve(event.data as StorageResponse)
    }
    port.addEventListener("message", listener)
    port.start()
    port.postMessage(request)
  })
}

describe("createMemoryArtifactStorage", () => {
  it("gets, sets and deletes with the protocol's answers", async () => {
    const store = createMemoryArtifactStorage()
    const set: StorageRequest = {
      requestId: "s1",
      method: "storage.set",
      params: { key: "todos", value: ["a"] },
    }
    await expect(store.handle(set)).resolves.toEqual({ requestId: "s1", ok: true, result: null })
    await expect(
      store.handle({ requestId: "g1", method: "storage.get", params: { key: "todos" } })
    ).resolves.toEqual({ requestId: "g1", ok: true, result: { exists: true, value: ["a"] } })
    await store.handle({ requestId: "d1", method: "storage.delete", params: { key: "todos" } })
    await expect(
      store.handle({ requestId: "g2", method: "storage.get", params: { key: "todos" } })
    ).resolves.toEqual({ requestId: "g2", ok: true, result: { exists: false, value: null } })
  })

  it("copies its seed, so a trial run never writes back", async () => {
    const seed: StorageEntry[] = [["todos", { items: ["a"] }]]
    const store = createMemoryArtifactStorage(seed)
    await store.handle({
      requestId: "s1",
      method: "storage.set",
      params: { key: "todos", value: { items: ["a", "b"] } },
    })
    expect(seed[0][1]).toEqual({ items: ["a"] })
    expect(store.snapshot()).toEqual([["todos", { items: ["a", "b"] }]])
  })

  it("enforces the total quota", async () => {
    const big = "x".repeat(STORAGE_LIMITS.valueBytes - 16)
    const store = createMemoryArtifactStorage()
    let refused: StorageResponse | null = null
    for (let i = 0; i < 20 && !refused; i += 1) {
      const answer = await store.handle({
        requestId: `s${i}`,
        method: "storage.set",
        params: { key: `k${i}`, value: big },
      })
      if (!answer.ok) refused = answer
    }
    expect(refused).toMatchObject({ ok: false, error: { code: "quota_exceeded" } })
  })
})

describe("attachArtifactStorage", () => {
  it("hands the frame its entries and a port in one init message", () => {
    const frame = fakeFrame()
    const attached = attachArtifactStorage(frame, [["k", 1]], createMemoryArtifactStorage())
    expect(frame.posted).toHaveLength(1)
    expect(frame.posted[0].message).toEqual({ type: "artifact-storage-init", entries: [["k", 1]] })
    expect(frame.posted[0].transfer[0]).toBeInstanceOf(MessagePort)
    attached.dispose()
    frame.port().close()
  })

  it("answers requests from the backend, in the order they arrived", async () => {
    const frame = fakeFrame()
    const order: string[] = []
    const store = createMemoryArtifactStorage()
    const attached = attachArtifactStorage(frame, [], {
      async handle(request) {
        order.push(request.requestId)
        // The first request answers slowest; it must still be applied first.
        if (request.requestId === "a") await new Promise((resolve) => setTimeout(resolve, 20))
        return store.handle(request)
      },
    })
    const port = frame.port()
    const [a, b] = await Promise.all([
      ask(port, { requestId: "a", method: "storage.set", params: { key: "k", value: 1 } }),
      ask(port, { requestId: "b", method: "storage.set", params: { key: "k", value: 2 } }),
    ])
    expect(order).toEqual(["a", "b"])
    expect(a.ok && b.ok).toBe(true)
    expect(store.snapshot()).toEqual([["k", 2]])
    attached.dispose()
    port.close()
  })

  it("answers a malformed request invalid_request and a throwing backend timeout", async () => {
    const frame = fakeFrame()
    const attached = attachArtifactStorage(frame, [], {
      handle: () => Promise.reject(new Error("transport down")),
    })
    const port = frame.port()
    await expect(
      ask(port, { requestId: "bad", method: "storage.get", params: { key: "" } })
    ).resolves.toEqual({ requestId: "bad", ok: false, error: { code: "invalid_request" } })
    await expect(
      ask(port, { requestId: "t", method: "storage.get", params: { key: "k" } })
    ).resolves.toEqual({ requestId: "t", ok: false, error: { code: "timeout" } })
    attached.dispose()
    port.close()
  })

  it("refuses requests past the in-flight limit", async () => {
    const frame = fakeFrame()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const store = createMemoryArtifactStorage()
    const attached = attachArtifactStorage(frame, [], {
      async handle(request) {
        await gate
        return store.handle(request)
      },
    })
    const port = frame.port()
    const answers = Array.from({ length: STORAGE_LIMITS.maxInFlight + 1 }, (_, i) =>
      ask(port, { requestId: `r${i}`, method: "storage.get", params: { key: "k" } })
    )
    const overflow = await answers[STORAGE_LIMITS.maxInFlight]
    expect(overflow).toEqual({
      requestId: `r${STORAGE_LIMITS.maxInFlight}`,
      ok: false,
      error: { code: "invalid_request" },
    })
    release()
    const rest = await Promise.all(answers.slice(0, STORAGE_LIMITS.maxInFlight))
    expect(rest.every((answer) => answer.ok)).toBe(true)
    attached.dispose()
    port.close()
  })
})
