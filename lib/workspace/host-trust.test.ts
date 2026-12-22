/** @jest-environment jsdom */
const call = jest.fn()
const targets: string[] = []
jest.mock("@/lib/tauri/host-admin-target", () => ({
  callHostAdmin: (target: string, ...args: unknown[]) => {
    targets.push(target)
    return call(...args)
  },
  hostAdminTransport: (target: string) => {
    targets.push(target)
    return mockHost
  },
}))
let mockHost: { call: (...args: unknown[]) => unknown }
const newHost = () => ({ call: (...args: unknown[]) => call(...args) })
const routingListeners = new Set<(remote: unknown) => void>()
jest.mock("@/lib/tauri/transport-routing", () => ({
  subscribeActiveRemoteTransport: (listener: (remote: unknown) => void) => {
    routingListeners.add(listener)
    return () => routingListeners.delete(listener)
  },
}))

import {
  HOST_TRUST_LIST_MAX,
  HOST_TRUST_WATCH_MS,
  checkHostTrustNow,
  hostTrustVersion,
  hostTrustChangedFolders,
  onHostTrustChange,
  getHostTrustListing,
  getHostTrustStatus,
  grantHostTrust,
  isHostTrusted,
  revokeHostTrust,
  setHostTrustEnforced,
} from "./host-trust"

beforeEach(() => {
  call.mockReset()
  targets.length = 0
  mockHost = newHost()
})

const status = (restricted: boolean) => ({
  path: "/repo/src",
  canonical: "/repo/src",
  root: "/repo",
  enforce: true,
  restricted,
  ...(restricted ? {} : { matched: "/repo" }),
})

