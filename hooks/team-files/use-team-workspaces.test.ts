import { act, renderHook, waitFor } from "@testing-library/react"

import type { OrgCapabilities, OrgCapabilitiesResult } from "@/lib/collab/capabilities"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { notifyCollabScopeChanged } from "@/lib/collab/scope-events"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import {
  forgetTeamWorkspaces,
  loadTeamWorkspaces,
  TEAM_WORKSPACES_FRESH_MS,
  useTeamWorkspaces,
} from "./use-team-workspaces"

const ORG = "org_acme00000000000000000"

function ready(state: string, role: string | null): OrgCapabilitiesResult {
  return {
    status: "ready",
    capabilities: {
      features: { "team-files": { state } },
      standing: { workspaceRole: role },
    } as unknown as OrgCapabilities,
  }
}

function setup() {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [
      { id: "ws_ops", name: "Ops" },
      { id: "ws_design", name: "Design" },
      { id: "ws_off", name: "Off" },
      { id: "ws_hidden", name: "Hidden" },
      { id: "ws_unknown", name: "Unknown" },
    ],
  })
  const context = server.collabContext()
  const fetchCapabilities = jest.fn(
    async (_client: unknown, input: { workspaceId: string }): Promise<OrgCapabilitiesResult> => {
      switch (input.workspaceId) {
        case "ws_ops":
          return ready("read-only", "viewer")
        case "ws_design":
          return ready("available", "maintainer")
        case "ws_off":
          return ready("off", "member")
        case "ws_hidden":
          return { status: "hidden" }
        default:
          throw new Error("old server")
      }
    }
  )
  return { server, context, fetchCapabilities }
}

beforeEach(() => forgetTeamWorkspaces())

describe("loadTeamWorkspaces", () => {
  it("lists the workspaces with team files, sorted, minus off and hidden, keeping unknown ones", async () => {
    const { context, fetchCapabilities } = setup()
    await expect(loadTeamWorkspaces(context, { fetchCapabilities })).resolves.toEqual([
      { id: "ws_design", name: "Design", role: "maintainer", featureState: "available" },
      { id: "ws_ops", name: "Ops", role: "viewer", featureState: "read-only" },
      { id: "ws_unknown", name: "Unknown", role: null, featureState: null },
    ])
  })

  it("reuses a fresh list, shares one in flight and reads again once it is old", async () => {
    const { server, context, fetchCapabilities } = setup()
    let now = 1_000
    const deps = { fetchCapabilities, now: () => now }
    const reads = () => server.requests.filter((request) => request.endsWith("/workspaces")).length
    await Promise.all([loadTeamWorkspaces(context, deps), loadTeamWorkspaces(context, deps)])
    expect(reads()).toBe(1)
    now += TEAM_WORKSPACES_FRESH_MS - 1
    await loadTeamWorkspaces(context, deps)
    expect(reads()).toBe(1)
    now += 2
    await loadTeamWorkspaces(context, deps)
    expect(reads()).toBe(2)
  })

  it("keeps lists of different scopes apart", async () => {
    const { context, fetchCapabilities } = setup()
    const other = new FakeTeamFilesServer({ orgId: ORG, workspaces: [{ id: "ws_x", name: "X" }] })
    const otherContext = { ...other.collabContext(), userId: "usr_someone_else" }
    await loadTeamWorkspaces(context, { fetchCapabilities })
    const listed = await loadTeamWorkspaces(otherContext, {
      fetchCapabilities: async () => ready("available", "member"),
    })
    expect(listed.map((workspace) => workspace.id)).toEqual(["ws_x"])
  })
})

describe("useTeamWorkspaces", () => {
  it("says signed-out without a collaboration session", async () => {
    const resolveContext = async () => null
    const { result } = renderHook(() => useTeamWorkspaces({ resolveContext }))
    expect(result.current.view).toEqual({ status: "loading" })
    await waitFor(() => expect(result.current.view).toEqual({ status: "signed-out" }))
  })

  it("lists the workspaces once the session resolves", async () => {
    const { context, fetchCapabilities } = setup()
    const resolveContext = async () => context
    const { result } = renderHook(() => useTeamWorkspaces({ resolveContext, fetchCapabilities }))
    await waitFor(() => expect(result.current.view.status).toBe("ready"))
    expect(result.current.view.status === "ready" && result.current.view.workspaces).toHaveLength(3)
  })

  it("reports a failed read and reads again on Retry", async () => {
    const { context, fetchCapabilities } = setup()
    let fail = true
    const resolveContext = async (): Promise<CurrentCollabContext> => ({
      ...context,
      client: {
        ...context.client,
        baseUrl: context.client.baseUrl,
        listWorkspaces: async (orgId: string) => {
          if (fail) throw new Error("server down")
          return context.client.listWorkspaces(orgId)
        },
      } as unknown as CurrentCollabContext["client"],
    })
    const { result } = renderHook(() => useTeamWorkspaces({ resolveContext, fetchCapabilities }))
    await waitFor(() =>
      expect(result.current.view).toEqual({ status: "error", message: "server down" })
    )
    fail = false
    act(() => result.current.retry())
    await waitFor(() => expect(result.current.view.status).toBe("ready"))
  })

  it("reads again after a collaboration scope change", async () => {
    const { server, context, fetchCapabilities } = setup()
    const resolveContext = async () => context
    const { result } = renderHook(() => useTeamWorkspaces({ resolveContext, fetchCapabilities }))
    await waitFor(() => expect(result.current.view.status).toBe("ready"))
    const before = server.requests.filter((request) => request.endsWith("/workspaces")).length
    act(() => notifyCollabScopeChanged())
    await waitFor(() =>
      expect(server.requests.filter((request) => request.endsWith("/workspaces")).length).toBe(
        before + 1
      )
    )
  })
})
