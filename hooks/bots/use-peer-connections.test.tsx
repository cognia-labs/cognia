/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { act, renderHook, waitFor } from "@testing-library/react"

import { getPeerRoute, settlePeerRequest, writePeerRoute } from "@/lib/db/peer-messages"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"

import { usePeerConnections } from "./use-peer-connections"

const squad = (id: string, projectId = "w1") => ({ id, name: id.toUpperCase(), projectId })
const message = (id: string, createdAt: number, patch: object) =>
  getDb().peerMessages.put({
    id,
    kind: "request",
    status: "running",
    revision: 1,
    fromKey: "squad:a",
    fromName: "A",
    toKey: "squad:b",
    toName: "B",
    subject: id,
    text: "",
    materials: [],
    depth: 1,
    createdAt,
    ...patch,
  } as never)

beforeEach(async () => {
  __resetDbForTesting()
  const db = getDb()
  await Promise.all([db.peerRoutes.clear(), db.peerMessages.clear(), db.botInstallations.clear()])
  useAgentTeamStore.setState({
    teams: { a: squad("a"), b: squad("b"), c: squad("c"), far: squad("far", "w2") },
    teammates: {},
  } as never)
})

const mount = async () => {
  const view = renderHook(() => usePeerConnections("squad:a"))
  await waitFor(() => expect(view.result.current.loading).toBe(false))
  return view
}

it("offers the others of the same workspace, once per direction", async () => {
  const { result } = await mount()
  expect(result.current.self?.name).toBe("A")
  expect(result.current.candidates.out.map(({ id }) => id)).toEqual(["b", "c"])

  // Granting from this page grants this side only, and names the workspace.
  await act(() => result.current.change("out", "squad:b", { sendAllowed: true }))
  await waitFor(() => expect(result.current.connections.out).toHaveLength(1))
  expect(result.current.connections.out[0]).toMatchObject({
    otherKey: "squad:b",
    open: false,
    waitsForOther: true,
  })
  expect(result.current.candidates.out.map(({ id }) => id)).toEqual(["c"])
  expect(result.current.candidates.in.map(({ id }) => id)).toEqual(["b", "c"])
  expect((await getPeerRoute("squad:a", "squad:b"))?.workspaceId).toBe("w1")

  await act(() => result.current.change("out", "squad:b", { receiveAllowed: true }))
  await waitFor(() => expect(result.current.connections.out[0]?.open).toBe(true))

  await act(() => result.current.change("in", "squad:c", { receiveAllowed: true }))
  await waitFor(() => expect(result.current.connections.in).toHaveLength(1))
  expect((await getPeerRoute("squad:c", "squad:a"))?.receiveAllowedAt).toBeDefined()
})

it("keeps a connection to a deleted Squad visible, and follows a rename", async () => {
  await writePeerRoute({
    fromKey: "squad:b",
    toKey: "squad:a",
    workspaceId: "w1",
    change: { sendAllowed: true },
  })
  const { result } = await mount()
  expect(result.current.connections.in[0]).toMatchObject({ waitsForOther: false })
  act(() =>
    useAgentTeamStore.setState((state) => ({
      teams: { ...state.teams, b: { ...state.teams.b!, name: "Renamed" } },
    }))
  )
  await waitFor(() => expect(result.current.connections.in[0]?.other?.name).toBe("Renamed"))
  act(() =>
    useAgentTeamStore.setState((state) => ({ teams: { a: state.teams.a!, c: state.teams.c! } }))
  )
  await waitFor(() => expect(result.current.connections.in[0]?.other).toBeUndefined())
})

it("shows what was sent and received, the answer with its request", async () => {
  await message("asked", 1, {})
  await message("told", 2, {
    kind: "notice",
    status: "stored",
    fromKey: "squad:b",
    toKey: "squad:a",
  })
  const { result } = await mount()
  await waitFor(() => expect(result.current.exchanges).toHaveLength(2))
  expect(result.current.exchanges.map((row) => [row.message.id, row.direction])).toEqual([
    ["told", "in"],
    ["asked", "out"],
  ])
  await act(async () => {
    await settlePeerRequest("asked", { outcome: "completed", text: "Done" })
  })
  await waitFor(() => expect(result.current.exchanges[1]?.reply?.text).toBe("Done"))
  expect(result.current.exchanges).toHaveLength(2)
})