describe("host trust", () => {
  it("asks the Host for a folder's standing", async () => {
    call.mockResolvedValueOnce(status(false))
    await expect(getHostTrustStatus("/repo/src")).resolves.toEqual(status(false))
    expect(call).toHaveBeenCalledWith("workspace_trust_status", { path: "/repo/src" })
  })

  it("reads an unanswered question as restricted, saying why", async () => {
    call.mockRejectedValueOnce(new Error("host.admin capability required"))
    await expect(getHostTrustStatus("/repo")).resolves.toEqual({
      path: "/repo",
      canonical: "/repo",
      root: "/repo",
      enforce: true,
      restricted: true,
      error: "host.admin capability required",
    })
  })

  it("trusts only what the Host says is unrestricted, never a blank path", async () => {
    call.mockResolvedValueOnce(status(false))
    await expect(isHostTrusted("/repo/src")).resolves.toBe(true)
    call.mockResolvedValueOnce(status(true))
    await expect(isHostTrusted("/repo/src")).resolves.toBe(false)
    call.mockRejectedValueOnce(new Error("no Host"))
    await expect(isHostTrusted("/repo/src")).resolves.toBe(false)
    await expect(isHostTrusted("  ")).resolves.toBe(false)
    expect(call).toHaveBeenCalledTimes(3)
  })

  it("asks about every folder of one tick in one call, each answered for itself", async () => {
    call.mockImplementation(async (_name, { paths }: { paths: string[] }) =>
      paths.map((path) => ({ ...status(path === "/b"), path }))
    )
    const answers = await Promise.all(["/a", "/b", "/a", "/c"].map((path) => isHostTrusted(path)))
    expect(answers).toEqual([true, false, true, true])
    expect(call.mock.calls).toEqual([
      ["workspace_trust_status_list", { paths: ["/a", "/b", "/c"] }],
    ])
  })

  it("splits a tick with more folders than one call takes", async () => {
    call.mockImplementation(async (name, args: { paths: string[]; path: string }) =>
      name === "workspace_trust_status"
        ? { ...status(false), path: args.path }
        : args.paths.map((path) => ({ ...status(false), path }))
    )
    const paths = Array.from({ length: HOST_TRUST_LIST_MAX + 1 }, (_, i) => `/w${i}`)
    const answers = await Promise.all(paths.map((path) => getHostTrustStatus(path)))
    expect(answers.map((answer) => answer.path)).toEqual(paths)
    expect(call).toHaveBeenCalledTimes(2)
  })

  it("asks an older Host folder by folder, and remembers it", async () => {
    call.mockImplementation(async (name, args: { path: string }) => {
      if (name !== "workspace_trust_status") {
        throw Object.assign(new Error("unknown command"), { code: "unknown_command" })
      }
      return { ...status(args.path === "/b"), path: args.path }
    })
    const ask = () => Promise.all([isHostTrusted("/a"), isHostTrusted("/b")])
    await expect(ask()).resolves.toEqual([true, false])
    expect(call).toHaveBeenCalledTimes(3)
    await expect(ask()).resolves.toEqual([true, false])
    expect(call).toHaveBeenCalledTimes(5)
  })

  it("reads every folder of a failed or short answer as restricted", async () => {
    call.mockRejectedValueOnce(new Error("host.admin capability required"))
    const refused = await Promise.all([getHostTrustStatus("/a"), getHostTrustStatus("/b")])
    expect(refused.map(({ restricted, error }) => [restricted, error])).toEqual([
      [true, "host.admin capability required"],
      [true, "host.admin capability required"],
    ])
    expect(call).toHaveBeenCalledTimes(1)

    call.mockResolvedValueOnce([{ ...status(false), path: "/a" }])
    await expect(Promise.all([isHostTrusted("/a"), isHostTrusted("/b")])).resolves.toEqual([
      true,
      false,
    ])
  })

  it("keeps each question on the Host that was selected when it was asked", async () => {
    const first = { call: jest.fn(async () => ({ ...status(false), path: "/a" })) }
    const second = { call: jest.fn(async () => ({ ...status(true), path: "/a" })) }
    mockHost = first
    const a = isHostTrusted("/a")
    mockHost = second
    const b = isHostTrusted("/a")
    await expect(Promise.all([a, b])).resolves.toEqual([true, false])
    expect(first.call).toHaveBeenCalledTimes(1)
    expect(second.call).toHaveBeenCalledTimes(1)
  })

  it("grants, revokes, lists and switches enforcement through the Host commands", async () => {
    call.mockResolvedValue({})
    await grantHostTrust("/repo/src")
    await revokeHostTrust("/repo")
    await getHostTrustListing()
    await setHostTrustEnforced(false)
    expect(call.mock.calls).toEqual([
      ["workspace_trust_grant", { path: "/repo/src" }],
      ["workspace_trust_revoke", { path: "/repo" }],
      ["workspace_trust_get", {}],
      ["workspace_trust_set_enforce", { enforce: false }],
    ])
  })

  it("asks the Host the work runs on, never an ambiguous route (B11)", async () => {
    call.mockResolvedValue(status(false))
    await getHostTrustStatus("/repo/src")
    await grantHostTrust("/repo")
    await revokeHostTrust("/repo")
    await getHostTrustListing()
    await setHostTrustEnforced(true)
    expect(targets).toEqual(["execution", "execution", "execution", "execution", "execution"])
  })

  it("lets a refused change reach the caller", async () => {
    call.mockRejectedValueOnce(new Error("trusted-folders.json cannot be used"))
    await expect(grantHostTrust("/repo")).rejects.toThrow(/cannot be used/)
  })
})

describe("trust changes", () => {
  it("tell listeners after a grant, a revocation or a switch, not after a read or a refusal", async () => {
    const heard = jest.fn()
    const stop = onHostTrustChange(heard)
    const before = hostTrustVersion()
    call.mockResolvedValue({})
    await grantHostTrust("/a")
    await revokeHostTrust("/a")
    await setHostTrustEnforced(true)
    await getHostTrustListing()
    await getHostTrustStatus("/a")
    expect(heard).toHaveBeenCalledTimes(3)
    expect(hostTrustVersion()).toBe(before + 3)
    call.mockRejectedValueOnce(new Error("refused"))
    await expect(grantHostTrust("/a")).rejects.toThrow("refused")
    expect(heard).toHaveBeenCalledTimes(3)
    expect(hostTrustVersion()).toBe(before + 3)
    stop()
    await grantHostTrust("/a")
    expect(heard).toHaveBeenCalledTimes(3)
  })

  it("keep telling the others when one listener throws", async () => {
    const second = jest.fn()
    const stops = [
      onHostTrustChange(() => {
        throw new Error("boom")
      }),
      onHostTrustChange(second),
    ]
    call.mockResolvedValue({})
    await expect(grantHostTrust("/a")).resolves.toEqual({})
    expect(second).toHaveBeenCalledTimes(1)
    for (const stop of stops) stop()
  })
})

