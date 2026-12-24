/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import {
  clearTeamDispatchContext,
  registerTeamDispatchContext,
} from "@/lib/ai/agent/execution/delegation/dispatch-context-registry"
import { getPeerMessage, settlePeerRequest, writePeerRoute } from "@/lib/db/peer-messages"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import type { ToolCallContext, ToolSurfaceContext } from "@/lib/modules/manifest-types"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"

import { toolFamily } from "./tools"

const mockReconcile = jest.fn().mockResolvedValue(undefined)
jest.mock("./requests", () => ({
  ...jest.requireActual("./requests"),
  reconcilePeerRequests: () => mockReconcile(),
}))

const A = "squad:a" as const
const B = "squad:b" as const
const call = (runId: string): ToolCallContext =>
  ({ sessionId: runId, toolUseId: "t", executionRunId: runId }) as never
const use = (name: string, args: Record<string, unknown> = {}, runId = "turn-a") =>
  toolFamily.run(name, args, call(runId)) as Promise<Record<string, unknown>>
const surface = (session: unknown) =>
  toolFamily.surface({ host: "desktop", session, activeProject: null } as ToolSurfaceContext)
const team = (id: string, name: string, description: string) => ({
  id,
  name,
  description,
  projectId: "w1",
})

async function connect(from: typeof A | typeof B, to: typeof A | typeof B, accepts?: "notices") {
  await writePeerRoute({
    fromKey: from,
    toKey: to,
    workspaceId: "w1",
    change: { sendAllowed: true, receiveAllowed: true, ...(accepts ? { accepts } : {}) },
  })
}

beforeEach(async () => {
  __resetDbForTesting()
  const db = getDb()
  await Promise.all(
    [db.executionRuns, db.agentTeamRuns, db.peerRoutes, db.peerMessages, db.botInstallations].map(
      (table) => table.clear()
    )
  )
  for (const id of ["a", "b"]) {
    await db.executionRuns.bulkPut([
      { id: `execution:team:${id}`, kind: "team", sourceId: `run-${id}` },
      { id: `turn-${id}`, kind: "agent-turn", parentRunId: `execution:team:${id}` },
    ] as never)
    await db.agentTeamRuns.put({ id: `run-${id}`, teamId: id } as never)
  }
  useAgentTeamStore.setState({
    teams: { a: team("a", "Planners", "plans"), b: team("b", "Reviewers", "reviews code") },
    teammates: {
      ma: { id: "ma", teamId: "a", name: "A1", description: "", config: {} },
      mb: {
        id: "mb",
        teamId: "b",
        name: "B1",
        description: "",
        specialization: "Rust",
        config: {},
      },
    },
  } as never)
  mockReconcile.mockClear()
})

describe("who is offered the tools", () => {
  afterEach(() => clearTeamDispatchContext("s"))

  it("a teammate or a Bot's turn, and only once somebody connected it", async () => {
    registerTeamDispatchContext("s", { teamId: "a", teammateId: "ma", teammateName: "A1" })
    expect(await surface({ id: "s" })).toBeNull()
    await connect(A, B)
    expect((await surface({ id: "s" }))!.tools.map(({ name }) => name)).toEqual([
      "peer_list",
      "peer_send",
      "peer_check",
    ])
    // The one that may only be written to can read, and nothing else.
    clearTeamDispatchContext("s")
    registerTeamDispatchContext("s", { teamId: "b", teammateId: "mb", teammateName: "B1" })
    expect((await surface({ id: "s" }))!.tools.map(({ name }) => name)).toEqual(["peer_check"])

    await writePeerRoute({
      fromKey: "bot:i1",
      toKey: B,
      workspaceId: "w1",
      change: { sendAllowed: true, receiveAllowed: true },
    })
    const owner = (key: string) => ({ id: "x", agentTurnOwner: { kind: "bot", id: "d", key } })
    expect(await surface(owner("i1"))).not.toBeNull()
    expect(await surface(owner(JSON.stringify(["i1", "chat:9"])))).not.toBeNull()
    expect(await surface(owner("i2"))).toBeNull()
  })

  it("never a conversation", async () => {
    await connect(A, B)
    expect(await surface({ id: "chat" })).toBeNull()
    expect(await surface(null)).toBeNull()
    await getDb().executionRuns.put({ id: "chat", kind: "agent-turn" } as never)
    expect(await use("peer_send", {}, "chat")).toContain("only available to an agent")
  })
})

