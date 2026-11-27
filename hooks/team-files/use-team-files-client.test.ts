import { act, renderHook, waitFor } from "@testing-library/react"

import { notifyCollabScopeChanged } from "@/lib/collab/scope-events"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import { teamFilesSessionFor, useTeamFilesSession } from "./use-team-files-client"

const ORG = "org_acme00000000000000000"
const WS = "ws_design"

function setup() {
  const server = new FakeTeamFilesServer({ orgId: ORG, workspaces: [{ id: WS, name: "Design" }] })
  return { server, context: server.collabContext() }
}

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

describe("useTeamFilesSession", () => {
  it("is undefined while resolving, then the session", async () => {
    const { context } = setup()
    const resolveContext = async () => context
    const { result } = renderHook(() => useTeamFilesSession({ resolveContext }))
    expect(result.current).toBeUndefined()
    await waitFor(() => expect(result.current?.orgId).toBe(ORG))
  })

  it("is null without a session or when resolving fails", async () => {
    const none = async () => null
    const { result } = renderHook(() => useTeamFilesSession({ resolveContext: none }))
    await waitFor(() => expect(result.current).toBeNull())

    const broken = async () => {
      throw new Error("keyring locked")
    }
    const { result: failed } = renderHook(() => useTeamFilesSession({ resolveContext: broken }))
    await waitFor(() => expect(failed.current).toBeNull())
  })

  it("resolves again after a collaboration scope change", async () => {
    const { context } = setup()
    const resolveContext = jest.fn(async () => context)
    renderHook(() => useTeamFilesSession({ resolveContext }))
    await waitFor(() => expect(resolveContext).toHaveBeenCalledTimes(1))
    act(() => notifyCollabScopeChanged())
    await waitFor(() => expect(resolveContext).toHaveBeenCalledTimes(2))
  })
})
