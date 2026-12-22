import type { TeamFileAccessRequest } from "@/types/team-files"

import { accessRequestHref, loadAccessRequests } from "./access-requests"

const ME = "usr_me"

function request(over: Partial<TeamFileAccessRequest>): TeamFileAccessRequest {
  return {
    id: "tfar_1",
    workspaceId: "ws_1",
    resourceKind: "folder",
    resourceId: "tfd_1",
    resourcePath: "Finance",
    requesterUserId: "usr_bob",
    requestedPermission: "read",
    reason: "",
    status: "pending",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function clientFor(answers: Record<string, TeamFileAccessRequest[] | Error>) {
  return {
    listAccessRequests: jest.fn(async (workspaceId: string) => {
      const answer = answers[workspaceId] ?? []
      if (answer instanceof Error) throw answer
      return answer
    }),
  }
}

const workspace = (id: string, role: "maintainer" | "member" | null = "member") => ({
  id,
  name: `Name of ${id}`,
  role,
})

describe("loadAccessRequests (G03)", () => {
  it("splits what this person decides from what they asked for, across workspaces", async () => {
    const client = clientFor({
      ws_1: [
        request({ id: "late", createdAt: 9 }),
        request({ id: "early", createdAt: 2 }),
        request({ id: "done", status: "approved" }),
      ],
      ws_2: [
        request({ id: "asked", workspaceId: "ws_2", requesterUserId: ME, createdAt: 5 }),
        request({
          id: "refused",
          workspaceId: "ws_2",
          requesterUserId: ME,
          status: "denied",
          createdAt: 7,
        }),
      ],
    })
    const overview = await loadAccessRequests(client, ME, [
      workspace("ws_1", "maintainer"),
      workspace("ws_2"),
    ])
    expect(overview.toReview.map((row) => row.id)).toEqual(["early", "late"])
    expect(overview.toReview[0]!.workspaceName).toBe("Name of ws_1")
    // A member cannot decide their own request.
    expect(overview.mine.map((row) => row.id)).toEqual(["refused", "asked"])
    expect(overview.unread).toEqual([])
  })

  it("names a workspace it could not read, and fails when it could read none", async () => {
    const down = new Error("down")
    const client = clientFor({ ws_1: down, ws_2: [request({ workspaceId: "ws_2" })] })
    const overview = await loadAccessRequests(client, ME, [
      workspace("ws_1"),
      // The server did not say what this person is there; it did send the request.
      workspace("ws_2", null),
    ])
    expect(overview.unread).toEqual(["Name of ws_1"])
    expect(overview.toReview).toHaveLength(1)
    await expect(loadAccessRequests(client, ME, [workspace("ws_1")])).rejects.toBe(down)
    await expect(loadAccessRequests(client, ME, [])).resolves.toEqual({
      toReview: [],
      mine: [],
      unread: [],
    })
  })
})

describe("accessRequestHref", () => {
  const params = (href: string) => new URL(href, "https://cognia.example").searchParams

  it("opens the folder, or the file in its folder", () => {
    expect(params(accessRequestHref(request({ resourcePath: "Finance/Q4" }))!).get("section")).toBe(
      "team:ws_1:Finance%2FQ4"
    )
    const file = params(
      accessRequestHref(
        request({ resourceKind: "entry", resourceId: "tfe_1", resourcePath: "Finance/plan.md" })
      )!
    )
    expect(file.get("section")).toBe("team:ws_1:Finance")
    expect(file.get("item")).toBe("team:ws_1:tfe_1")
  })

  it("has nowhere to go once the resource is gone", () => {
    expect(accessRequestHref(request({ resourcePath: undefined }))).toBeNull()
  })
})