it("finds an agent, asks it, and reads the answer when there is one", async () => {
  await connect(A, B)
  expect(await use("peer_list", { need: "review some Rust" })).toEqual({
    agents: [
      {
        id: B,
        name: "Reviewers",
        does: "reviews code",
        capabilities: ["Rust"],
        accepts: "requests and notices",
      },
    ],
  })
  const args = {
    kind: "request",
    to: B,
    subject: "Review",
    text: "Review it",
    materials: [{ name: "big.txt", content: "y".repeat(20_005) }],
  }
  const sent = await use("peer_send", args)
  expect(sent).toMatchObject({ status: "sent", to: "Reviewers" })
  expect(mockReconcile).toHaveBeenCalledTimes(1)
  expect(await use("peer_send", args)).toMatchObject({
    message_id: sent.message_id,
    note: expect.stringContaining("not sent again"),
  })
  const id = sent.message_id as string
  expect(await use("peer_check", { message_id: id })).toEqual({ status: "pending", state: "sent" })

  // The receiver reads the material in parts, by name.
  const first = await use("peer_check", { message_id: id, material: "big.txt" }, "turn-b")
  expect(first).toMatchObject({ next_offset: 20_000 })
  expect(
    await use("peer_check", { message_id: id, material: "big.txt", offset: 20_000 }, "turn-b")
  ).toEqual({ material: "big.txt", content: "yyyyy" })

  setTimeout(() => {
    void settlePeerRequest(id, {
      outcome: "completed",
      text: "Two issues",
      materials: [
        { name: "report.md", mimeType: "text/markdown", bytes: 4, hash: "h", content: "full" },
      ],
    })
  }, 20)
  const answer = await use("peer_check", { message_id: id, wait_seconds: 5 })
  expect(answer).toMatchObject({
    status: "completed",
    message_id: id,
    from: "Reviewers",
    text: "Two issues",
    materials: [{ name: "report.md", mimeType: "text/markdown", bytes: 4 }],
  })
  expect(await use("peer_check", { message_id: id, material: "report.md" })).toEqual({
    material: "report.md",
    content: "full",
  })
})

it("delivers notices once, with a receipt for the sender", async () => {
  await connect(A, B, "notices")
  const sent = await use("peer_send", { kind: "notice", to: B, subject: "FYI", text: "Shipped" })
  expect(sent.status).toBe("delivered")
  const id = sent.message_id as string
  expect(await use("peer_check", { message_id: id })).toEqual({ status: "delivered" })
  expect(await use("peer_check", {}, "turn-b")).toEqual({
    notices: [{ message_id: id, from: "Planners", subject: "FYI", text: "Shipped" }],
  })
  expect(await use("peer_check", {}, "turn-b")).toEqual({ notices: [] })
  expect(await use("peer_check", { message_id: id })).toEqual({ status: "read" })
  expect(mockReconcile).not.toHaveBeenCalled()
})

it("calls a request off, and tells a stranger nothing", async () => {
  await connect(A, B)
  const { message_id: id } = await use("peer_send", {
    kind: "request",
    need: "Rust review",
    subject: "Review",
    text: "Review it",
  })
  await getDb().executionRuns.bulkPut([
    { id: "execution:team:c", kind: "team", sourceId: "run-c" },
    { id: "turn-c", kind: "agent-turn", parentRunId: "execution:team:c" },
  ] as never)
  await getDb().agentTeamRuns.put({ id: "run-c", teamId: "c" } as never)
  expect(await use("peer_check", { message_id: id }, "turn-c")).toMatchObject({
    reason: "not_found",
  })
  expect(await use("peer_check", { message_id: id, cancel: true })).toMatchObject({
    status: "cancelled",
    error: "cancelled_by_sender",
  })
  expect((await getPeerMessage(id as string))!.status).toBe("cancelled")
})

it("says what a refusal means and what to do instead", async () => {
  expect(
    await use("peer_send", { kind: "request", to: B, subject: "Review", text: "Review it" })
  ).toEqual({
    status: "refused",
    reason: "not_allowed",
    detail: expect.stringContaining("a person has not allowed this"),
  })
})
