/** @jest-environment jsdom */
const submitUnattendedChatTurn = jest.fn(async (..._args: unknown[]) => "accepted")
jest.mock("@/hooks/chat/chat-send-bridge", () => ({
  submitUnattendedChatTurn: (...args: unknown[]) => submitUnattendedChatTurn(...args),
}))
const character = jest.fn()
jest.mock("@/lib/db/characters", () => ({ resolveCharacterById: () => character() }))
jest.mock("@/lib/db/pet", () => ({ getPetState: jest.fn(), updatePetState: jest.fn() }))
jest.mock("@/lib/db/sessions", () => ({
  getSession: async (id: string) => (id === "gone" ? undefined : { id, characterId: "pet" }),
}))
jest.mock("@/lib/pet/settings", () => ({ petSettingsView: { get: () => null } }))
const sessions: Record<string, { status: string; messages?: unknown[] }> = {}
const listeners = new Set<() => void>()
jest.mock("@/stores/chat/chat-store", () => ({
  useChatStore: {
    getState: () => ({ sessions }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  },
}))
const tasks = [
  { id: "a", name: "Digest", status: "active", nextRunAt: new Date(5), notification: {} },
  {
    id: "m",
    name: "Vacuum",
    status: "active",
    nextRunAt: new Date(6),
    notification: {},
    maintenance: true,
  },
  { id: "off", name: "Quiet", status: "active", notification: { dueReminder: false } },
  { id: "once", name: "Call the bank", status: "expired", notification: {} },
]
const run = (taskId: string, status: string, at: number) => ({
  taskId,
  status,
  startedAt: new Date(at - 1),
  completedAt: new Date(at),
})
const getExecutionsSinceMatching = jest.fn(async (_owns: unknown, _since: string) => [
  run("a", "failed", 30),
  run("once", "completed", 20),
  run("m", "completed", 15),
  run("a", "cancelled", 10),
  run("deleted", "completed", 9),
])
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    getAllTasks: async () => tasks,
    getExecutionsSinceMatching: (...args: [unknown, string]) => getExecutionsSinceMatching(...args),
    getTask: async (id: string) => tasks.find((task) => task.id === id) ?? null,
  },
}))
jest.mock("@/lib/scheduler/maintenance-tasks", () => ({
  isMaintenanceTask: (task: { maintenance?: boolean }) => task.maintenance === true,
}))
const searchWithAppSettings = jest.fn(async (..._args: unknown[]) => ({
  results: [{ title: "T", url: "https://e", content: "c", score: 1 }],
}))
jest.mock("@/lib/search/configured-search", () => ({
  searchWithAppSettings: (...args: unknown[]) => searchWithAppSettings(...args),
}))
const listMemoriesExternal = jest.fn(async (..._args: unknown[]) => ({
  ok: true,
  memories: [{ text: "Follows curling" }],
}))
jest.mock("@/lib/memory/api/read-memory", () => ({
  listMemoriesExternal: (...args: unknown[]) => listMemoriesExternal(...args),
}))
let client: { complete: jest.Mock } | null = {
  complete: jest.fn(async () => '{"topic":"curling"}'),
}
jest.mock("@/lib/ai/generation/agent-backed-client", () => ({
  buildAgentBackedLlmClient: async () => client,
}))

import { DEFAULT_PET_PUSH } from "@cognia/plugin-contract/types/pet/index"
import { PET_PUSH_GRANT, petPushDeps } from "./live"

const state = { watchList: [], declinedTopics: [] } as never
const row = (id: string, state?: string) => ({
  id,
  role: "user",
  metadata: {
    petPush: { kind: "reminder" },
    ...(state ? { chatTurnOutcome: { state, revision: 1, retryable: false } } : {}),
  },
})
const publish = (messages: unknown[]) => {
  sessions.c9 = { status: "idle", messages }
  for (const listener of [...listeners]) listener()
}

