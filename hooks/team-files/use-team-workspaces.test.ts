import { act, renderHook, waitFor } from "@testing-library/react"

import type { OrgCapabilities, OrgCapabilitiesResult } from "@/lib/collab/capabilities"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { notifyCollabScopeChanged } from "@/lib/collab/scope-events"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import { forgetTeamWorkspaces } from "@/lib/team-files/session"

import { useTeamWorkspaces } from "./use-team-workspaces"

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
