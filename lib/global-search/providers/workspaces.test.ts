import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

import { makeProviderInput, makeTestContext, TEST_NOW, testTranslate } from "../testing"
import { workspacesProvider } from "./workspaces"

const project = (over: Partial<Project>): Project =>
  ({
    id: "p",
    name: "Proj",
    roots: [],
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    createdAt: new Date(TEST_NOW - 10),
    updatedAt: new Date(TEST_NOW - 5),
    lastAccessedAt: new Date(TEST_NOW - 5),
    ...over,
  }) as Project

const workspaces = [
  project({
    id: "p1",
    name: "Cognia",
    roots: [{ path: "/code/cognia", isPrimary: true } as never],
    lastAccessedAt: new Date(TEST_NOW),
  }),
  project({ id: "p2", name: "Cognia archive", isArchived: true }),
  project({
    id: "p3",
    name: "Docs",
    tags: ["writing"],
    description: "prose",
    lastAccessedAt: undefined as never,
    updatedAt: "not-a-date" as never,
  }),
]

describe("workspaces provider", () => {
  it("hides archived workspaces unless is:archived, matches roots and tags", async () => {
    const ctx = makeTestContext({ workspaces, activeProjectId: "p1" })
    const out = await workspacesProvider.search(makeProviderInput("cognia", { ctx }))
    expect(out.items.map((i) => i.id)).toEqual(["workspace:p1"])
    expect(out.items[0]).toMatchObject({
      subtitle: "/code/cognia",
      extra: { current: true, archived: false },
      action: { type: "switch-workspace", projectId: "p1" },
    })
    const archived = await workspacesProvider.search(
      makeProviderInput("is:archived cognia", { ctx })
    )
    expect(archived.items.map((i) => i.id)).toEqual(["workspace:p1", "workspace:p2"])
    expect(archived.items[1]!.extra?.archived).toBe(true)
    const byRoot = await workspacesProvider.search(makeProviderInput("/code", { ctx }))
    expect(byRoot.items[0]!.id).toBe("workspace:p1")
    const byTag = await workspacesProvider.search(makeProviderInput("writing", { ctx }))
    expect(byTag.items[0]!.id).toBe("workspace:p3")
    expect(byTag.items[0]!.timestamp).toBeUndefined()
  })

  it("suggests active workspaces by last access", async () => {
    const ctx = makeTestContext({ workspaces, activeProjectId: null })
    const items = await workspacesProvider.suggest!({
      ctx,
      limit: 5,
      signal: new AbortController().signal,
    })
    expect(items.map((i) => i.id)).toEqual(["workspace:p1", "workspace:p3"])
    expect(items[0]!.extra?.current).toBe(false)
  })

  it("lists shared workspaces beside local ones and opens their read-only view (G01)", async () => {
    const shared = (over: object) => ({
      orgId: "org_a",
      id: "ws_shared",
      name: "Cognia",
      state: "active" as const,
      updatedAt: TEST_NOW,
      fetchedAt: TEST_NOW,
      ...over,
    })
    const ctx = makeTestContext({
      workspaces,
      activeProjectId: "p1",
      sharedWorkspaces: [
        shared({ orgName: "Acme", role: "maintainer" }),
        // The same workspace id in another org is another workspace.
        shared({ orgId: "org_b", state: "retired" }),
        shared({ id: "ws_old", name: "Cognia old", state: "archived" }),
      ],
    })
    const out = await workspacesProvider.search(makeProviderInput("cognia", { ctx }))
    expect(out.items.map((i) => i.id).sort()).toEqual([
      "workspace-shared:org_a:ws_shared",
      "workspace-shared:org_b:ws_shared",
      "workspace:p1",
    ])
    const item = (id: string) => out.items.find((i) => i.id === id)!
    expect(item("workspace-shared:org_a:ws_shared")).toMatchObject({
      kind: "workspace",
      // A page, never `switch-workspace`: the run directory stays where it was.
      action: { type: "navigate", href: "/workspace/shared?org=org_a&id=ws_shared" },
    })
    expect(item("workspace-shared:org_a:ws_shared").subtitle).toContain("Acme")
    expect(item("workspace-shared:org_a:ws_shared").subtitle).toContain(
      testTranslate("workspace.members.role.maintainer")
    )
    expect(item("workspace-shared:org_b:ws_shared").subtitle).toContain(
      testTranslate("workspace.shared.state.retired")
    )

    const archived = await workspacesProvider.search(
      makeProviderInput("is:archived cognia old", { ctx })
    )
    expect(archived.items).toEqual([
      expect.objectContaining({
        id: "workspace-shared:org_a:ws_old",
        extra: { archived: true },
      }),
    ])

    const byOrg = await workspacesProvider.search(makeProviderInput("acme", { ctx }))
    expect(byOrg.items.map((i) => i.id)).toEqual(["workspace-shared:org_a:ws_shared"])
  })
})
