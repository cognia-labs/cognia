import { SERVER_TIME_HEADER, expectedRecipients } from "@cognia/sync-protocol"
import { ChainBuilder, makeDevice, makeRecovery } from "@cognia/sync-protocol/testing/chain"

import { sealEpochEnvelopes } from "@/lib/account-sync/crypto"

import type { PlatformRequestInit } from "@/lib/network/platform-fetch"

import { SyncApi, SyncApiError } from "./sync-api"
import { createFakeSyncServer } from "./testing/fake-sync-server"

const SPACE = "s".repeat(43)

async function setup(serverNow?: () => number) {
  const server = createFakeSyncServer({ spaceId: SPACE, now: serverNow })
  const api = new SyncApi({
    baseUrl: "https://sync.test",
    spaceId: SPACE,
    accessToken: async () => "token",
    fetchImpl: server.fetch,
  })
  const first = await makeDevice("First")
  const chain = await ChainBuilder.genesis(SPACE, first, await makeRecovery())
  return { server, api, first, chain }
}

async function errorOf(promise: Promise<unknown>): Promise<SyncApiError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(SyncApiError)
  return error as SyncApiError
}

describe("SyncApi", () => {
  it("targets the pinned sync worker even when the base URL has a path", async () => {
    const paths: string[] = []
    const api = new SyncApi({
      baseUrl: "https://sync.test/custom/",
      spaceId: SPACE,
      accessToken: async () => "t",
      fetchImpl: async (input) => {
        paths.push(new URL(String(input)).pathname)
        return Response.json({ entries: [], more: false })
      },
    })
    await api.space()
    await api.registry()
    expect(paths).toEqual(["/space", "/registry"])
    expect(new URL(api.socketUrl("tk")).pathname).toBe("/socket")
  })

  it("creates a space and reads it back", async () => {
    const { api, chain } = await setup()
    expect(await api.space()).toEqual({ state: "empty" })
    await api.genesis(
      chain.entries[0]!,
      await sealEpochEnvelopes(SPACE, 1, chain.currentKey(), expectedRecipients(chain.state))
    )
    expect(await api.space()).toMatchObject({
      state: "ready",
      epoch: 1,
      genesisHash: chain.state.genesisHash,
    })
    expect(await api.registry()).toHaveLength(1)
    expect((await api.recoveryEnvelope()).recipient).toBe("recovery")
  })

  it("signs device proofs the server accepts", async () => {
    const { api, chain, first } = await setup()
    await api.genesis(
      chain.entries[0]!,
      await sealEpochEnvelopes(SPACE, 1, chain.currentKey(), expectedRecipients(chain.state))
    )
    expect((await api.selfEnvelope(first)).recipient).toBe(first.deviceId)
    expect(await api.listRequests(first)).toEqual([])
    const rotate = await chain.rotateEpoch(first)
    await api.append(
      first,
      [rotate],
      await sealEpochEnvelopes(SPACE, 2, chain.currentKey(), expectedRecipients(chain.state))
    )
    expect((await api.space()).epoch).toBe(2)
  })

  it("corrects its clock from the server and retries a clock_skew refusal once", async () => {
    const ahead = 10 * 60 * 1000
    const { api, chain, first } = await setup(() => Date.now() + ahead)
    await api.genesis(
      chain.entries[0]!,
      await sealEpochEnvelopes(SPACE, 1, chain.currentKey(), expectedRecipients(chain.state))
    )
    // The genesis answer already taught the offset; reset it to force a refusal first.
    ;(api as unknown as { clockOffset: number }).clockOffset = 0
    expect((await api.selfEnvelope(first)).recipient).toBe(first.deviceId)
    expect(api.serverClockOffset).toBeGreaterThan(ahead - 5_000)
    expect(Math.abs(api.serverNow() - (Date.now() + ahead))).toBeLessThan(5_000)
  })

  it("follows registry pages", async () => {
    const pages = [
      { entries: [{ a: 0 }, { a: 1 }], more: true },
      { entries: [{ a: 2 }], more: false },
    ]
    const seen: string[] = []
    const api = new SyncApi({
      baseUrl: "https://sync.test",
      spaceId: SPACE,
      accessToken: async () => "t",
      fetchImpl: (async (url: string) => {
        seen.push(new URL(url).search)
        return Response.json(pages.shift())
      }) as unknown as typeof fetch,
    })
    expect(await api.registry()).toEqual([{ a: 0 }, { a: 1 }, { a: 2 }])
    expect(seen).toEqual(["", "?after=1"])
  })

  it("names its failures", async () => {
    const signedOut = new SyncApi({
      baseUrl: "https://sync.test",
      spaceId: SPACE,
      accessToken: async () => null,
      fetchImpl: fetch,
    })
    expect((await errorOf(signedOut.space())).code).toBe("signed_out")

    const offline = new SyncApi({
      baseUrl: "https://sync.test",
      spaceId: SPACE,
      accessToken: async () => "t",
      fetchImpl: (async () => Promise.reject(new TypeError("offline"))) as unknown as typeof fetch,
    })
    expect((await errorOf(offline.space())).code).toBe("network")

    const broken = new SyncApi({
      baseUrl: "https://sync.test",
      spaceId: SPACE,
      accessToken: async () => "t",
      fetchImpl: (async () => new Response("boom", { status: 502 })) as unknown as typeof fetch,
    })
    expect(await errorOf(broken.space())).toMatchObject({ code: "server", status: 502 })

    const { api } = await setup()
    expect(await errorOf(api.recoveryEnvelope())).toMatchObject({
      code: "space_empty",
      status: 409,
    })
  })

  it("asks for ops after a cursor, waits only when told, and refuses a malformed answer", async () => {
    const seen: string[] = []
    let answer: unknown = { batches: [], more: false, lastSeq: 0, registryHead: null }
    const api = new SyncApi({
      baseUrl: "https://sync.test",
      spaceId: SPACE,
      accessToken: async () => "t",
      fetchImpl: (async (url: string) => {
        seen.push(new URL(url).search)
        return Response.json(answer)
      }) as unknown as typeof fetch,
    })
    const device = await makeDevice()
    await api.pullOps(device, 7)
    await api.pullOps(device, 7, 25)
    expect(seen).toEqual(["?after=7", "?after=7&wait=25"])
    answer = { more: false }
    expect(await errorOf(api.pullOps(device, 0))).toMatchObject({ code: "server" })
  })

  it("takes a service without the snapshot route for one that has no snapshots (A01)", async () => {
    let body: unknown = { error: "not_found" }
    const api = new SyncApi({
      baseUrl: "https://sync.test",
      spaceId: "spc_1",
      accessToken: async () => "token",
      fetchImpl: (async () => Response.json(body, { status: 404 })) as unknown as typeof fetch,
    })
    const device = await makeDevice()
    expect(await api.snapshots(device)).toEqual([])
    // Only the service itself can say so: this 404 came from something in between.
    body = {}
    expect(await errorOf(api.snapshots(device))).toMatchObject({ code: "bad_request" })
    // A device that means to store one hears that the service cannot.
    body = { error: "not_found" }
    expect(await errorOf(api.openSnapshot(device))).toMatchObject({ code: "not_found" })
  })

  it("speaks the snapshot and lease routes", async () => {
    const calls: { method: string; path: string }[] = []
    let listed: { status: number; body: unknown } = {
      status: 200,
      body: { snapshots: [{ snapshotId: "snp_1" }] },
    }
    const api = new SyncApi({
      baseUrl: "https://sync.test",
      spaceId: SPACE,
      accessToken: async () => "t",
      fetchImpl: (async (url: string, init?: RequestInit) => {
        const parsed = new URL(url)
        calls.push({ method: init?.method ?? "GET", path: `${parsed.pathname}${parsed.search}` })
        if (parsed.pathname === "/snapshots") {
          return init?.method === "POST"
            ? Response.json({ snapshotId: "snp_1", expiresAt: 5 }, { status: 201 })
            : Response.json(listed.body, { status: listed.status })
        }
        if (parsed.pathname.includes("/chunks/")) {
          if (parsed.pathname.endsWith("/9"))
            return Response.json({ error: "snapshot_unknown" }, { status: 404 })
          if (init?.method === "PUT") return Response.json({ ok: true })
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
        }
        if (parsed.pathname.startsWith("/snapshots/")) {
          return Response.json({ ok: true })
        }
        if (parsed.pathname === "/leases/acquire" || parsed.pathname === "/leases/renew") {
          return Response.json({
            resourceHash: "rh",
            holderDeviceId: "dev_1",
            generation: 1,
            expiresAt: 99_999,
          })
        }
        return Response.json({ ok: true })
      }) as unknown as typeof fetch,
    })
    const device = await makeDevice()

    expect(await api.snapshots(device)).toEqual([{ snapshotId: "snp_1" }])
    listed = { status: 200, body: {} }
    expect(await errorOf(api.snapshots(device))).toMatchObject({ code: "server" })
    expect(await api.openSnapshot(device)).toMatchObject({ snapshotId: "snp_1" })
    await api.uploadSnapshotChunk(device, "snp_1", 0, new Uint8Array([1, 2, 3]))
    expect(Array.from(await api.snapshotChunk(device, "snp_1", 0, 3))).toEqual([1, 2, 3])
    for (const lost of [
      api.uploadSnapshotChunk(device, "snp_1", 9, new Uint8Array(1)),
      api.snapshotChunk(device, "snp_1", 9, 1),
    ])
      expect(await errorOf(lost)).toMatchObject({ code: "snapshot_unknown", status: 404 })
    expect(await api.commitSnapshot(device, { snapshotId: "snp_1" } as never)).toEqual({ ok: true })
    expect(
      await api.acquireLease(device, {
        resourceHash: "rh",
        holderDeviceId: device.deviceId,
        ttlMs: 30_000,
      })
    ).toMatchObject({ generation: 1 })
    expect(
      await api.renewLease(device, {
        resourceHash: "rh",
        holderDeviceId: device.deviceId,
        generation: 1,
        ttlMs: 30_000,
      })
    ).toMatchObject({ generation: 1 })
    expect(
      await api.releaseLease(device, {
        resourceHash: "rh",
        holderDeviceId: device.deviceId,
        generation: 1,
      })
    ).toEqual({ ok: true })

    expect(calls).toEqual([
      { method: "GET", path: "/snapshots" },
      { method: "GET", path: "/snapshots" },
      { method: "POST", path: "/snapshots" },
      { method: "PUT", path: "/snapshots/snp_1/chunks/0" },
      { method: "GET", path: "/snapshots/snp_1/chunks/0" },
      { method: "PUT", path: "/snapshots/snp_1/chunks/9" },
      { method: "GET", path: "/snapshots/snp_1/chunks/9" },
      { method: "POST", path: "/snapshots/snp_1" },
      { method: "POST", path: "/leases/acquire" },
      { method: "POST", path: "/leases/renew" },
      { method: "POST", path: "/leases/release" },
    ])
  })

  it("keeps a refusal's details", async () => {
    const api = new SyncApi({
      baseUrl: "https://sync.test",
      spaceId: SPACE,
      accessToken: async () => "t",
      fetchImpl: (async () =>
        Response.json(
          { error: "seq_gap", message: "gap", expected: 4 },
          { status: 409 }
        )) as unknown as typeof fetch,
    })
    const error = await errorOf(api.pushOps(await makeDevice(), []))
    expect(error).toMatchObject({ code: "seq_gap", status: 409, message: "gap" })
    expect(error.details).toEqual({ expected: 4 })
  })

  it("addresses the live socket over ws or wss with the space and ticket", () => {
    const at = (baseUrl: string) =>
      new SyncApi({ baseUrl, spaceId: SPACE, accessToken: async () => "t", fetchImpl: fetch })
    expect(at("https://sync.test").socketUrl("tk")).toBe(
      `wss://sync.test/socket?space=${SPACE}&ticket=tk`
    )
    expect(at("http://localhost:8788").socketUrl("tk")).toBe(
      `ws://localhost:8788/socket?space=${SPACE}&ticket=tk`
    )
  })

  describe("request lifetimes (S05, S07)", () => {
    /** Records what each request asked for; answers with `respond`. */
    const recording = (respond: (init: PlatformRequestInit) => Promise<Response>) => {
      const calls: PlatformRequestInit[] = []
      const api = new SyncApi({
        baseUrl: "https://sync.test",
        spaceId: SPACE,
        accessToken: async () => "t",
        requestTimeoutMs: 40,
        fetchImpl: (_input, init) => {
          calls.push(init!)
          return respond(init!)
        },
      })
      return { api, calls }
    }
    const never = (init: PlatformRequestInit) =>
      new Promise<Response>((_, reject) =>
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason))
      )

    it("ends a scoped caller's request with the caller, and nobody else's", async () => {
      const { api, calls } = recording(never)
      const lifetime = new AbortController()
      const own = api.scoped(lifetime.signal).space()
      const other = api.space()
      await new Promise((resolve) => setTimeout(resolve, 5))
      lifetime.abort(new Error("stopped"))
      await expect(own).rejects.toMatchObject({ code: "network", message: "stopped" })
      expect(calls.map((call) => call.signal!.aborted)).toEqual([true, false])
      await expect(other).rejects.toMatchObject({ code: "network" })
    })

    it("shares the server clock with its scoped views", async () => {
      const { api } = recording(async () =>
        Response.json({ state: "empty" }, { headers: { [SERVER_TIME_HEADER]: "5000" } })
      )
      await api.scoped(new AbortController().signal).space()
      expect(api.serverNow()).toBeLessThan(10_000)
    })

    it("lets a long poll outlast the server's wait on every transport", async () => {
      const { api, calls } = recording(async () => Response.json({ batches: [], more: false }))
      const device = await makeDevice("First")
      await api.pullOps(device, 0, 25)
      await api.pullOps(device, 0)
      expect(calls.map((call) => call.timeout)).toEqual([25_040, 40])
    })

    it("names an answer that breaks off instead of reading it as empty", async () => {
      const { api } = recording(
        async (init) =>
          new Response(
            new ReadableStream({
              start: (controller) =>
                init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason)),
            })
          )
      )
      await expect(api.space()).rejects.toMatchObject({ code: "network", status: 0 })
    })

    it("asks for a snapshot chunk as bytes, which a text bridge would corrupt", async () => {
      const chunk = new Uint8Array([0, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0])
      const { api, calls } = recording(async () => new Response(chunk))
      const device = await makeDevice("First")
      expect(await api.snapshotChunk(device, "snp", 0, chunk.length)).toEqual(chunk)
      expect(calls[0]!.binaryResponse).toBe(true)
    })

    it("gives a large chunk the time a slow link needs", async () => {
      const { api, calls } = recording(async () => Response.json({ ok: true }))
      const device = await makeDevice("First")
      await api.uploadSnapshotChunk(device, "snp", 0, new Uint8Array(250_000))
      await api.snapshotChunk(device, "snp", 0, 1_000_000)
      expect(calls.map((call) => call.timeout)).toEqual([3_040, 10_040])
    })
  })
})
