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
const sessions: Record<string, { status: string }> = {}
jest.mock("@/stores/chat/chat-store", () => ({ useChatStore: { getState: () => ({ sessions }) } }))
const tasks = [
  { id: "a", name: "Digest", nextRunAt: new Date(5), lastRunAt: undefined, notification: {} },
  { id: "m", name: "Vacuum", nextRunAt: new Date(6), notification: {}, maintenance: true },
  { id: "off", name: "Quiet", notification: { dueReminder: false } },
]
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    getTasksByStatus: async () => tasks,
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

describe("the push engine over the app", () => {
  it("speaks with no tools, on the Character's cheap model when it names one", async () => {
    character.mockResolvedValueOnce({ modelRouting: { utility: "small" } })
    await petPushDeps.send("c1", "hi", { kind: "reminder" })
    expect(submitUnattendedChatTurn).toHaveBeenLastCalledWith("c1", "hi", "pet", {
      legKind: "pet",
      capabilityGrants: [PET_PUSH_GRANT],
      metadata: { petPush: { kind: "reminder" } },
      modelOverride: { modelId: "small" },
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

  it("reads the person's schedule without the app's housekeeping", async () => {
    await expect(petPushDeps.agenda()).resolves.toEqual([
      { name: "Digest", nextRunAt: 5, lastRunAt: null },
      { name: "Quiet", nextRunAt: null, lastRunAt: null },
    ])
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

  it("searches the recent web", async () => {
    await expect(petPushDeps.search("curling")).resolves.toEqual([
      { title: "T", url: "https://e", content: "c" },
    ])
    expect(searchWithAppSettings).toHaveBeenCalledWith(
      "curling",
      expect.objectContaining({ options: expect.objectContaining({ recency: "week" }) })
    )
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
