/**
 * Tests for pinned-fetch (P0.2 / M2.9).
 *
 * Runs under Jest (jsdom). We toggle a fake `Capacitor` global on/off to
 * exercise the native-path branch vs. the platform-`fetch` fallback.
 */

import {
  isPinnedRouteUnavailable,
  NativePinningUnavailableError,
  nativeSpkiPinningAttested,
  pickTrustMode,
  pinnedFetch,
  sendsWithoutCorsPreflight,
  usesNativePinnedRoute,
} from "./pinned-fetch"

describe("pinnedFetch", () => {
  const originalFetch = globalThis.fetch
  const originalCapacitor = (globalThis as unknown as { Capacitor?: unknown }).Capacitor

  beforeEach(() => {
    delete (globalThis as unknown as { Capacitor?: unknown }).Capacitor
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (originalCapacitor === undefined) {
      delete (globalThis as unknown as { Capacitor?: unknown }).Capacitor
    } else {
      ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = originalCapacitor
    }
  })

  it.each(["buffer", "slice", "blob", "form"])(
    "serializes %s bodies as native-decoded bytes",
    async (kind) => {
      const raw = new Uint8Array([0, 255, 128, 1])
      const form = new FormData()
      form.append("note", "你好")
      form.append("file", new Blob([raw]), "data.bin")
      const body =
        kind === "buffer"
          ? raw.buffer
          : kind === "slice"
            ? raw.subarray(1, 3)
            : kind === "blob"
              ? new Blob([raw])
              : form
      let nativeBytes: Uint8Array | undefined
      let nativeHeaders: Record<string, string> = {}
      const request = jest.fn(async (options) => {
        expect(options.dataType).toBe("file")
        nativeBytes = Uint8Array.from(atob(options.data), (c) => c.charCodeAt(0))
        nativeHeaders = options.headers
        return { status: 200, headers: {}, data: "" }
      })
      ;(globalThis as unknown as { Capacitor: unknown }).Capacitor = {
        isNativePlatform: () => true,
        Plugins: { CapacitorHttp: { request } },
      }
      await pinnedFetch("https://test.trycloudflare.com/content", { method: "POST", body })
      if (kind === "form") {
        const decoded = await new Response(nativeBytes as Uint8Array<ArrayBuffer>, {
          headers: nativeHeaders,
        }).formData()
        expect(decoded.get("note")).toBe("你好")
        expect(new Uint8Array(await (decoded.get("file") as File).arrayBuffer())).toEqual(raw)
      } else expect(nativeBytes).toEqual(kind === "slice" ? raw.subarray(1, 3) : raw)
    }
  )

  it("decodes native base64 media responses without UTF-8 corruption", async () => {
    const request = jest.fn(async () => ({
      status: 200,
      headers: { "Content-Type": "image/png" },
      data: "AP+AAQ==",
    }))
    ;(globalThis as unknown as { Capacitor: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { CapacitorHttp: { request } },
    }
    const response = await pinnedFetch("https://test.trycloudflare.com/content", {
      binaryResponse: true,
    })
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ responseType: "blob" }))
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0, 255, 128, 1]))
  })

  describe.each(["web", "mobile"])("%s dispatch on document changes", (platform) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "window")
    const url = "https://example.test/api/_rpc/sync_pull"
    const web = jest.fn(async () => new Response("{}"))
    const request = jest.fn(async () => ({ status: 200, headers: {}, data: "{}" }))
    const sent = platform === "mobile" ? request : web
    const newOwner = () =>
      Object.assign(new EventTarget(), {
        requestAnimationFrame: jest.fn((_frame: FrameRequestCallback) => 1),
        cancelAnimationFrame: jest.fn(),
      })
    let owner: ReturnType<typeof newOwner>

    beforeEach(async () => {
      owner = newOwner()
      Object.defineProperty(globalThis, "window", { configurable: true, value: owner })
      sent.mockClear()
      globalThis.fetch = web
      if (platform === "mobile") {
        ;(globalThis as unknown as { Capacitor: unknown }).Capacitor = {
          isNativePlatform: () => true,
          Plugins: { CapacitorHttp: { request } },
        }
      }
      await pinnedFetch(url)
      expect(sent).toHaveBeenCalledTimes(1)
      owner.dispatchEvent(new Event("beforeunload"))
    })

    afterEach(() => {
      jest.useRealTimers()
      if (original) Object.defineProperty(globalThis, "window", original)
      else Reflect.deleteProperty(globalThis, "window")
    })

    it("skips dispatch after the calling document retires", async () => {
      const pending = pinnedFetch(url)
      await new Promise((resolve) => setImmediate(resolve))
      expect(sent).toHaveBeenCalledTimes(1)
      owner.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }))
      await expect(pending).rejects.toMatchObject({ name: "AbortError" })
      await expect(pinnedFetch(url)).rejects.toMatchObject({ name: "AbortError" })
      expect(sent).toHaveBeenCalledTimes(1)
    })

    it("expires during an unresolved navigation without sending on resume", async () => {
      jest.useFakeTimers()
      const expired = jest.fn()
      const pending = pinnedFetch(url, { timeoutMs: 100 }).catch(expired)
      await jest.advanceTimersByTimeAsync(100)
      const expiredBeforeResume = expired.mock.calls.length
      owner.requestAnimationFrame.mock.calls[0]![0](101)
      await pending
      expect(expiredBeforeResume).toBe(1)
      expect(expired).toHaveBeenCalledWith(expect.objectContaining({ name: "TimeoutError" }))
      expect(sent).toHaveBeenCalledTimes(1)
      await pinnedFetch(url)
      expect(sent).toHaveBeenCalledTimes(2)
    })

    function stallTransport() {
      if (platform === "mobile") {
        request.mockImplementationOnce(() => new Promise(() => {}))
      } else {
        globalThis.fetch = jest.fn(
          (_url, init) =>
            new Promise<Response>((_, reject) => {
              const signal = init!.signal!
              signal.addEventListener("abort", () => reject(signal.reason), { once: true })
            })
        )
      }
    }

    it("skips a request that expires between wake and the dispatch microtask", async () => {
      jest.useFakeTimers()
      const clock = jest.spyOn(performance, "now").mockReturnValue(0)
      try {
        const pending = pinnedFetch(url, { timeoutMs: 100 })
        await jest.advanceTimersByTimeAsync(0)
        clock.mockReturnValue(99)
        owner.requestAnimationFrame.mock.calls[0]![0](99)
        clock.mockReturnValue(101)
        await expect(pending).rejects.toMatchObject({ name: "TimeoutError" })
        expect(sent).toHaveBeenCalledTimes(1)
      } finally {
        clock.mockRestore()
      }
    })

    it("only spends the remaining budget on transport after a cancelled navigation", async () => {
      jest.useFakeTimers()
      stallTransport()
      const expired = jest.fn()
      const pending = pinnedFetch(url, { timeoutMs: 100 }).catch(expired)
      await jest.advanceTimersByTimeAsync(60)
      expect(sent).toHaveBeenCalledTimes(1)
      owner.requestAnimationFrame.mock.calls[0]![0](60)
      await jest.advanceTimersByTimeAsync(39)
      expect(expired).not.toHaveBeenCalled()
      if (platform === "mobile") {
        expect(request).toHaveBeenLastCalledWith(
          expect.objectContaining({ connectTimeout: 40, readTimeout: 40 })
        )
      } else expect(globalThis.fetch).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(1)
      expect(expired).toHaveBeenCalledWith(expect.objectContaining({ name: "TimeoutError" }))
      await pending
    })

    it("dispatches a keepalive request during navigation with its own timeout", async () => {
      jest.useFakeTimers()
      stallTransport()
      const outcome = pinnedFetch(url, { keepalive: true, timeoutMs: 100 }).catch((error) => error)
      await jest.advanceTimersByTimeAsync(0)
      if (platform === "mobile") expect(request).toHaveBeenCalledTimes(2)
      else
        expect(globalThis.fetch).toHaveBeenCalledWith(
          url,
          expect.objectContaining({ keepalive: true })
        )
      await jest.advanceTimersByTimeAsync(100)
      await expect(outcome).resolves.toMatchObject({ name: "TimeoutError" })
    })
  })

  it("preserves native-parsed JSON error strings on binary requests", async () => {
    const request = jest.fn(async () => ({
      status: 403,
      headers: { "Content-Type": "application/json" },
      data: "denied",
    }))
    ;(globalThis as unknown as { Capacitor: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { CapacitorHttp: { request } },
    }
    const response = await pinnedFetch("https://test.trycloudflare.com/content", {
      binaryResponse: true,
    })
    expect(response.ok).toBe(false)
    expect(await response.json()).toBe("denied")
  })

  it("forwards redirect: manual as disableRedirects and preserves the native response url", async () => {
    const request = jest.fn(async () => ({
      status: 302,
      url: "https://test.trycloudflare.com/redirected",
      headers: { Location: "https://other.example/next" },
      data: "",
    }))
    ;(globalThis as unknown as { Capacitor: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { CapacitorHttp: { request } },
    }
    const response = await pinnedFetch("https://test.trycloudflare.com/start", {
      redirect: "manual",
    })
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ disableRedirects: true }))
    expect(response.status).toBe(302)
    expect(response.url).toBe("https://test.trycloudflare.com/redirected")
    expect(response.headers.get("location")).toBe("https://other.example/next")
  })

  it("does not decode a forbidden response body on a 204", async () => {
    const request = jest.fn(async () => ({ status: 204, headers: {}, data: "not base64" }))
    ;(globalThis as unknown as { Capacitor: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { CapacitorHttp: { request } },
    }
    const response = await pinnedFetch("https://test.trycloudflare.com/content", {
      binaryResponse: true,
    })
    expect(await response.text()).toBe("")
    expect((await response.arrayBuffer()).byteLength).toBe(0)
  })

  it("never dispatches an already-cancelled native request", async () => {
    const request = jest.fn()
    ;(globalThis as unknown as { Capacitor: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { CapacitorHttp: { request } },
    }
    const controller = new AbortController()
    controller.abort()
    await expect(
      pinnedFetch("https://example.test", { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(request).not.toHaveBeenCalled()
  })

  it("rejects cancelled native work and discards its late result", async () => {
    let resolve!: (response: unknown) => void
    const request = jest.fn(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    ;(globalThis as unknown as { Capacitor: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { CapacitorHttp: { request } },
    }
    const controller = new AbortController()
    const pending = pinnedFetch("https://example.test", { signal: controller.signal })
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await new Promise((done) => setTimeout(done, 0))
    controller.abort()
    await rejected
    resolve({ status: 200, headers: {}, data: "late" })
  })

  it("cancels pending pin attestation without dispatching later", async () => {
    let attest!: (value: { spkiPinning: boolean }) => void
    const request = jest.fn()
    ;(globalThis as unknown as { Capacitor: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          request,
          getSecurityCapabilities: () =>
            new Promise((resolve) => {
              attest = resolve
            }),
        },
      },
    }
    const controller = new AbortController()
    const pending = pinnedFetch("https://192.168.1.42/x", {
      signal: controller.signal,
      serverFingerprint: "abc",
    })
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" })
    controller.abort()
    await rejected
    attest({ spkiPinning: true })
    await Promise.resolve()
    expect(request).not.toHaveBeenCalled()
  })

  it("delegates to global fetch when not running in Capacitor", async () => {
    const fakeResp = { ok: true, status: 200, json: async () => ({ ok: true }) } as Response
    globalThis.fetch = jest.fn(async () => fakeResp) as unknown as typeof fetch

    const r = await pinnedFetch("https://example.com/api", {
      method: "POST",
      body: "{}",
      serverFingerprint: "abc",
    })
    expect(await r.json()).toEqual({ ok: true })
    const callArgs = (globalThis.fetch as unknown as jest.Mock).mock.calls[0][1] as Record<
      string,
      unknown
    >
    expect(callArgs).not.toHaveProperty("serverFingerprint")
  })

  it("routes through CapacitorHttp with strict SPKI pinning for paired LAN URLs", async () => {
    const request = jest.fn(async () => ({
      data: '{"hi":"there"}',
      status: 200,
      headers: { "content-type": "application/json" },
      url: "https://192.168.1.42:7890/api/whoami",
    }))
    ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          request,
          getSecurityCapabilities: async () => ({ spkiPinning: true }),
        },
      },
    }

    const r = await pinnedFetch("https://192.168.1.42:7890/api/whoami", {
      method: "GET",
      serverFingerprint: "deadbeef",
    })

    expect(r.status).toBe(200)
    expect(request).toHaveBeenCalledTimes(1)
    const arg = (request as unknown as jest.Mock).mock.calls[0][0] as Record<string, unknown>
    expect(arg.serverTrustMode).toBe("pinned")
    expect(arg.serverFingerprint).toBe("deadbeef")
    expect(arg.url).toBe("https://192.168.1.42:7890/api/whoami")
  })

  it("fails closed when the native plugin cannot attest SPKI enforcement", async () => {
    const request = jest.fn()
    ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { CapacitorHttp: { request } },
    }

    await expect(
      pinnedFetch("https://192.168.1.42:7890/api/v2/devices", {
        serverFingerprint: "deadbeef",
      })
    ).rejects.toThrow("native_spki_pinning_unavailable")
    expect(request).not.toHaveBeenCalled()
  })

  it("fails closed with a typed error when the plugin proxy rejects the attestation", async () => {
    // A Capacitor plugin proxy returns a function for every property name, so
    // an attestation the native side never registered is a call that rejects
    // ("not implemented on android"), not `undefined`. Stock Android does this.
    const request = jest.fn()
    ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          request,
          getSecurityCapabilities: () =>
            Promise.reject(
              new Error('"CapacitorHttp.getSecurityCapabilities()" is not implemented on android')
            ),
        },
      },
    }

    const error = await pinnedFetch("https://192.168.1.42:7890/api/_rpc/x", {
      serverFingerprint: "deadbeef",
    }).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(NativePinningUnavailableError)
    expect((error as NativePinningUnavailableError).code).toBe("native_spki_pinning_unavailable")
    expect(request).not.toHaveBeenCalled()
  })

  it("asks the native side for its attestation once per plugin", async () => {
    const getSecurityCapabilities = jest.fn(async () => ({ spkiPinning: true }))
    const plugin = { request: jest.fn(), getSecurityCapabilities }

    await expect(nativeSpkiPinningAttested(plugin)).resolves.toBe(true)
    await expect(nativeSpkiPinningAttested(plugin)).resolves.toBe(true)
    expect(getSecurityCapabilities).toHaveBeenCalledTimes(1)
    await expect(nativeSpkiPinningAttested(null)).resolves.toBe(false)
    await expect(nativeSpkiPinningAttested({ request: jest.fn() })).resolves.toBe(false)
  })

  it("reports the pinned route as unavailable only where pinnedFetch would refuse it", async () => {
    const lan = "https://192.168.1.42:7890/api/_rpc/x"
    const tunnel = "https://abc.trycloudflare.com/api/_rpc/x"
    expect(usesNativePinnedRoute(lan, "deadbeef")).toBe(false)
    await expect(isPinnedRouteUnavailable(lan, "deadbeef")).resolves.toBe(false)

    ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          request: jest.fn(),
          getSecurityCapabilities: async () => ({ spkiPinning: false }),
        },
      },
    }
    expect(usesNativePinnedRoute(lan, "deadbeef")).toBe(true)
    await expect(isPinnedRouteUnavailable(lan, "deadbeef")).resolves.toBe(true)
    // Tunnel hosts and unpinned requests never ask for pinning.
    expect(usesNativePinnedRoute(tunnel, "deadbeef")).toBe(false)
    await expect(isPinnedRouteUnavailable(tunnel, "deadbeef")).resolves.toBe(false)
    await expect(isPinnedRouteUnavailable(lan, undefined)).resolves.toBe(false)
  })

  it("uses system CA default trust mode for named Cloudflared tunnels and devtunnels.ms (G5)", async () => {
    expect(
      pickTrustMode("https://cognia.example.com/api/_rpc/x", true, {
        tunnelBaseUrl: "https://cognia.example.com",
      })
    ).toBe("default")
    expect(pickTrustMode("https://abc-27896.usw2.devtunnels.ms/api/_rpc/x", true)).toBe("default")
    expect(
      pickTrustMode("https://192.168.1.42:7890/api/_rpc/x", true, {
        tunnelBaseUrl: "https://cognia.example.com",
      })
    ).toBe("pinned")

    const request = jest.fn(async () => ({
      data: '{"ok":true}',
      status: 200,
      headers: { "content-type": "application/json" },
      url: "https://cognia.example.com/api/_rpc/x",
    }))
    ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { CapacitorHttp: { request } },
    }
    const resp = await pinnedFetch("https://cognia.example.com/api/_rpc/x", {
      serverFingerprint: "deadbeef",
      tunnelBaseUrl: "https://cognia.example.com",
    })
    expect(resp.status).toBe(200)
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ serverTrustMode: "default" }))
    expect(
      ((request.mock.calls[0] as unknown[] | undefined)?.[0] as Record<string, unknown> | undefined)
        ?.serverFingerprint
    ).toBeUndefined()
  })

  it("respects desktop request budgets, duplicate headers and redirect policy", async () => {
    const url = "https://192.168.1.42:7890/"
    const reply = {
      status: 200,
      headers: [
        ["x-demo", "one"],
        ["X-Demo", "two"],
      ] as [string, string][],
      bodyBase64: btoa("data"),
    }
    const desktopInvoke = jest.fn(async () => reply)
    const opts = {
      serverFingerprint: "deadbeef",
      desktopInvoke,
      timeoutMs: 90000,
      maxResponseBytes: 5,
    }
    const res = await pinnedFetch(url, opts)
    expect(res.headers.get("x-demo")).toBe("one, two")
    expect(desktopInvoke).toHaveBeenCalledWith("companion_pinned_fetch", {
      request: expect.objectContaining({ timeoutMs: 90000, maxResponseBytes: 5 }),
    })
    await expect(pinnedFetch(url, { ...opts, maxResponseBytes: 3 })).rejects.toThrow(/limit/)
    reply.status = 302
    await expect(pinnedFetch(url, { ...opts, redirect: "error" })).rejects.toThrow(
      "Redirect not allowed"
    )
  })
  it("routes desktop SPKI-pinned HTTPS requests through companion_pinned_fetch instead of unpinned fetch (G5)", async () => {
    const fetchSpy = jest.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    const desktopInvoke = jest.fn(async () => ({
      status: 200,
      headers: [["content-type", "application/json"]] as Array<[string, string]>,
      bodyBase64: btoa('{"pinned":true}'),
    }))
    const resp = await pinnedFetch("https://192.168.1.42:7890/api/_rpc/sessions_list", {
      method: "POST",
      headers: { Authorization: "Bearer tok" },
      body: '{"args":{}}',
      serverFingerprint: "deadbeef",
      desktopInvoke,
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(desktopInvoke).toHaveBeenCalledWith("companion_pinned_fetch", {
      request: expect.objectContaining({
        url: "https://192.168.1.42:7890/api/_rpc/sessions_list",
        method: "POST",
        serverFingerprint: "deadbeef",
      }),
    })
    expect(await resp.json()).toEqual({ pinned: true })
  })

  it("uses default trust mode for trycloudflare hosts", async () => {
    const request = jest.fn(async () => ({
      data: "{}",
      status: 200,
      headers: {},
      url: "https://abc-def-ghi.trycloudflare.com/api/whoami",
    }))
    ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          request,
          getSecurityCapabilities: async () => ({ spkiPinning: true }),
        },
      },
    }

    await pinnedFetch("https://abc-def-ghi.trycloudflare.com/api/whoami", {
      serverFingerprint: "deadbeef",
    })

    const arg = (request as unknown as jest.Mock).mock.calls[0][0] as Record<string, unknown>
    expect(arg.serverTrustMode).toBe("default")
  })

  it("uses default trust mode when no fingerprint is provided", async () => {
    const request = jest.fn(async () => ({
      data: "{}",
      status: 200,
      headers: {},
      url: "https://192.168.1.42:7890/api/auth/device/register",
    }))
    ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          request,
          getSecurityCapabilities: async () => ({ spkiPinning: true }),
        },
      },
    }

    await pinnedFetch("https://192.168.1.42:7890/api/auth/device/register", { method: "POST" })

    const arg = (request as unknown as jest.Mock).mock.calls[0][0] as Record<string, unknown>
    expect(arg.serverTrustMode).toBe("default")
  })

  it("normalizes Headers object into a plain record for CapacitorHttp", async () => {
    const request = jest.fn(async () => ({
      data: "{}",
      status: 200,
      headers: {},
      url: "https://192.168.1.42:7890/x",
    }))
    ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          request,
          getSecurityCapabilities: async () => ({ spkiPinning: true }),
        },
      },
    }

    const h = new Headers()
    h.set("X-Test", "yes")
    h.set("Authorization", "Bearer tok")
    await pinnedFetch("https://192.168.1.42:7890/x", {
      headers: h,
      serverFingerprint: "abc",
    })

    const arg = (request as unknown as jest.Mock).mock.calls[0][0] as {
      headers: Record<string, string>
    }
    expect(arg.headers["x-test"]).toBe("yes")
    expect(arg.headers["authorization"]).toBe("Bearer tok")
  })

  it("returns JSON-stringified Response body when CapacitorHttp returned object data", async () => {
    const request = jest.fn(async () => ({
      data: { kind: "object" },
      status: 200,
      headers: {},
      url: "https://192.168.1.42:7890/x",
    }))
    ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          request,
          getSecurityCapabilities: async () => ({ spkiPinning: true }),
        },
      },
    }

    const r = await pinnedFetch("https://192.168.1.42:7890/x", { serverFingerprint: "abc" })
    expect(await r.json()).toEqual({ kind: "object" })
  })

  it("lets a custom header ride only where no CORS preflight can refuse it", () => {
    const scope = globalThis as unknown as { location?: { origin: string } }
    const originalLocation = scope.location
    try {
      // No document (a Node brain or CLI): its `fetch` never preflights.
      delete scope.location
      expect(sendsWithoutCorsPreflight("https://host.example:7443/api/rpc/agent_send")).toBe(true)
      // A browser calling its own origin is never preflighted; another origin
      // would preflight `traceparent` against a Host that may not allow it.
      scope.location = { origin: "https://host.example:7443" }
      expect(sendsWithoutCorsPreflight("https://host.example:7443/api/rpc/agent_send")).toBe(true)
      expect(sendsWithoutCorsPreflight("https://other.example/api/rpc/agent_send")).toBe(false)
      expect(sendsWithoutCorsPreflight("not a url")).toBe(false)
      scope.location = { origin: "null" }
      expect(sendsWithoutCorsPreflight("https://host.example:7443/api/rpc/agent_send")).toBe(false)
      ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => true,
        Plugins: { CapacitorHttp: { request: jest.fn() } },
      }
      // The native stack has no CORS at all.
      expect(sendsWithoutCorsPreflight("https://other.example/api/rpc/agent_send")).toBe(true)
    } finally {
      if (originalLocation === undefined) delete scope.location
      else scope.location = originalLocation
    }
  })

  it("falls back to global fetch when Capacitor reports non-native platform", async () => {
    ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => false,
      Plugins: { CapacitorHttp: { request: jest.fn() } },
    }
    const fakeResp = { ok: true, status: 200, text: async () => "hi" } as Response
    globalThis.fetch = jest.fn(async () => fakeResp) as unknown as typeof fetch

    const r = await pinnedFetch("http://localhost:3000/x")
    expect(await r.text()).toBe("hi")
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
  })

  it("refuses maxResponseBytes on stock CapacitorHttp unless native bridge attests responseByteLimit (F16)", async () => {
    const request = jest.fn(async () => ({
      data: "aGk=",
      status: 200,
      headers: { "content-type": "text/plain" },
      url: "https://example.test",
    }))
    ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { CapacitorHttp: { request } },
    }
    try {
      await expect(
        pinnedFetch("https://example.test", { binaryResponse: true, maxResponseBytes: 1024 })
      ).rejects.toMatchObject({ code: "native_response_byte_limit_unavailable" })
      expect(request).not.toHaveBeenCalled()

      // When a custom native bridge attests `responseByteLimit: true`, forward the cap natively.
      const attestedRequest = jest.fn(async () => ({
        data: "aGk=",
        status: 200,
        headers: { "content-type": "text/plain" },
        url: "https://example.test",
      }))
      ;(globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => true,
        Plugins: {
          CapacitorHttp: {
            request: attestedRequest,
            getSecurityCapabilities: async () => ({ spkiPinning: false, responseByteLimit: true }),
          },
        },
      }
      const res = await pinnedFetch("https://example.test", {
        binaryResponse: true,
        maxResponseBytes: 1024,
      })
      expect(res.ok).toBe(true)
      expect(attestedRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          responseType: "blob",
          maxResponseBytes: 1024,
        })
      )
    } finally {
      delete (globalThis as unknown as { Capacitor?: unknown }).Capacitor
    }
  })

  it("enforces timeoutMs and maxResponseBytes on the web/non-pinned fallback path", async () => {
    const origFetch = globalThis.fetch
    try {
      // Oversized response rejected by maxResponseBytes
      globalThis.fetch = jest.fn(async () => new Response("0123456789")) as typeof fetch
      await expect(
        pinnedFetch("https://example.test/big", { maxResponseBytes: 4 })
      ).rejects.toThrow("Response exceeds byte limit")

      // Slow response aborted by timeoutMs
      globalThis.fetch = jest.fn(
        (_url, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
          })
      ) as typeof fetch
      await expect(pinnedFetch("https://example.test/slow", { timeoutMs: 15 })).rejects.toThrow()
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
