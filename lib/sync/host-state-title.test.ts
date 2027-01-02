import type { ChatSession } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"
import { transport } from "@/lib/tauri"

jest.mock("@/lib/tauri", () => ({ transport: { call: jest.fn() } }))
const mockDerivedHistory = jest.fn()
jest.mock("@/lib/execution/personal-visibility", () => ({
  prepareOwnerDerivedHistory: (...args: unknown[]) => mockDerivedHistory(...args),
}))
const mockPrompt = jest.fn()
jest.mock("@/lib/prompts/resolve", () => ({
  resolvePromptAsync: (...args: unknown[]) => mockPrompt(...args),
}))

const mockRunTitleTask = jest.fn()
const mockIsTitleInFlight = jest.fn((_key: string) => false)
jest.mock("@/lib/ai/generation/run-title-task", () => ({
  ...jest.requireActual("@/lib/ai/generation/run-title-task"),
  runTitleTask: (...args: unknown[]) => mockRunTitleTask(...args),
  isTitleInFlight: (key: string) => mockIsTitleInFlight(key),
}))
const mockMint = jest.fn()
jest.mock("@/lib/gateway/person-model-ticket", () => ({
  mintPersonModelTicket: (...args: unknown[]) => mockMint(...args),
}))
const mockCreateLlmClient = jest.fn((_config: unknown) => ({ complete: jest.fn() }))
jest.mock("@/lib/twin/distill/llm", () => ({
  createLlmClient: (config: unknown) => mockCreateLlmClient(config),
}))
const mockSessionGet = jest.fn()
jest.mock("@/lib/db", () => ({ getDb: () => ({ sessions: { get: mockSessionGet } }) }))
jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn(async () => null) }))

import {
  createHostStateTitleGenerator,
  deviceWrittenTitle,
  hostStateTitleSource,
  personTitleClient,
} from "./host-state-title"

const text = (id: string, role: "user" | "assistant", body: string): UIMessage => ({
  id,
  role,
  parts: [{ type: "text", text: body }],
})

const session = {
  id: "s1",
  title: "Plan the trip",
  providerOverride: "deepseek",
  model: "ark-deepseek-v4.1-flash",
} as ChatSession

beforeEach(() => {
  jest.mocked(transport.call).mockReset()
  mockDerivedHistory.mockReset().mockResolvedValue({ withheldMessageIds: [] })
  mockPrompt.mockReset().mockResolvedValue({ text: "Write a short title" })
  mockRunTitleTask.mockReset().mockResolvedValue("A title")
  mockIsTitleInFlight.mockReset().mockReturnValue(false)
  mockMint.mockReset().mockResolvedValue({ secret: "tkt", endpoint: "http://127.0.0.1:19384/v1" })
  mockCreateLlmClient.mockClear()
  mockSessionGet.mockReset()
})

describe("hostStateTitleSource", () => {
  const first = [
    text("u1", "user", "Plan the trip to Kyoto in spring"),
    text("a1", "assistant", "Here is a plan"),
  ]

  it("titles a first turn whose title is still the placeholder or the preview", () => {
    const source = { sourceText: "Plan the trip to Kyoto in spring", resultText: "Here is a plan" }
    expect(hostStateTitleSource(first, "New conversation")).toEqual(source)
    expect(hostStateTitleSource(first, "Plan the trip to Kyoto")).toEqual(source)
    expect(hostStateTitleSource(first, "")).toEqual(source)
  })

  it("leaves a later turn, a chosen title and an empty first message alone", () => {
    expect(
      hostStateTitleSource(
        [...first, text("u2", "user", "More"), text("a2", "assistant", "Sure")],
        "New conversation"
      )
    ).toBeNull()
    expect(hostStateTitleSource(first, "Kyoto itinerary")).toBeNull()
    expect(hostStateTitleSource([first[0]], "New conversation")).toBeNull()
    expect(
      hostStateTitleSource(
        [text("u1", "user", "  "), text("a1", "assistant", "Hi")],
        "New conversation"
      )
    ).toBeNull()
  })
})

describe("createHostStateTitleGenerator", () => {
  const request = {
    session,
    sourceText: "Plan the trip",
    resultText: "Here is a plan",
    currentTitle: "Plan the trip",
  }

  it("titles an owner's conversation with the Host's own utility model", async () => {
    const settings = { language: "zh-CN", conversationTitle: { enabled: true } }
    const generate = createHostStateTitleGenerator({
      settings: async () => settings as never,
      personPartition: () => false,
    })
    await expect(generate(request)).resolves.toBe("A title")
    const args = mockRunTitleTask.mock.calls[0][0]
    expect(args).toMatchObject({
      session,
      appSettings: settings,
      override: settings.conversationTitle,
      featureId: "conversation-title",
      sourceText: "Plan the trip",
      resultText: "Here is a plan",
      locale: "zh-CN",
      currentTitle: "Plan the trip",
      dedupKey: "s1",
    })
    expect(args.buildClient).toBeUndefined()
  })

  it("builds the member title client lazily for the current session", async () => {
    const personClient = jest.fn(async () => ({ complete: jest.fn() }))
    const generate = createHostStateTitleGenerator({
      settings: async () => null,
      personPartition: () => true,
      personClient,
    })
    await generate(request)
    const args = mockRunTitleTask.mock.calls[0][0]
    expect(personClient).not.toHaveBeenCalled()
    await args.buildClient()
    expect(personClient).toHaveBeenCalledWith(session)
  })
})

