import type { OrgCapabilities, OrgCapabilitiesResult } from "@/lib/collab/capabilities"

import {
  forgetTeamWorkspaces,
  loadTeamWorkspaces,
  resolveTeamFilesSession,
  TEAM_WORKSPACES_FRESH_MS,
  teamFilesSessionFor,
} from "./session"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"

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

const WS = "ws_design"

beforeEach(() => forgetTeamWorkspaces())

describe("teamFilesSessionFor", () => {
  it("speaks for the person through the grant exchange and names its scope", async () => {
    const { server, context } = setup()
    server.seed(WS, "a.txt", new Uint8Array([1]))
    const session = teamFilesSessionFor(context)
    expect(session).toMatchObject({ orgId: ORG, userId: server.userId })
    expect(session.scope).toBe(`https://collab.fake|acct_fake|${ORG}|${server.userId}`)
    expect((await session.client.list(WS)).items.map((item) => item.name)).toEqual(["a.txt"])
    expect(server.requests.some((request) => request.endsWith("/grants"))).toBe(true)
  })
})

describe("resolveTeamFilesSession", () => {
  it("is the session over this Host's collaboration context, or null without one", async () => {
    const { context } = setup()
    const resolved = await resolveTeamFilesSession(async () => context)
    expect(resolved?.context).toBe(context)
    expect(resolved?.session.orgId).toBe(ORG)
    await expect(resolveTeamFilesSession(async () => null)).resolves.toBeNull()
  })
})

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
