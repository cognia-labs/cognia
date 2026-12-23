import {
  HTTP_RETRY_MAX_ATTEMPTS,
  isTransientHttpStatus,
  sleepUnlessAborted,
  withHttpRetry,
} from "./http-retry"

function answer(status: number): Response {
  return new Response(status === 204 ? null : JSON.stringify({ status }), { status })
}

describe("withHttpRetry", () => {
  it("returns the first non-transient answer, retrying transient ones", async () => {
    const statuses = [503, 429, 200]
    const request = jest.fn(async () => answer(statuses.shift()!))
    const response = await withHttpRetry(request, { retryDelayMs: 0 })
    expect(response.status).toBe(200)
    expect(request).toHaveBeenCalledTimes(3)
  })

  it("does not retry a client error", async () => {
    const request = jest.fn(async () => answer(409))
    expect((await withHttpRetry(request, { retryDelayMs: 0 })).status).toBe(409)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("hands back the last transient answer once attempts run out", async () => {
    const request = jest.fn(async () => answer(502))
    const response = await withHttpRetry(request, { retryDelayMs: 0 })
    expect(response.status).toBe(502)
    expect(request).toHaveBeenCalledTimes(HTTP_RETRY_MAX_ATTEMPTS)
    await withHttpRetry(request, { retryDelayMs: 0, maxAttempts: 2 })
    expect(request).toHaveBeenCalledTimes(HTTP_RETRY_MAX_ATTEMPTS + 2)
  })

  it("retries network errors and throws the last one", async () => {
    const failing = jest.fn(async (): Promise<Response> => {
      throw new TypeError("fetch failed")
    })
    await expect(withHttpRetry(failing, { retryDelayMs: 0 })).rejects.toThrow("fetch failed")
    expect(failing).toHaveBeenCalledTimes(HTTP_RETRY_MAX_ATTEMPTS)

    let calls = 0
    const recovers = async () => {
      calls += 1
      if (calls === 1) throw new TypeError("reset")
      return answer(200)
    }
    expect((await withHttpRetry(recovers, { retryDelayMs: 0 })).status).toBe(200)
  })

  it("never retries an abort", async () => {
    const controller = new AbortController()
    const request = jest.fn(async (): Promise<Response> => {
      controller.abort()
      const error = new Error("aborted")
      error.name = "AbortError"
      throw error
    })
    await expect(withHttpRetry(request, { signal: controller.signal })).rejects.toThrow("aborted")
    expect(request).toHaveBeenCalledTimes(1)
    await expect(withHttpRetry(request, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    })
  })

  it("asks a server that does not implement the request only once", async () => {
    const request = jest.fn(async () => answer(501))
    expect((await withHttpRetry(request, { retryDelayMs: 0 })).status).toBe(501)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("waits at least as long as Retry-After asks", async () => {
    jest.useFakeTimers()
    try {
      const answers = [
        new Response("busy", { status: 429, headers: { "retry-after": "20" } }),
        answer(200),
      ]
      const request = jest.fn(async () => answers.shift()!)
      const pending = withHttpRetry(request, { retryDelayMs: 100, random: () => 0.5 })
      await jest.advanceTimersByTimeAsync(20_024)
      expect(request).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(1)
      expect((await pending).status).toBe(200)
    } finally {
      jest.useRealTimers()
    }
  })

  it("gives the answer back at once when Retry-After exceeds the wait budget", async () => {
    const request = jest.fn(
      async () => new Response("later", { status: 503, headers: { "retry-after": "61" } })
    )
    const response = await withHttpRetry(request)
    expect(request).toHaveBeenCalledTimes(1)
    expect(await response.text()).toBe("later")
  })

  it("releases the body of every answer it discards, and only those", async () => {
    const cancelled: number[] = []
    let calls = 0
    const request = async () => {
      const index = calls++
      const body = new ReadableStream({
        start: (controller) => controller.enqueue(new TextEncoder().encode(`busy ${index}`)),
        pull: (controller) => controller.close(),
        cancel: () => void cancelled.push(index),
      })
      return new Response(body, { status: 503 })
    }
    const response = await withHttpRetry(request, { retryDelayMs: 0, maxAttempts: 3 })
    expect(cancelled).toEqual([0, 1])
    expect(await response.text()).toBe("busy 2")
  })

  it("backs off exponentially between attempts", async () => {
    jest.useFakeTimers()
    try {
      const statuses = [500, 500, 200]
      const request = jest.fn(async () => answer(statuses.shift()!))
      const pending = withHttpRetry(request, { retryDelayMs: 100, random: () => 1 })
      await jest.advanceTimersByTimeAsync(99)
      expect(request).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(1)
      expect(request).toHaveBeenCalledTimes(2)
      await jest.advanceTimersByTimeAsync(199)
      expect(request).toHaveBeenCalledTimes(2)
      await jest.advanceTimersByTimeAsync(1)
      expect((await pending).status).toBe(200)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("isTransientHttpStatus", () => {
  it.each([
    [408, true],
    [425, true],
    [429, true],
    [500, true],
    [504, true],
    [505, false],
    [400, false],
    [404, false],
    [409, false],
    [200, false],
  ])("%i → %s", (status, transient) => {
    expect(isTransientHttpStatus(status)).toBe(transient)
  })
})

describe("sleepUnlessAborted", () => {
  it("rejects with an AbortError when the signal fires", async () => {
    const controller = new AbortController()
    const pending = sleepUnlessAborted(10_000, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await expect(sleepUnlessAborted(0)).resolves.toBeUndefined()
  })

  it("rejects immediately when given an already-aborted signal", async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(sleepUnlessAborted(10_000, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    })
    await expect(sleepUnlessAborted(0, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    })
  })
})

describe("withHttpRetry — post-response abort", () => {
  it("throws AbortError instead of returning a response when signal aborts mid-request", async () => {
    const controller = new AbortController()
    let resolveReq!: (response: Response) => void
    const pending = withHttpRetry(
      () =>
        new Promise<Response>((resolve) => {
          resolveReq = resolve
        }),
      { signal: controller.signal, maxAttempts: 1, retryDelayMs: 0 }
    )
    controller.abort()
    resolveReq(new Response("stale", { status: 503 }))
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  })
})
