/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

import { CollabError } from "@/lib/collab/client"
import { parseOrgCapabilities, type OrgCapabilitiesResult } from "@/lib/collab/capabilities"
import { notifyCollabScopeChanged } from "@/lib/collab/scope-events"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import {
  ORG_CAPABILITIES_FRESH_MS,
  __resetOrgCapabilitiesCacheForTesting,
  useOrgCapabilities,
  type UseOrgCapabilitiesDeps,
} from "./use-org-capabilities"

function contextFor(orgId: string, userId = "usr_ada"): CurrentCollabContext {
  return {
    localAccountId: "acct_a",
    orgId,
    userId,
    client: { baseUrl: "https://collab.example" } as CurrentCollabContext["client"],
  }
}

function ready(orgId: string, workspaceId: string | null, role = "member"): OrgCapabilitiesResult {
  return {
    status: "ready",
    capabilities: parseOrgCapabilities(
      {
        schemaVersion: 1,
        orgId,
        workspaceId,
        standing: { orgRole: role, workspaceRole: "member", via: "membership", guest: false },
        actions: ["workspace.read"],
        features: [{ key: "shared-chat", state: "available", reason: null, policyRevision: 1 }],
        evaluatedAt: 1,
      },
      { orgId, workspaceId }
    ),
  }
}

beforeEach(() => {
  __resetOrgCapabilitiesCacheForTesting()
})