describe("personTitleClient", () => {
  const generate = () => {
    const { runTitleTask } = jest.requireActual<
      typeof import("@/lib/ai/generation/run-title-task")
    >("@/lib/ai/generation/run-title-task")
    mockRunTitleTask.mockImplementationOnce(runTitleTask)
    return createHostStateTitleGenerator({
      settings: async () => null,
      personPartition: () => true,
    })({
      session,
      sourceText: "Plan the trip",
      resultText: "Kyoto in spring",
      currentTitle: "Plan the trip",
    })
  }

  it("asks the Host to title the bound conversation without minting a ticket in the isolated brain", async () => {
    jest.mocked(transport.call).mockResolvedValue({ text: "Title: Kyoto in spring." })
    await expect(generate()).resolves.toBe("Kyoto in spring")
    expect(transport.call).toHaveBeenCalledTimes(1)
    expect(transport.call).toHaveBeenCalledWith(
      "person_model_title_complete",
      {
        sessionId: "s1",
        provider: "deepseek",
        model: "ark-deepseek-v4.1-flash",
        prompt:
          "Conversation so far:\n\nUser:\nPlan the trip\n\nAssistant reply:\nKyoto in spring\n\nTitle:",
        system: "Write a short title",
      },
      { signal: undefined }
    )
    expect(mockMint).not.toHaveBeenCalled()
    expect(mockCreateLlmClient).not.toHaveBeenCalled()
  })

  it("keeps withheld history and private resolved instructions out of the Host request", async () => {
    mockDerivedHistory.mockResolvedValueOnce({ withheldMessageIds: ["private"] })
    await expect(generate()).resolves.toBeNull()
    expect(mockPrompt).not.toHaveBeenCalled()
    mockPrompt.mockResolvedValueOnce({ text: "Contact alice@example.com" })
    await expect(generate()).resolves.toBeNull()
    expect(mockPrompt).toHaveBeenCalledTimes(1)
    expect(transport.call).not.toHaveBeenCalled()
    expect(mockMint).not.toHaveBeenCalled()
    expect(mockCreateLlmClient).not.toHaveBeenCalled()
  })

  it("checks the final prompt and keeps cancellation scoped to the bound session", async () => {
    const bound = { ...session }
    const client = await personTitleClient(bound)
    if (!client) throw new Error("missing title client")
    bound.id = "s2"
    await expect(client.complete("Contact alice@example.com")).resolves.toBe("")
    await expect(client.complete("   ")).resolves.toBe("")
    expect(transport.call).not.toHaveBeenCalled()
    const { signal } = new AbortController()
    jest.mocked(transport.call).mockResolvedValue({ text: "Kyoto" })
    await expect(client.complete("Plan a trip", { abortSignal: signal })).resolves.toBe("Kyoto")
    expect(transport.call).toHaveBeenCalledWith(
      "person_model_title_complete",
      {
        sessionId: "s1",
        provider: "deepseek",
        model: "ark-deepseek-v4.1-flash",
        prompt: "Plan a trip",
      },
      { signal }
    )
  })

  it("keeps the preview on refusal, a missing response or a malformed title", async () => {
    jest
      .mocked(transport.call)
      .mockRejectedValueOnce(new Error("model_access_unavailable"))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ text: 123 })
      .mockResolvedValueOnce({ text: "   " })
    for (let i = 0; i < 4; i++) await expect(generate()).resolves.toBeNull()
    expect(transport.call).toHaveBeenCalledTimes(4)
    expect(mockMint).not.toHaveBeenCalled()
    expect(mockCreateLlmClient).not.toHaveBeenCalled()
  })

  it("has no client for a conversation without a session, provider or model binding", async () => {
    await expect(personTitleClient({ ...session, id: "" })).resolves.toBeNull()
    await expect(personTitleClient({ ...session, providerOverride: undefined })).resolves.toBeNull()
    await expect(personTitleClient({ ...session, model: undefined } as never)).resolves.toBeNull()
    expect(mockMint).not.toHaveBeenCalled()
    expect(transport.call).not.toHaveBeenCalled()
  })
})

describe("deviceWrittenTitle", () => {
  it("waits for the chat view's own title call, then takes its title from the row", async () => {
    let calls = 0
    mockIsTitleInFlight.mockImplementation(() => ++calls < 3)
    const wait = jest.fn(async () => undefined)
    mockSessionGet.mockResolvedValue({ id: "s1", title: "Kyoto spring trip", titleAuto: true })
    await expect(
      deviceWrittenTitle("s1", "Plan the trip to Kyoto in spring", "Plan the trip to Kyoto", {
        wait,
      })
    ).resolves.toBe("Kyoto spring trip")
    expect(wait).toHaveBeenCalledTimes(2)
  })

  it("takes nothing the chat view did not write as a model title", async () => {
    const source = "Plan the trip to Kyoto in spring"
    for (const row of [
      undefined,
      { title: "Kyoto spring trip", titleAuto: false },
      { title: "Plan the trip to Kyoto", titleAuto: true },
      { title: "New conversation", titleAuto: true },
      { title: "Same as the channel", titleAuto: true },
    ]) {
      mockSessionGet.mockResolvedValueOnce(row)
      await expect(deviceWrittenTitle("s1", source, "Same as the channel")).resolves.toBeNull()
    }
  })

  it("stops waiting at its bound", async () => {
    mockIsTitleInFlight.mockReturnValue(true)
    const wait = jest.fn(async () => undefined)
    mockSessionGet.mockResolvedValue(undefined)
    await deviceWrittenTitle("s1", "x", "y", { wait, waitMs: 1000 })
    expect(wait).toHaveBeenCalledTimes(4)
  })
})
