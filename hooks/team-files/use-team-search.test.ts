/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { TeamFilesClient } from "@/lib/team-files/client"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import { TEAM_SEARCH_PAGE_LIMIT, useTeamSearch, type TeamSearchInput } from "./use-team-search"

const ORG = "org_acme00000000000000000"
const WS = "ws_design"
const bytes = new Uint8Array([1])

function setup(files: readonly string[] = ["Docs/plan.md"]) {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [
      { id: WS, name: "Design", role: "maintainer" },
      { id: "ws_ops", name: "Ops", role: "member" },
    ],
  })
  const seeded = files.map((path) => server.seed(WS, path, bytes))
  const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  const search = (input: Partial<TeamSearchInput> = {}) =>
    renderHook((props: TeamSearchInput) => useTeamSearch(props), {
      initialProps: {
        client,
        workspaceId: WS,
        scope: "workspace",
        query: "plan",
        position: "1",
        debounceMs: 0,
        ...input,
      },
    })
  const input = (next: Partial<TeamSearchInput> = {}): TeamSearchInput => ({
    client,
    workspaceId: WS,
    scope: "workspace",
    query: "plan",
    position: "1",
    debounceMs: 0,
    ...next,
  })
  const asked = () => server.requests.filter((request) => request.includes("/search?"))
  return { server, client, seeded, search, input, asked }
}

const paths = (result: { current: ReturnType<typeof useTeamSearch> }) =>
  result.current.hits?.map((hit) => hit.entry?.path ?? hit.folder?.path)

describe("useTeamSearch", () => {
  it("asks nothing without a query, and waits until a listing has said where the files stand", async () => {
    const { search, input, asked } = setup()
    const { result, rerender } = search({ query: "" })
    rerender(input({ position: null }))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
    expect(asked()).toEqual([])
    expect(result.current.hits).toBeUndefined()
    rerender(input({ position: "7", seq: 7 }))
    await waitFor(() => expect(paths(result)).toEqual(["Docs/plan.md"]))
    expect(result.current.seq).toBe(7)
  })

  it("reads the matches again when the files moved on, keeping them on screen meanwhile", async () => {
    const { client, seeded, search, input, asked } = setup()
    const { result, rerender } = search()
    await waitFor(() => expect(paths(result)).toEqual(["Docs/plan.md"]))
    await client.move(WS, seeded[0]!.id, "Docs/plan final.md", { baseRevision: 1 })
    rerender(input({ position: "2" }))
    expect(paths(result)).toEqual(["Docs/plan.md"])
    await waitFor(() => expect(paths(result)).toEqual(["Docs/plan final.md"]))
    rerender(input({ position: "2" }))
    expect(asked()).toHaveLength(2)
  })

  it("reads again as many matches as were on screen, in one answer", async () => {
    const count = TEAM_SEARCH_PAGE_LIMIT + 30
    const { search, input, asked } = setup(
      Array.from({ length: count }, (_, index) => `plan-${String(index).padStart(3, "0")}.md`)
    )
    const { result, rerender } = search()
    await waitFor(() => expect(result.current.hits).toHaveLength(TEAM_SEARCH_PAGE_LIMIT))
    expect(result.current.hasMore).toBe(true)
    await act(() => result.current.loadMore())
    expect(result.current.hits).toHaveLength(count)
    expect(result.current.hasMore).toBe(false)

    const before = asked().length
    rerender(input({ position: "2" }))
    await waitFor(() => expect(asked()).toHaveLength(before + 1))
    await waitFor(() => expect(result.current.hits).toHaveLength(count))
    expect(asked().at(-1)).toContain("limit=200")
  })

  it("keeps the matches when a later read fails, and reads again when asked", async () => {
    const { server, search, input } = setup()
    const { result, rerender } = search()
    await waitFor(() => expect(paths(result)).toEqual(["Docs/plan.md"]))
    server.failNext(1, 503, /\/search\?/)
    rerender(input({ position: "2" }))
    await waitFor(() => expect(result.current.error).toBe("team_files_unavailable"))
    expect(paths(result)).toEqual(["Docs/plan.md"])
    act(() => result.current.reload())
    await waitFor(() => expect(result.current.error).toBeUndefined())
  })

  it("drops the matches when they are not this person's to see any more", async () => {
    const { server, search, input } = setup()
    const { result, rerender } = search()
    await waitFor(() => expect(paths(result)).toEqual(["Docs/plan.md"]))
    server.failNext(1, 403, /\/search\?/)
    rerender(input({ position: "2" }))
    await waitFor(() => expect(result.current.error).toBe("team_files_forbidden"))
    expect(result.current.hits).toBeUndefined()
  })

  it("starts over for another query and another scope, and lets no late answer in", async () => {
    const { server, client, search, input } = setup(["Docs/plan.md", "Docs/notes.md"])
    server.seed("ws_ops", "Runbooks/plan.md", bytes)
    let finishOld!: () => void
    const searchWorkspace = client.searchWorkspace.bind(client)
    jest.spyOn(client, "searchWorkspace").mockImplementationOnce(async (workspaceId, options) => {
      const page = await searchWorkspace(workspaceId, { ...options, signal: undefined })
      await new Promise<void>((resolve) => (finishOld = resolve))
      return page
    })
    const { result, rerender } = search()
    await waitFor(() => expect(finishOld).toBeDefined())
    rerender(input({ query: "notes" }))
    await waitFor(() => expect(paths(result)).toEqual(["Docs/notes.md"]))
    await act(async () => finishOld())
    expect(paths(result)).toEqual(["Docs/notes.md"])

    rerender(input({ scope: "org" }))
    expect(result.current.hits).toBeUndefined()
    await waitFor(() =>
      expect(result.current.hits?.map((hit) => hit.workspaceId).sort()).toEqual([WS, "ws_ops"])
    )
  })
})