describe("useOrgCapabilities", () => {
  it("reports not-configured when there is no collaboration context", async () => {
    const deps: UseOrgCapabilitiesDeps = { resolveContext: async () => null }
    const { result } = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() =>
      expect(result.current).toMatchObject({ status: "unavailable", reason: "not-configured" })
    )
  })

  it("loads the answer for the current scope", async () => {
    const fetch = jest.fn(async () => ready("org_a", "ws_1"))
    const deps: UseOrgCapabilitiesDeps = {
      resolveContext: async () => contextFor("org_a"),
      fetch,
    }
    const { result } = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(fetch).toHaveBeenCalledWith(expect.anything(), { orgId: "org_a", workspaceId: "ws_1" })
  })

  it("maps a 401 to not-signed-in and other failures to error", async () => {
    const signedOut: UseOrgCapabilitiesDeps = {
      resolveContext: async () => contextFor("org_a"),
      fetch: async () => {
        throw new CollabError(401, "not signed in")
      },
    }
    const first = renderHook(() => useOrgCapabilities(null, signedOut))
    await waitFor(() =>
      expect(first.result.current).toMatchObject({
        status: "unavailable",
        reason: "not-signed-in",
      })
    )

    __resetOrgCapabilitiesCacheForTesting()
    const broken: UseOrgCapabilitiesDeps = {
      resolveContext: async () => contextFor("org_a"),
      fetch: async () => {
        throw new Error("boom")
      },
    }
    const second = renderHook(() => useOrgCapabilities(null, broken))
    await waitFor(() =>
      expect(second.result.current).toMatchObject({ status: "error", message: "boom" })
    )
  })

  it("shares one request between components and reuses a fresh answer", async () => {
    const fetch = jest.fn(async () => ready("org_a", "ws_1"))
    const deps: UseOrgCapabilitiesDeps = {
      resolveContext: async () => contextFor("org_a"),
      fetch,
    }
    const one = renderHook(() => useOrgCapabilities("ws_1", deps))
    const two = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() => expect(one.result.current.status).toBe("ready"))
    await waitFor(() => expect(two.result.current.status).toBe("ready"))
    expect(fetch).toHaveBeenCalledTimes(1)

    const three = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() => expect(three.result.current.status).toBe("ready"))
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("asks again on refresh and once the cached answer is stale", async () => {
    let clock = 1_000
    const fetch = jest.fn(async () => ready("org_a", "ws_1"))
    const deps: UseOrgCapabilitiesDeps = {
      resolveContext: async () => contextFor("org_a"),
      fetch,
      now: () => clock,
    }
    const { result } = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(fetch).toHaveBeenCalledTimes(1)

    act(() => result.current.refresh())
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))

    clock += ORG_CAPABILITIES_FRESH_MS + 1
    const later = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
    expect(later.result.current.status).toBe("ready")
  })

  it("re-resolves the scope after an org switch and never shows the old org's answer", async () => {
    let orgId = "org_a"
    let releaseOld: (value: OrgCapabilitiesResult) => void = () => {}
    const fetch = jest.fn(
      (_client: unknown, input: { orgId: string; workspaceId?: string | null }) =>
        input.orgId === "org_a"
          ? new Promise<OrgCapabilitiesResult>((resolve) => {
              releaseOld = resolve
            })
          : Promise.resolve(ready("org_b", null, "admin"))
    )
    const deps: UseOrgCapabilitiesDeps = {
      resolveContext: async () => contextFor(orgId),
      fetch: fetch as unknown as UseOrgCapabilitiesDeps["fetch"],
    }
    const { result } = renderHook(() => useOrgCapabilities(null, deps))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))

    orgId = "org_b"
    act(() => notifyCollabScopeChanged())
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current.status === "ready" && result.current.capabilities.orgId).toBe("org_b")

    // The old org's answer lands late and must not replace the new one.
    await act(async () => releaseOld(ready("org_a", null)))
    expect(result.current.status === "ready" && result.current.capabilities.orgId).toBe("org_b")
  })

  it("keeps a cached answer on screen when a refresh fails, marked stale with when it was confirmed (F07)", async () => {
    let clock = 5_000
    let fail = false
    const fetch = jest.fn(async () => {
      if (fail) throw new Error("offline")
      return ready("org_a", "ws_1")
    })
    const deps: UseOrgCapabilitiesDeps = {
      resolveContext: async () => contextFor("org_a"),
      fetch,
      now: () => clock,
    }
    const { result } = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current).toMatchObject({ confirmedAt: 5_000, refreshError: null })

    fail = true
    clock = 9_000
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current).toMatchObject({ refreshError: "offline" }))
    expect(result.current).toMatchObject({ status: "ready", confirmedAt: 5_000 })
    expect(fetch).toHaveBeenCalledTimes(2)

    // Another subscriber sees the same stale mark and asks again even though
    // the cached answer is still within the fresh window.
    const other = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(other.result.current).toMatchObject({ refreshError: "offline" }))

    // The next success clears the mark and moves the confirmation time.
    fail = false
    clock = 12_000
    act(() => result.current.refresh())
    await waitFor(() =>
      expect(result.current).toMatchObject({ confirmedAt: 12_000, refreshError: null })
    )
  })

  it.each([
    [403, { status: "error", message: "org suspended" }],
    [401, { status: "unavailable", reason: "not-signed-in" }],
  ])("drops a cached answer when a refresh is refused with %s (F07)", async (status, expected) => {
    let refuse = false
    const fetch = jest.fn(async () => {
      if (refuse) throw new CollabError(status, status === 403 ? "org suspended" : "signed out")
      return ready("org_a", "ws_1")
    })
    const deps: UseOrgCapabilitiesDeps = {
      resolveContext: async () => contextFor("org_a"),
      fetch,
    }
    const { result } = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() => expect(result.current.status).toBe("ready"))

    refuse = true
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current).toMatchObject(expected))

    // Nothing cached survives: a fresh mount does not paint the old answer.
    const fresh = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() => expect(fresh.result.current).toMatchObject(expected))
    expect(fresh.result.current.status).not.toBe("ready")
  })

  it("does not repopulate cache with a late stale response after scope invalidation (A02 sibling)", async () => {
    let releaseFirst!: (value: OrgCapabilitiesResult) => void
    let call = 0
    const fetch = jest.fn(() => {
      call += 1
      if (call === 1) {
        return new Promise<OrgCapabilitiesResult>((resolve) => {
          releaseFirst = resolve
        })
      }
      return Promise.resolve(ready("org_a", "ws_1"))
    })
    const deps: UseOrgCapabilitiesDeps = {
      resolveContext: async () => contextFor("org_a"),
      fetch,
    }
    const { result } = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))

    act(() => notifyCollabScopeChanged())
    await waitFor(() => expect(result.current.status).toBe("ready"))
    // Late stale response resolves after scope change and must not clobber cache.
    const stale = ready("org_stale", "ws_1")
    await act(async () => releaseFirst(stale))
    const { result: second } = renderHook(() => useOrgCapabilities("ws_1", deps))
    await waitFor(() => expect(second.current.status).toBe("ready"))
    expect(second.current.status === "ready" && second.current.capabilities.orgId).toBe("org_a")
  })
})