describe("the push engine over the app", () => {
  it("speaks with no tools, on the Character's cheap model when it names one", async () => {
    character.mockResolvedValueOnce({
      modelRouting: { utility: "small", utilityProviderId: "gw" },
    })
    await petPushDeps.send("c1", "hi", { kind: "reminder" })
    expect(submitUnattendedChatTurn).toHaveBeenLastCalledWith("c1", "hi", "pet", {
      legKind: "pet",
      capabilityGrants: [PET_PUSH_GRANT],
      metadata: { petPush: { kind: "reminder" } },
      modelOverride: { modelId: "small", providerId: "gw" },
    })
    expect(PET_PUSH_GRANT).toMatchObject({
      tools: { restrictTo: [] },
      mcpServers: { only: [] },
      skills: { only: [] },
      subagents: { only: [] },
    })
    character.mockResolvedValueOnce({})
    await petPushDeps.send("c1", "hi", { kind: "reminder" })
    expect(submitUnattendedChatTurn.mock.calls.at(-1)![3]).not.toHaveProperty("modelOverride")
  })

  it("learns from the row it sent whether the pet answered", async () => {
    const send = async () => {
      sessions.c9 = { status: "idle", messages: [row("old", "completed"), row("new")] }
      const sent = await petPushDeps.send("c9", "hi", { kind: "reminder" })
      if (sent.outcome !== "accepted") throw new Error("not accepted")
      return sent.replied
    }
    const failed = send()
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(listeners.size).toBe(1)
    publish([row("new", "running")])
    publish([row("new", "failed")])
    await expect(failed).resolves.toBe(false)
    expect(listeners.size).toBe(0)

    const told = send()
    await new Promise((resolve) => setTimeout(resolve, 0))
    publish([row("new", "completed")])
    await expect(told).resolves.toBe(true)

    const cleared = send()
    await new Promise((resolve) => setTimeout(resolve, 0))
    publish([])
    await expect(cleared).resolves.toBe(true)

    submitUnattendedChatTurn.mockResolvedValueOnce("busy")
    await expect(petPushDeps.send("c9", "hi", { kind: "reminder" })).resolves.toEqual({
      outcome: "busy",
    })
  })

  it("reads the person's schedule and how today went, without the app's housekeeping", async () => {
    await expect(petPushDeps.agenda()).resolves.toEqual({
      planned: [{ name: "Digest", at: 5 }],
      ran: [
        { name: "Call the bank", at: 20, ok: true },
        { name: "Digest", at: 30, ok: false },
      ],
      waiting: [],
    })
    const since = new Date(getExecutionsSinceMatching.mock.calls[0]![1])
    expect([since.getHours(), since.getMinutes()]).toEqual([0, 0])
    await expect(petPushDeps.dueTask("a")).resolves.toBe("Digest")
    for (const id of ["m", "off", "gone"]) {
      await expect(petPushDeps.dueTask(id)).resolves.toBeNull()
    }
  })

  it("is busy while a turn runs or waits on the person", () => {
    expect(petPushDeps.isBusy("c1")).toBe(false)
    sessions.c1 = { status: "awaiting_approval" }
    expect(petPushDeps.isBusy("c1")).toBe(true)
    expect(petPushDeps.settings()).toBe(DEFAULT_PET_PUSH)
    expect(petPushDeps.conversationId()).toBeNull()
  })

  it("searches the recent web, further back for a topic left for longer", async () => {
    await petPushDeps.search("curling", Date.now() - 9 * 24 * 60 * 60_000)
    expect(searchWithAppSettings).toHaveBeenLastCalledWith(
      "curling",
      expect.objectContaining({ options: expect.objectContaining({ recency: "month" }) })
    )
    await expect(petPushDeps.search("curling", null)).resolves.toEqual([
      { title: "T", url: "https://e", content: "c" },
    ])
    expect(searchWithAppSettings).toHaveBeenLastCalledWith(
      "curling",
      expect.objectContaining({ options: expect.objectContaining({ recency: "week" }) })
    )
  })

  it("asks which pages are news on the conversation's own model", async () => {
    const pages = [{ title: "T", url: "https://e", content: "c" }]
    const topic = { id: "t", topic: "curling", seenUrls: [] } as never
    client!.complete.mockResolvedValueOnce('{"new":[]}')
    await expect(petPushDeps.pickNews("c1", topic, pages)).resolves.toEqual([])
    await expect(petPushDeps.pickNews("gone", topic, pages)).resolves.toEqual([])
  })

  it("finds a topic in what the pet's own Character may recall", async () => {
    await expect(petPushDeps.findTopic("c1", state)).resolves.toBe("curling")
    expect(listMemoriesExternal.mock.calls[0]![1]).toMatchObject({
      policyCharacterId: "pet",
      sessionId: "c1",
    })
    client = null
    await expect(petPushDeps.findTopic("c1", state)).resolves.toBeNull()
    await expect(petPushDeps.findTopic("gone", state)).resolves.toBeNull()
  })
})
