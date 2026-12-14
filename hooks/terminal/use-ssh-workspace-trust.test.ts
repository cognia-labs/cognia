/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"

import type { SshHostProfile } from "@/lib/terminal/ssh-profiles"
import type { SshWorkspaceTrustDeps } from "@/lib/terminal/ssh-workspace-trust"
import { useSettingsStore } from "@/stores/settings"

const mockTrustListeners = new Set<() => void>()
jest.mock("@/lib/workspace/remote-trust", () => {
  const actual = jest.requireActual<typeof import("@/lib/workspace/remote-trust")>(
    "@/lib/workspace/remote-trust"
  )
  return {
    ...actual,
    onRemoteTrustChange: (listener: () => void) => {
      mockTrustListeners.add(listener)
      return () => mockTrustListeners.delete(listener)
    },
  }
})

import { useSshWorkspaceTrust } from "./use-ssh-workspace-trust"

const PROFILE: SshHostProfile = {
  id: "ssh-1",
  name: "Build box",
  host: "build.example",
  port: 22,
  username: "deploy",
  authMethod: "agent",
} as SshHostProfile

function setHosts(hosts: SshHostProfile[]) {
  useSettingsStore.setState({ settings: { terminal: { sshHosts: hosts } } } as never)
}

function makeDeps(fingerprints: string[] = ["SHA256:aaa"]) {
  const granted = new Set<string>()
  let pinned = fingerprints
  const deps: SshWorkspaceTrustDeps & { repin: (next: string[]) => void } = {
    listHostKeys: jest.fn(async () =>
      pinned.map((fingerprint) => ({
        host: "build.example",
        port: 22,
        fingerprint,
        keyType: "ssh-ed25519",
      }))
    ) as unknown as SshWorkspaceTrustDeps["listHostKeys"],
    status: jest.fn(async (key: string) => ({
      path: key,
      enforce: true,
      trusted: granted.has(key),
      restricted: !granted.has(key),
      grantId: null,
    })) as unknown as SshWorkspaceTrustDeps["status"],
    grant: jest.fn(async (key: string) => {
      granted.add(key)
      return { path: key, enforce: true, trusted: true, restricted: false, grantId: "g1" }
    }) as unknown as SshWorkspaceTrustDeps["grant"],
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

const BINDING = { profileId: "ssh-1", remoteRoot: "/srv/app" }

beforeEach(() => {
  mockTrustListeners.clear()
  setHosts([PROFILE])
})

describe("useSshWorkspaceTrust", () => {
  it("reads the folder as restricted until it is trusted, then trusted", async () => {
    const deps = makeDeps()
    const { result } = renderHook(() => useSshWorkspaceTrust(BINDING, deps))
    await waitFor(() => expect(result.current.trust?.state).toBe("restricted"))
    expect(result.current.profile?.id).toBe("ssh-1")

    let ok = false
    await act(async () => {
      ok = await result.current.trustFolder()
    })
    expect(ok).toBe(true)
    expect(result.current.trust?.state).toBe("trusted")
    expect(deps.grant).toHaveBeenCalledWith(expect.stringContaining("ssh-remote://ssh-1/"))
  })

  it("revokes and reads the restricted state back", async () => {
    const deps = makeDeps()
    const { result } = renderHook(() => useSshWorkspaceTrust(BINDING, deps))
    await waitFor(() => expect(result.current.trust).not.toBeNull())
    await act(async () => {
      await result.current.trustFolder()
    })
    await act(async () => {
      await result.current.revokeFolder()
    })
    expect(result.current.trust?.state).toBe("restricted")
  })

  it("re-reads when a trust entry changes elsewhere and when the window regains focus", async () => {
    const deps = makeDeps()
    const { result } = renderHook(() => useSshWorkspaceTrust(BINDING, deps))
    await waitFor(() => expect(result.current.trust?.state).toBe("restricted"))
    await act(async () => {
      await result.current.trustFolder()
    })
    // The server's key is re-trusted in a terminal: no trust write happens,
    // but the folder's key is now a different one.
    deps.repin(["SHA256:bbb"])
    act(() => {
      window.dispatchEvent(new Event("focus"))
    })
    await waitFor(() => expect(result.current.trust?.state).toBe("restricted"))
    expect(result.current.trust?.fingerprints).toEqual(["SHA256:bbb"])

    const calls = (deps.status as jest.Mock).mock.calls.length
    act(() => {
      for (const listener of [...mockTrustListeners]) listener()
    })
    await waitFor(() => expect((deps.status as jest.Mock).mock.calls.length).toBe(calls + 1))
  })

  it("says why there is no profile instead of asking the Host", async () => {
    const deps = makeDeps()
    setHosts([])
    const { result, rerender } = renderHook(() => useSshWorkspaceTrust(BINDING, deps))
    expect(result.current.profileProblem).toBe("missing")
    expect(result.current.trust).toBeNull()

    setHosts([{ ...PROFILE, hostScope: "host-2" } as SshHostProfile])
    rerender()
    expect(result.current.profileProblem).toBe("remote-scope")
    expect(deps.listHostKeys).not.toHaveBeenCalled()
  })

  it("reports an unpinned server and refuses to trust it", async () => {
    const deps = makeDeps([])
    const { result } = renderHook(() => useSshWorkspaceTrust(BINDING, deps))
    await waitFor(() => expect(result.current.trust?.state).toBe("unpinned"))
    let ok = true
    await act(async () => {
      ok = await result.current.trustFolder()
    })
    expect(ok).toBe(false)
    expect(result.current.error).toMatch(/host key/)
    expect(deps.grant).not.toHaveBeenCalled()
  })

  it("does nothing without a binding", () => {
    const deps = makeDeps()
    const { result } = renderHook(() => useSshWorkspaceTrust(null, deps))
    expect(result.current.profileProblem).toBeNull()
    expect(result.current.trust).toBeNull()
    expect(deps.listHostKeys).not.toHaveBeenCalled()
  })
})
