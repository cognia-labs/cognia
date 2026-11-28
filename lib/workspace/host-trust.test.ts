const call = jest.fn()
jest.mock("@/lib/tauri", () => ({ transport: { call: (...args: unknown[]) => call(...args) } }))

import {
  hostTrustVersion,
  onHostTrustChange,
  getHostTrustListing,
  getHostTrustStatus,
  grantHostTrust,
  isHostTrusted,
  revokeHostTrust,
  setHostTrustEnforced,
} from "./host-trust"

beforeEach(() => call.mockReset())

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
