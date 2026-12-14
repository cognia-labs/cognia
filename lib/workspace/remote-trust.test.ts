const mockCallHostAdmin = jest.fn()
jest.mock("@/lib/tauri/host-admin-target", () => ({
  callHostAdmin: (...args: unknown[]) => mockCallHostAdmin(...args),
}))
const mockHostListeners = new Set<() => void>()
jest.mock("@/lib/workspace/host-trust", () => ({
  onHostTrustChange: (listener: () => void) => {
    mockHostListeners.add(listener)
    return () => mockHostListeners.delete(listener)
  },
}))

import {
  REMOTE_TRUST_SCHEME,
  RemoteTrustKeyError,
  getRemoteTrustStatus,
  getSelfTrustListing,
  grantRemoteTrust,
  isRemotePathWithin,
  isRemoteTrustKey,
  normalizeRemoteRoot,
  onRemoteTrustChange,
  parseRemoteTrustKey,
  remoteTrustKey,
  remoteTrustVersion,
  revokeRemoteTrust,
} from "./remote-trust"

beforeEach(() => {
  mockCallHostAdmin.mockReset()
  mockHostListeners.clear()
})

describe("normalizeRemoteRoot", () => {
  it("normalizes an absolute path and refuses a relative one, `..` and control characters", () => {
    expect(normalizeRemoteRoot("/srv//app/./")).toBe("/srv/app")
    expect(normalizeRemoteRoot("/")).toBe("/")
    expect(normalizeRemoteRoot("srv/app")).toBeNull()
    expect(normalizeRemoteRoot("/srv/../etc")).toBeNull()
    expect(normalizeRemoteRoot("/srv/a\u0000b")).toBeNull()
  })

  it("answers containment by segment, not by prefix", () => {
    expect(isRemotePathWithin("/srv/app", "/srv/app")).toBe(true)
    expect(isRemotePathWithin("/srv/app", "/srv/app/src")).toBe(true)
    expect(isRemotePathWithin("/srv/app", "/srv/application")).toBe(false)
    expect(isRemotePathWithin("/", "/anything")).toBe(true)
  })
})

describe("remoteTrustKey", () => {
  it("spells the key the Host's trust file reads (crates/cognia-hooks/src/trust/remote.rs)", () => {
    expect(
      remoteTrustKey({
        profileId: "ssh-1",
        hostKeyFingerprints: ["SHA256:old"],
        remoteRoot: "/srv/app",
      })
    ).toBe("ssh-remote://ssh-1/SHA256:old/srv/app")
  })

  it("is the same for any order or repetition of the pinned keys", () => {
    const a = remoteTrustKey({
      profileId: "p",
      hostKeyFingerprints: ["SHA256:b", "SHA256:a", "SHA256:a"],
      remoteRoot: "/x/",
    })
    const b = remoteTrustKey({
      profileId: "p",
      hostKeyFingerprints: [" SHA256:a", "SHA256:b"],
      remoteRoot: "/x",
    })
    expect(a).toBe(b)
    expect(a).toBe("ssh-remote://p/SHA256:a,SHA256:b/x")
  })

  it("escapes a slash or percent in the profile id and round-trips through the parser", () => {
    const key = remoteTrustKey({
      profileId: "team/ssh%1",
      hostKeyFingerprints: ["SHA256:k"],
      remoteRoot: "/home/u/repo",
    })
    expect(key.startsWith(REMOTE_TRUST_SCHEME)).toBe(true)
    expect(key).toContain("team%2Fssh%251")
    expect(isRemoteTrustKey(key)).toBe(true)
    expect(parseRemoteTrustKey(key)).toEqual({
      profileId: "team/ssh%1",
      hostKeyFingerprints: ["SHA256:k"],
      remoteRoot: "/home/u/repo",
    })
  })

  it("roots at `/` as well", () => {
    const key = remoteTrustKey({ profileId: "p", hostKeyFingerprints: ["f"], remoteRoot: "/" })
    expect(key).toBe("ssh-remote://p/f/")
    expect(parseRemoteTrustKey(key)?.remoteRoot).toBe("/")
  })

  it("refuses a key without a profile, a pinned key or an absolute root", () => {
    expect(() =>
      remoteTrustKey({ profileId: " ", hostKeyFingerprints: ["f"], remoteRoot: "/x" })
    ).toThrow(RemoteTrustKeyError)
    expect(() =>
      remoteTrustKey({ profileId: "p", hostKeyFingerprints: [], remoteRoot: "/x" })
    ).toThrow(/host key/)
    expect(() =>
      remoteTrustKey({ profileId: "p", hostKeyFingerprints: ["f"], remoteRoot: "x" })
    ).toThrow(/absolute/)
  })

  it("reads nothing from a local path or a malformed key", () => {
    expect(parseRemoteTrustKey("/home/u/repo")).toBeNull()
    expect(isRemoteTrustKey("/home/u/repo")).toBe(false)
    expect(parseRemoteTrustKey("ssh-remote://p")).toBeNull()
    expect(parseRemoteTrustKey("ssh-remote://p/f")).toBeNull()
    expect(parseRemoteTrustKey("ssh-remote://p%zz/f/x")).toBeNull()
    expect(parseRemoteTrustKey("ssh-remote://p/f/../etc")).toBeNull()
  })
})

describe("the Host's trust file", () => {
  const KEY = "ssh-remote://ssh-1/SHA256:old/srv/app"

  it("asks this desktop's own Host, never the one the window drives", async () => {
    mockCallHostAdmin.mockResolvedValue({ path: KEY, restricted: false })
    await getRemoteTrustStatus(KEY)
    expect(mockCallHostAdmin).toHaveBeenLastCalledWith("self", "workspace_trust_status", {
      path: KEY,
    })
    await getSelfTrustListing()
    expect(mockCallHostAdmin).toHaveBeenLastCalledWith("self", "workspace_trust_get", {})
  })

  it("treats an unanswered status question as restricted, with the reason", async () => {
    mockCallHostAdmin.mockRejectedValue(new Error("Host down"))
    await expect(getRemoteTrustStatus(KEY)).resolves.toMatchObject({
      restricted: true,
      error: "Host down",
    })
  })

  it("announces its own grants and revocations, and the Host watcher's changes", async () => {
    const heard = jest.fn()
    const stop = onRemoteTrustChange(heard)
    const before = remoteTrustVersion()
    mockCallHostAdmin.mockResolvedValue({ path: KEY, restricted: false })
    await grantRemoteTrust(KEY)
    expect(mockCallHostAdmin).toHaveBeenLastCalledWith("self", "workspace_trust_grant", {
      path: KEY,
    })
    mockCallHostAdmin.mockResolvedValue({ removed: [KEY], status: {} })
    await revokeRemoteTrust(KEY)
    expect(mockCallHostAdmin).toHaveBeenLastCalledWith("self", "workspace_trust_revoke", {
      path: KEY,
    })
    expect(heard).toHaveBeenCalledTimes(2)
    expect(remoteTrustVersion()).toBe(before + 2)
    for (const listener of [...mockHostListeners]) listener()
    expect(heard).toHaveBeenCalledTimes(3)
    stop()
    expect(mockHostListeners.size).toBe(0)
  })

  it("does not announce a grant that failed", async () => {
    const heard = jest.fn()
    const stop = onRemoteTrustChange(heard)
    mockCallHostAdmin.mockRejectedValue(new Error("denied"))
    await expect(grantRemoteTrust(KEY)).rejects.toThrow("denied")
    expect(heard).not.toHaveBeenCalled()
    stop()
  })
})