describe("watching the Host's trust file (B12)", () => {
  const listing = (folders: string[], grants: Record<string, string> = {}) => ({
    file: "/home/.cognia/trusted-folders.json",
    enforce: true,
    folders,
    grants,
  })
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }

  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it("tells listeners about a change another writer made, once, within the watch interval", async () => {
    call.mockResolvedValue(listing(["/repo"], { "/repo": "a" }))
    const heard = jest.fn()
    const stop = onHostTrustChange(heard)
    await flush()
    expect(call).toHaveBeenCalledWith("workspace_trust_get", {})
    jest.advanceTimersByTime(HOST_TRUST_WATCH_MS)
    await flush()
    expect(heard).not.toHaveBeenCalled()
    const version = hostTrustVersion()
    // The CLI revokes the folder.
    call.mockResolvedValue(listing([]))
    jest.advanceTimersByTime(HOST_TRUST_WATCH_MS)
    await flush()
    expect(heard).toHaveBeenCalledTimes(1)
    expect(hostTrustChangedFolders(version)).toEqual(["/repo"])
    jest.advanceTimersByTime(HOST_TRUST_WATCH_MS)
    await flush()
    expect(heard).toHaveBeenCalledTimes(1)
    stop()
  })

  it("sees a revocation and a new grant of the same folder as a change", async () => {
    call.mockResolvedValue(listing(["/repo"], { "/repo": "a" }))
    const heard = jest.fn()
    const stop = onHostTrustChange(heard)
    await flush()
    call.mockResolvedValue(listing(["/repo"], { "/repo": "b" }))
    await checkHostTrustNow()
    expect(heard).toHaveBeenCalledTimes(1)
    stop()
  })

  it("reads again when the window comes back to the foreground", async () => {
    call.mockResolvedValue(listing(["/repo"]))
    const heard = jest.fn()
    const stop = onHostTrustChange(heard)
    await flush()
    call.mockResolvedValue(listing([]))
    window.dispatchEvent(new Event("focus"))
    await flush()
    expect(heard).toHaveBeenCalledTimes(1)
    stop()
  })

  it("tells listeners when another Host starts answering, without a stale read leaking in", async () => {
    let resolveOld: (value: unknown) => void = () => undefined
    call.mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
    const heard = jest.fn()
    const stop = onHostTrustChange(heard)
    call.mockResolvedValue(listing(["/remote"]))
    for (const listener of routingListeners) listener({})
    expect(heard).toHaveBeenCalledTimes(1)
    await flush()
    // The old Host's answer arrives late and is dropped.
    resolveOld(listing([]))
    await flush()
    call.mockResolvedValue(listing(["/remote"]))
    jest.advanceTimersByTime(HOST_TRUST_WATCH_MS)
    await flush()
    expect(heard).toHaveBeenCalledTimes(1)
    stop()
  })

  it("does not double-report this app's own change, and stops watching with the last listener", async () => {
    call.mockResolvedValue(listing(["/repo"], { "/repo": "a" }))
    const heard = jest.fn()
    const stop = onHostTrustChange(heard)
    await flush()
    call.mockResolvedValue(listing([]))
    await revokeHostTrust("/repo")
    await flush()
    jest.advanceTimersByTime(HOST_TRUST_WATCH_MS)
    await flush()
    expect(heard).toHaveBeenCalledTimes(1)
    stop()
    call.mockClear()
    jest.advanceTimersByTime(HOST_TRUST_WATCH_MS * 3)
    await flush()
    expect(call).not.toHaveBeenCalled()
    expect(routingListeners.size).toBe(0)
  })
})
