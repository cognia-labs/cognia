import {
  parseShareLocation,
  decryptEnvelope,
  loadShare,
  openShare,
  type ShareLoadState,
} from "./load"
import { encryptSharePayload } from "./crypto"
import { generateShareKey, encodeShareKey } from "./keys"
import type { SharePayload } from "./types"

const PAYLOAD: SharePayload = {
  kind: "chat-md",
  mime: "text/markdown",
  data: "# hello",
  encoding: "utf8",
  title: "Greeting",
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

describe("parseShareLocation", () => {
  it("extracts code from ?c= and key from #k=", () => {
    expect(parseShareLocation("?c=AbC123", "#k=deadbeef")).toEqual({
      code: "AbC123",
      key: "deadbeef",
    })
  })

  it("tolerates a missing leading ? / #", () => {
    expect(parseShareLocation("c=XyZ", "k=key")).toEqual({ code: "XyZ", key: "key" })
  })

  it("returns null when the code is missing", () => {
    expect(parseShareLocation("", "#k=key")).toBeNull()
  })

  it("returns null when the key is missing", () => {
    expect(parseShareLocation("?c=AbC123", "")).toBeNull()
  })
})

describe("legacy share reads", () => {
  it("accepts a code with a 32-byte key and consumes its envelope exactly once", async () => {
    const key = generateShareKey()
    const envelope = await encryptSharePayload(PAYLOAD, key)
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse({ passphrase: false, burnAfterRead: false }))
      .mockResolvedValueOnce(jsonResponse({ envelope }))
    await expect(
      loadShare("https://x", "?c=code", "#k=" + encodeShareKey(key), fetchImpl)
    ).resolves.toEqual({ status: "ready", payload: PAYLOAD })
    expect(fetchImpl).toHaveBeenCalledWith("https://x/v1/share/code", { cache: "no-store" })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["", "", "not-a-link"],
    ["?c=AbC123", "#k=not-a-valid-key", "invalid-key"],
  ])("rejects %s %s before a network call", async (search, hash, reason) => {
    const fetchImpl = jest.fn()
    await expect(loadShare("https://x", search, hash, fetchImpl)).resolves.toEqual({
      status: "error",
      reason,
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each([
    [404, { status: "unavailable" }],
    [500, { status: "error", reason: "network" }],
  ] as const)("does not retry on %d", async (status, expected) => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(jsonResponse({}, status))
    await expect(
      openShare(
        { baseUrl: "https://x", code: "code", key: encodeShareKey(generateShareKey()) },
        undefined,
        fetchImpl
      )
    ).resolves.toEqual(expected)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe("decryptEnvelope", () => {
  it("decrypts a valid envelope to a ready payload", async () => {
    const key = generateShareKey()
    const envelope = await encryptSharePayload(PAYLOAD, key)
    const state = await decryptEnvelope(envelope, encodeShareKey(key))
    expect(state).toEqual({ status: "ready", payload: PAYLOAD })
  })

  it("asks for a passphrase on a protected envelope when none is given", async () => {
    const key = generateShareKey()
    const envelope = await encryptSharePayload(PAYLOAD, key, "secret")
    const state = await decryptEnvelope(envelope, encodeShareKey(key))
    expect(state.status).toBe("passphrase")
    expect((state as Extract<ShareLoadState, { status: "passphrase" }>).wrong).toBeUndefined()
  })

  it("flags a wrong passphrase", async () => {
    const key = generateShareKey()
    const envelope = await encryptSharePayload(PAYLOAD, key, "secret")
    const state = await decryptEnvelope(envelope, encodeShareKey(key), "nope")
    expect(state).toMatchObject({ status: "passphrase", wrong: true })
  })

  it("reports an invalid-key error on a wrong key", async () => {
    const key = generateShareKey()
    const envelope = await encryptSharePayload(PAYLOAD, key)
    const state = await decryptEnvelope(envelope, encodeShareKey(generateShareKey()))
    expect(state).toEqual({ status: "error", reason: "invalid-key" })
  })
})

describe("loadShare", () => {
  it("parses, fetches and decrypts end-to-end", async () => {
    const key = generateShareKey()
    const envelope = await encryptSharePayload(PAYLOAD, key)
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse({ passphrase: false, burnAfterRead: false }))
      .mockResolvedValueOnce(jsonResponse({ envelope }))
    const state = await loadShare("https://x", "?c=code", `#k=${encodeShareKey(key)}`, fetchImpl)
    expect(state).toEqual({ status: "ready", payload: PAYLOAD })
  })

  it("errors with not-a-link on a malformed location", async () => {
    const state = await loadShare("https://x", "", "", jest.fn())
    expect(state).toEqual({ status: "error", reason: "not-a-link" })
  })

  it("errors with network when the fetch throws", async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error("boom"))
    const state = await loadShare(
      "https://x",
      "?c=code",
      `#k=${encodeShareKey(generateShareKey())}`,
      fetchImpl
    )
    expect(state).toEqual({ status: "error", reason: "network" })
  })

  it("returns unavailable on a 404", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ error: "not found" }, 404))
    const state = await loadShare(
      "https://x",
      "?c=code",
      `#k=${encodeShareKey(generateShareKey())}`,
      fetchImpl
    )
    expect(state).toEqual({ status: "unavailable" })
  })
})

