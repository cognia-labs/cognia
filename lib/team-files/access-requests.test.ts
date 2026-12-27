import type { TeamFileAccessRequest, TeamFileAccessRequestPage } from "@/types/team-files"

import { accessRequestHref, readAccessRequests, type AccessRequestList } from "./access-requests"
import type { TeamFilesClient } from "./client"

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
    listOrgAccessRequests: jest.fn(
      async (
        _options: Parameters<TeamFilesClient["listOrgAccessRequests"]>[0]
      ): Promise<TeamFileAccessRequestPage | null> => null
    ),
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

describe("readAccessRequests", () => {
  it("asks for one page across workspaces, never each workspace (P04)", async () => {
    const client = clientFor({})
    const workspaces = jest.fn(async () => [])
    client.listOrgAccessRequests.mockResolvedValue({
      requests: [
        request({ id: "named", workspaceName: "Finance team" }),
        request({ id: "unnamed", workspaceId: "ws_9" }),
      ],
      total: 700,
      nextCursor: "c2",
    })
    const page = await readAccessRequests(client, {
      list: "review",
      userId: ME,
      workspaces,
      cursor: "c1",
    })
    expect(client.listOrgAccessRequests).toHaveBeenCalledWith({ status: "pending", cursor: "c1" })
    expect(page).toMatchObject({ total: 700, nextCursor: "c2", unread: [] })
    expect(page.requests.map((row) => row.workspaceName)).toEqual(["Finance team", "ws_9"])
    await readAccessRequests(client, { list: "mine", userId: ME, workspaces })
    expect(client.listOrgAccessRequests).toHaveBeenLastCalledWith({ mine: true })
    expect(workspaces).not.toHaveBeenCalled()
    expect(client.listAccessRequests).not.toHaveBeenCalled()
  })

  describe("on a server that answers a workspace at a time (G03)", () => {
    const read = (
      client: ReturnType<typeof clientFor>,
      list: AccessRequestList,
      workspaces: ReturnType<typeof workspace>[]
    ) => readAccessRequests(client, { list, userId: ME, workspaces: async () => workspaces })

    it("splits what this person decides from what they asked for", async () => {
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
      const all = [workspace("ws_1", "maintainer"), workspace("ws_2")]
      const review = await read(client, "review", all)
      expect(review.requests.map((row) => row.id)).toEqual(["early", "late"])
      expect(review.requests[0]!.workspaceName).toBe("Name of ws_1")
      expect(review).toMatchObject({ total: 2, nextCursor: null, unread: [] })
      // A member cannot decide their own request.
      const mine = await read(client, "mine", all)
      expect(mine.requests.map((row) => row.id)).toEqual(["refused", "asked"])
    })

    it("names a workspace it could not read, and fails when it could read none", async () => {
      const down = new Error("down")
      const client = clientFor({ ws_1: down, ws_2: [request({ workspaceId: "ws_2" })] })
      const page = await read(client, "review", [
        workspace("ws_1"),
        // The server did not say what this person is there; it did send the request.
        workspace("ws_2", null),
      ])
      expect(page.unread).toEqual(["Name of ws_1"])
      expect(page.requests).toHaveLength(1)
      await expect(read(client, "review", [workspace("ws_1")])).rejects.toBe(down)
      await expect(read(client, "review", [])).resolves.toMatchObject({ requests: [], unread: [] })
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
    expect(accessRequestHref(request({ resourceTrashed: true }))).toBeNull()
  })
})
