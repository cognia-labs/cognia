import type { SshHostProfile } from "./ssh-profiles"
import {
  RemoteWorkspaceTrustChangeError,
  pinnedHostKeyFingerprints,
  resolveRemoteWorkspaceTrust,
  revokeRemoteWorkspaceTrust,
  trustRemoteWorkspace,
  type SshWorkspaceTrustDeps,
} from "./ssh-workspace-trust"

const PROFILE = {
  id: "ssh-1",
  name: "Build",
  host: "Build.Example",
  port: 2222,
  username: "u",
  authMethod: "agent",
} as SshHostProfile

function makeDeps(initial: string[]) {
  let pinned = initial
  const granted = new Set<string>()
  const deps: SshWorkspaceTrustDeps & { repin: (next: string[]) => void } = {
    listHostKeys: jest.fn(async () => [
      ...pinned.map((fingerprint) => ({
        host: "build.example",
        port: 2222,
        keyType: "ssh-ed25519",
        fingerprint,
      })),
      // Another server's key, and the same host on another port: not this one's.
      { host: "other.example", port: 2222, keyType: "ssh-ed25519", fingerprint: "SHA256:other" },
      { host: "build.example", port: 22, keyType: "ssh-ed25519", fingerprint: "SHA256:port22" },
    ]),
    status: jest.fn(async (key: string) => ({
      path: key,
      canonical: key,
      root: key,
      enforce: true,
      restricted: !granted.has(key),
    })),
    grant: jest.fn(async (key: string) => {
      granted.add(key)
      return { path: key, canonical: key, root: key, enforce: true, restricted: false }
    }),
    revoke: jest.fn(async (key: string) => {
      granted.delete(key)
      return { removed: [key] }
    }),
    repin: (next) => {
      pinned = next
    },
  }
  return deps
}

describe("pinnedHostKeyFingerprints", () => {
  it("keeps the profile's server and port only, deduplicated and sorted", () => {
    expect(
      pinnedHostKeyFingerprints({ host: " build.EXAMPLE ", port: 2222 }, [
        { host: "build.example", port: 2222, keyType: "a", fingerprint: "SHA256:b" },
        { host: "build.example", port: 2222, keyType: "b", fingerprint: "SHA256:a" },
        { host: "build.example", port: 2222, keyType: "c", fingerprint: "SHA256:b" },
        { host: "build.example", port: 22, keyType: "a", fingerprint: "SHA256:c" },
      ])
    ).toEqual(["SHA256:a", "SHA256:b"])
  })

  it("defaults a missing port to 22", () => {
    expect(
      pinnedHostKeyFingerprints({ host: "h", port: 0 }, [
        { host: "h", port: 22, keyType: "a", fingerprint: "SHA256:x" },
      ])
    ).toEqual(["SHA256:x"])
  })
})

describe("remote workspace trust", () => {
  it("is restricted until granted, then trusted under the keys pinned now", async () => {
    const deps = makeDeps(["SHA256:old"])
    expect(await resolveRemoteWorkspaceTrust(PROFILE, "/srv/app", deps)).toMatchObject({
      state: "restricted",
      key: "ssh-remote://ssh-1/SHA256:old/srv/app",
      fingerprints: ["SHA256:old"],
    })
    expect((await trustRemoteWorkspace(PROFILE, "/srv/app", deps)).state).toBe("trusted")
    expect((await resolveRemoteWorkspaceTrust(PROFILE, "/srv/app", deps)).state).toBe("trusted")
  })

  it("reads the pinned keys at every question: a key changed after the grant is untrusted", async () => {
    const deps = makeDeps(["SHA256:old"])
    await trustRemoteWorkspace(PROFILE, "/srv/app", deps)
    deps.repin(["SHA256:new"])
    const after = await resolveRemoteWorkspaceTrust(PROFILE, "/srv/app", deps)
    expect(after).toMatchObject({
      state: "restricted",
      key: "ssh-remote://ssh-1/SHA256:new/srv/app",
    })
    expect(deps.listHostKeys).toHaveBeenCalledTimes(2)
  })

  it("is unpinned, and cannot be trusted or revoked, before any key is pinned", async () => {
    const deps = makeDeps([])
    expect(await resolveRemoteWorkspaceTrust(PROFILE, "/srv/app", deps)).toMatchObject({
      state: "unpinned",
      key: null,
    })
    await expect(trustRemoteWorkspace(PROFILE, "/srv/app", deps)).rejects.toMatchObject({
      code: "unpinned",
    })
    await expect(revokeRemoteWorkspaceTrust(PROFILE, "/srv/app", deps)).rejects.toBeInstanceOf(
      RemoteWorkspaceTrustChangeError
    )
    expect(deps.grant).not.toHaveBeenCalled()
  })

  it("is unavailable when known_hosts or the Host cannot be asked", async () => {
    const deps = makeDeps(["SHA256:old"])
    ;(deps.listHostKeys as jest.Mock).mockRejectedValueOnce(new Error("no known_hosts"))
    expect(await resolveRemoteWorkspaceTrust(PROFILE, "/srv/app", deps)).toMatchObject({
      state: "unavailable",
      error: "no known_hosts",
    })
    ;(deps.status as jest.Mock).mockResolvedValueOnce({ restricted: true, error: "Host down" })
    expect(await resolveRemoteWorkspaceTrust(PROFILE, "/srv/app", deps)).toMatchObject({
      state: "unavailable",
      error: "Host down",
    })
  })

  it("refuses a root it cannot spell a key for", async () => {
    const deps = makeDeps(["SHA256:old"])
    expect((await resolveRemoteWorkspaceTrust(PROFILE, "relative", deps)).state).toBe("unavailable")
    await expect(trustRemoteWorkspace(PROFILE, "relative", deps)).rejects.toMatchObject({
      code: "unavailable",
    })
  })

  it("revokes under the keys pinned now", async () => {
    const deps = makeDeps(["SHA256:old"])
    await trustRemoteWorkspace(PROFILE, "/srv/app", deps)
    expect(await revokeRemoteWorkspaceTrust(PROFILE, "/srv/app", deps)).toEqual([
      "ssh-remote://ssh-1/SHA256:old/srv/app",
    ])
    expect((await resolveRemoteWorkspaceTrust(PROFILE, "/srv/app", deps)).state).toBe("restricted")
  })
})