describe("protected and limited-view loading", () => {
  it("does not spend a protected burn share until a passphrase is submitted, and retries locally", async () => {
    const key = generateShareKey()
    const envelope = await encryptSharePayload(PAYLOAD, key, "secret")
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse({ passphrase: true, burnAfterRead: true, maxViews: 1 }))
      .mockResolvedValueOnce(jsonResponse({ envelope }))
    const state = await loadShare("https://x", "?c=code", `#k=${encodeShareKey(key)}`, fetchImpl)
    expect(state).toMatchObject({ status: "passphrase-pending", burnAfterRead: true })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledWith("https://x/v1/share/code/metadata", {
      cache: "no-store",
    })
    if (state.status !== "passphrase-pending") throw new Error("expected gate")
    const wrong = await openShare(state.request, "wrong", fetchImpl)
    expect(wrong).toMatchObject({ status: "passphrase", wrong: true })
    if (wrong.status !== "passphrase") throw new Error("expected retry")
    expect(await decryptEnvelope(wrong.envelope, wrong.key, "secret")).toEqual({
      status: "ready",
      payload: PAYLOAD,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("requires an explicit open for an unprotected limited-view share", async () => {
    const key = generateShareKey()
    const envelope = await encryptSharePayload(PAYLOAD, key)
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse({ passphrase: false, burnAfterRead: false, maxViews: 2 }))
      .mockResolvedValueOnce(jsonResponse({ envelope }))
    const state = await loadShare("https://x", "?c=code", `#k=${encodeShareKey(key)}`, fetchImpl)
    expect(state.status).toBe("confirm")
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    if (state.status !== "confirm") throw new Error("expected gate")
    expect(await openShare(state.request, undefined, fetchImpl)).toEqual({
      status: "ready",
      payload: PAYLOAD,
    })
  })

  it("rejects an invalid key before any network read", async () => {
    const fetchImpl = jest.fn()
    expect(await loadShare("https://x", "?c=code", "#k=invalid", fetchImpl)).toEqual({
      status: "error",
      reason: "invalid-key",
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("never falls back to a consuming read when metadata is unavailable or malformed", async () => {
    const key = generateShareKey()
    for (const response of [jsonResponse({}, 500), jsonResponse({})]) {
      const fetchImpl = jest.fn().mockResolvedValueOnce(response)
      expect(
        await loadShare("https://x", "?c=code", `#k=${encodeShareKey(key)}`, fetchImpl)
      ).toEqual({ status: "error", reason: "network" })
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
  })
})

describe("file access (ADR-0222)", () => {
  const FILES: SharePayload = {
    kind: "file-bundle",
    mime: "application/json",
    data: "",
    encoding: "utf8",
    files: [
      {
        blobId: "AAECAwQFBgcICQoLDA0ODw",
        path: "/workspace/a.txt",
        name: "a.txt",
        mime: "text/plain",
        size: 1,
        sha256: "0".repeat(64),
        chunkSize: 4194304,
        chunkCount: 1,
        ivPrefix: "AAAAAAAAAAA=",
      },
    ],
  }

  it("hands the viewer the read ticket and the key material for a share with files", async () => {
    const key = generateShareKey()
    const envelope = await encryptSharePayload(FILES, key)
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse({ passphrase: false, burnAfterRead: false }))
      .mockResolvedValueOnce(
        jsonResponse({ envelope, readTicket: "123.sig", readTicketExpiresAt: 123 })
      )
    const state = await loadShare("https://x", "?c=code", `#k=${encodeShareKey(key)}`, fetchImpl)
    expect(state).toMatchObject({
      status: "ready",
      payload: FILES,
      files: {
        baseUrl: "https://x",
        code: "code",
        readTicket: "123.sig",
        readTicketExpiresAt: 123,
      },
    })
    if (state.status !== "ready") throw new Error("expected ready")
    expect(Array.from(state.files!.material)).toEqual(Array.from(key))
  })

  it("keeps the ticket through a wrong passphrase and returns passphrase-derived material", async () => {
    const key = generateShareKey()
    const envelope = await encryptSharePayload(FILES, key, "pw")
    const fetchImpl = jest.fn().mockResolvedValueOnce(jsonResponse({ envelope, readTicket: "t" }))
    const wrong = await openShare(
      { baseUrl: "https://x", code: "code", key: encodeShareKey(key) },
      "no",
      fetchImpl
    )
    expect(wrong).toMatchObject({ status: "passphrase", wrong: true, read: { readTicket: "t" } })
    if (wrong.status !== "passphrase") throw new Error("expected retry")
    const ready = await decryptEnvelope(wrong.envelope, wrong.key, "pw", wrong.read)
    expect(ready).toMatchObject({ status: "ready", files: { readTicket: "t", code: "code" } })
    if (ready.status !== "ready") throw new Error("expected ready")
    expect(ready.files!.material).toHaveLength(32)
    expect(Array.from(ready.files!.material)).not.toEqual(Array.from(key))
  })

  it("gives a share without files no file access, and tolerates a server without tickets", async () => {
    const key = generateShareKey()
    const plain = await encryptSharePayload(PAYLOAD, key)
    const withTicket = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse({ envelope: plain, readTicket: "t" }))
    expect(
      await openShare(
        { baseUrl: "https://x", code: "c", key: encodeShareKey(key) },
        undefined,
        withTicket
      )
    ).toEqual({ status: "ready", payload: PAYLOAD })

    const files = await encryptSharePayload(FILES, key)
    const noTicket = jest.fn().mockResolvedValueOnce(jsonResponse({ envelope: files }))
    const state = await openShare(
      { baseUrl: "https://x", code: "c", key: encodeShareKey(key) },
      undefined,
      noTicket
    )
    expect(state).toMatchObject({ status: "ready", files: { code: "c" } })
    if (state.status !== "ready") throw new Error("expected ready")
    expect(state.files).not.toHaveProperty("readTicket")
  })
})

describe("explicit share claims (S13)", () => {
  function advertised(now: number, options: { passphrase?: boolean; maxViews?: number } = {}) {
    const response = jsonResponse({ passphrase: false, burnAfterRead: false, ...options })
    response.headers.set("X-Share-Claim", "1")
    response.headers.set("X-Share-Time", String(now))
    return response
  }

  it.each(["lost headers", "lost body", "transient response"])(
    "replays the same claim after %s and keeps the key out of the request",
    async (failure) => {
      const key = generateShareKey()
      const encoded = encodeShareKey(key)
      const envelope = await encryptSharePayload(PAYLOAD, key)
      const fetchImpl = jest.fn().mockResolvedValueOnce(advertised(Date.now()))
      if (failure === "lost headers") fetchImpl.mockRejectedValueOnce(new TypeError("offline"))
      else if (failure === "lost body") fetchImpl.mockResolvedValueOnce(new Response("{"))
      else fetchImpl.mockResolvedValueOnce(jsonResponse({}, 503))
      fetchImpl.mockResolvedValueOnce(jsonResponse({ envelope }))
      const state = await loadShare("https://x", "?c=one", "#k=" + encoded, fetchImpl)
      expect(state).toEqual({ status: "ready", payload: PAYLOAD })
      expect(fetchImpl).toHaveBeenCalledTimes(3)
      const [url, init] = fetchImpl.mock.calls[1]
      expect(url).toBe("https://x/v1/share/one/claim")
      expect(init.method).toBe("POST")
      expect(init.redirect).toBe("error")
      expect(init.cache).toBe("no-store")
      const id = new Headers(init.headers).get("Idempotency-Key")
      expect(id).toMatch(/^[0-9a-f]{64}$/)
      expect(new Headers(fetchImpl.mock.calls[2][1].headers).get("Idempotency-Key")).toEqual(id)
      expect(fetchImpl.mock.calls[2][0]).toBe(url)
      expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain(encoded)
    }
  )

  it("uses server time at confirmation even when a reader waited before opening", async () => {
    const key = generateShareKey()
    const envelope = await encryptSharePayload(PAYLOAD, key)
    const serverNow = 1_700_000_000_000
    const localNow = serverNow + 300_000
    const clock = jest.spyOn(Date, "now").mockReturnValue(localNow)
    try {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(advertised(serverNow, { maxViews: 1 }))
        .mockResolvedValueOnce(jsonResponse({ envelope }))
      const state = await loadShare("https://x", "?c=one", "#k=" + encodeShareKey(key), fetchImpl)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      if (state.status !== "confirm") throw new Error("expected confirmation")
      clock.mockReturnValue(localNow + 120_000)
      expect(await openShare(state.request, undefined, fetchImpl)).toEqual({
        status: "ready",
        payload: PAYLOAD,
      })
      const keyHeader = new Headers(fetchImpl.mock.calls[1][1].headers).get("Idempotency-Key")!
      expect(Number.parseInt(keyHeader.slice(0, 16), 16)).toBe(serverNow + 120_000)
    } finally {
      clock.mockRestore()
    }
  })

  it("does not retry a failed legacy GET", async () => {
    const key = encodeShareKey(generateShareKey())
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse({ passphrase: false, burnAfterRead: false }))
      .mockRejectedValueOnce(new TypeError("response lost"))
    expect(await loadShare("https://x", "?c=old", "#k=" + key, fetchImpl)).toEqual({
      status: "error",
      reason: "network",
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls[1][0]).toBe("https://x/v1/share/old")
  })

  it("does not downgrade an advertised claim to GET on a 405", async () => {
    const key = encodeShareKey(generateShareKey())
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(advertised(Date.now()))
      .mockResolvedValueOnce(jsonResponse({}, 405))
    expect(await loadShare("https://x", "?c=one", "#k=" + key, fetchImpl)).toEqual({
      status: "error",
      reason: "network",
    })
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "https://x/v1/share/one/metadata",
      "https://x/v1/share/one/claim",
    ])
  })

  it("leaves a view unspent when the server clock is missing", async () => {
    const response = advertised(Date.now())
    response.headers.delete("X-Share-Time")
    const fetchImpl = jest.fn().mockResolvedValueOnce(response)
    const state = await loadShare(
      "https://x",
      "?c=one",
      "#k=" + encodeShareKey(generateShareKey()),
      fetchImpl
    )
    expect(state).toEqual({ status: "error", reason: "network" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("does not claim if the reader navigated away during metadata lookup", async () => {
    const controller = new AbortController()
    const fetchImpl = jest.fn().mockImplementation(async () => {
      controller.abort()
      return advertised(Date.now())
    })
    const state = await loadShare(
      "https://x",
      "?c=one",
      "#k=" + encodeShareKey(generateShareKey()),
      fetchImpl,
      controller.signal
    )
    expect(state).toEqual({ status: "unavailable" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0][1].signal).toBe(controller.signal)
  })

  it("carries the actual protection limit without claiming on page load", async () => {
    const key = encodeShareKey(generateShareKey())
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(advertised(Date.now(), { passphrase: true, maxViews: 2 }))
    expect(await loadShare("https://x", "?c=one", "#k=" + key, fetchImpl)).toMatchObject({
      status: "passphrase-pending",
      burnAfterRead: false,
      maxViews: 2,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe("share claim recovery", () => {
  it("preserves a retryable receipt after a server outage and does not renew it after 60s", async () => {
    const key = generateShareKey()
    const request = {
      baseUrl: "https://x",
      code: "one",
      key: encodeShareKey(key),
      claimClockOffsetMs: 0,
    }
    const timeout = jsonResponse({}, 503)
    timeout.headers.set("Retry-After", "70")
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(timeout)
      .mockResolvedValueOnce(jsonResponse({ envelope: await encryptSharePayload(PAYLOAD, key) }))
    const state = await openShare(request, undefined, fetchImpl)
    if (state.status !== "error" || !state.retry || !state.retryUntil)
      throw new Error("expected resumable claim")
    expect(await openShare(state.retry, undefined, fetchImpl)).toMatchObject({ status: "ready" })
    expect(new Headers(fetchImpl.mock.calls[1][1].headers).get("Idempotency-Key")).toBe(
      new Headers(fetchImpl.mock.calls[0][1].headers).get("Idempotency-Key")
    )
    const clock = jest.spyOn(Date, "now").mockReturnValue(state.retryUntil)
    try {
      expect(await openShare(state.retry, undefined, fetchImpl)).toEqual({ status: "unavailable" })
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })

  it("uses independent receipts for different readers of the same share", async () => {
    const request = {
      baseUrl: "https://x",
      code: "one",
      key: encodeShareKey(generateShareKey()),
      claimClockOffsetMs: 0,
    }
    const fetchImpl = jest.fn().mockImplementation(async () => jsonResponse({}, 404))
    await Promise.all([
      openShare(request, undefined, fetchImpl),
      openShare({ ...request }, undefined, fetchImpl),
    ])
    const keys = fetchImpl.mock.calls.map(([, init]) =>
      new Headers(init.headers).get("Idempotency-Key")
    )
    expect(new Set(keys).size).toBe(2)
  })

  it("uses one receipt for repeated submissions by the same reader", async () => {
    const request = {
      baseUrl: "https://x",
      code: "one",
      key: encodeShareKey(generateShareKey()),
      claimClockOffsetMs: 0,
    }
    const fetchImpl = jest.fn().mockImplementation(async () => jsonResponse({}, 404))
    await Promise.all([
      openShare(request, undefined, fetchImpl),
      openShare(request, undefined, fetchImpl),
    ])
    const ids = fetchImpl.mock.calls.map(([, init]) =>
      new Headers(init.headers).get("Idempotency-Key")
    )
    expect(ids[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(new Set(ids).size).toBe(1)
  })
})
