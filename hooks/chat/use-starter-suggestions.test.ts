import { act, renderHook, waitFor } from "@testing-library/react"
import { acknowledgePendingChatPrompt, queuePendingChatPrompt } from "@/lib/chat/pending-prompt"
import { useStarterSuggestions } from "./use-starter-suggestions"

const settingsState: { settings: Record<string, unknown> } = {
  settings: { composerAssistance: { suggestions: { starters: true } } },
}

jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: Object.assign((sel: (s: unknown) => unknown) => sel(settingsState), {
    getState: () => settingsState,
  }),
}))

const mockBuildClient = jest.fn()
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: (...a: unknown[]) => mockBuildClient(...a),
}))

const mockSuggest = jest.fn()
jest.mock("@/lib/chat/completion/suggestions", () => ({
  suggestStarters: (...a: unknown[]) => mockSuggest(...a),
}))

const session = { id: "s1" } as never

describe("useStarterSuggestions", () => {
  beforeEach(() => {
    settingsState.settings = { composerAssistance: { suggestions: { starters: true } } }
    mockBuildClient.mockReset().mockReturnValue({ complete: async () => "[]" })
    mockSuggest.mockReset().mockResolvedValue(["Explore the repo", "Write a test"])
  })

  it("fetches starters when the conversation is empty", async () => {
    const { result } = renderHook(() => useStarterSuggestions(session, true))
    await waitFor(() => expect(result.current).toEqual(["Explore the repo", "Write a test"]))
  })

  it("passes the persona through", async () => {
    renderHook(() => useStarterSuggestions(session, true, { name: "Ada", description: "tutor" }))
    await waitFor(() => expect(mockSuggest).toHaveBeenCalled())
    expect(mockSuggest).toHaveBeenCalledWith(
      { characterName: "Ada", characterDescription: "tutor" },
      expect.anything()
    )
  })

  it("returns [] when the welcome is not ready", () => {
    const { result } = renderHook(() => useStarterSuggestions(session, false))
    expect(result.current).toEqual([])
    expect(mockSuggest).not.toHaveBeenCalled()
  })

  it("is disabled when the setting is off", () => {
    settingsState.settings = { composerAssistance: { suggestions: { starters: false } } }
    const { result } = renderHook(() => useStarterSuggestions(session, true))
    expect(result.current).toEqual([])
    expect(mockSuggest).not.toHaveBeenCalled()
  })

  it("returns [] when no client can be built", () => {
    mockBuildClient.mockReturnValue(null)
    const { result } = renderHook(() => useStarterSuggestions(session, true))
    expect(result.current).toEqual([])
  })

  it("fetches only once per session", async () => {
    const { result, rerender } = renderHook((ready) => useStarterSuggestions(session, ready), {
      initialProps: true,
    })
    await waitFor(() => expect(result.current).toEqual(["Explore the repo", "Write a test"]))
    rerender(false)
    expect(result.current).toEqual([])
    rerender(true)
    expect(result.current).toEqual(["Explore the repo", "Write a test"])
    expect(mockSuggest).toHaveBeenCalledTimes(1)
  })

  it("never shows a previous session's suggestions while loading another", async () => {
    const next = Promise.withResolvers<string[]>()
    const { result, rerender } = renderHook(
      (id: string) => useStarterSuggestions({ id } as never, true),
      {
        initialProps: "s1",
      }
    )
    await waitFor(() => expect(result.current).toEqual(["Explore the repo", "Write a test"]))
    mockSuggest.mockReturnValueOnce(next.promise)
    rerender("s2")
    expect(result.current).toEqual([])
    next.resolve(["Start again"])
    await waitFor(() => expect(result.current).toEqual(["Start again"]))
  })

  it("skips a session already waiting for a prompt handoff", () => {
    const pending = queuePendingChatPrompt("s1", "Start here")
    try {
      renderHook(() => useStarterSuggestions(session, true))
      expect(mockBuildClient).not.toHaveBeenCalled()
    } finally {
      acknowledgePendingChatPrompt("s1", pending.id)
    }
  })

  it.each(["projectId", "characterId"] as const)(
    "discards loaded and pending suggestions when the session's %s changes",
    async (field) => {
      const initialProps = { id: "s1", projectId: "p1", characterId: "c1" }
      const { result, rerender } = renderHook(
        (row) => useStarterSuggestions(row as never, true, { name: "Ada" }),
        { initialProps }
      )
      await waitFor(() => expect(result.current).toEqual(["Explore the repo", "Write a test"]))
      const pending = Promise.withResolvers<string[]>()
      mockSuggest.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(["Current"])
      rerender({ ...initialProps, [field]: "pending" })
      expect(result.current).toEqual([])
      const signal: AbortSignal = mockSuggest.mock.calls[1][1].signal
      const current = { ...initialProps, [field]: "current" }
      rerender(current)
      expect(signal.aborted).toBe(true)
      expect(mockSuggest.mock.calls[2][1].promptContext).toEqual({
        workspaceId: current.projectId,
        agentId: current.characterId,
      })
      await waitFor(() => expect(result.current).toEqual(["Current"]))
      await act(async () => pending.resolve(["Stale"]))
      expect(result.current).toEqual(["Current"])
    }
  )

  it("cancels a hidden welcome and ignores its late result when the welcome returns", async () => {
    const pending = Promise.withResolvers<string[]>()
    mockSuggest.mockReturnValueOnce(pending.promise)
    const { result, rerender } = renderHook((ready) => useStarterSuggestions(session, ready), {
      initialProps: true,
    })
    const signal: AbortSignal = mockSuggest.mock.calls[0][1].signal
    rerender(false)
    expect(signal.aborted).toBe(true)
    rerender(true)
    await waitFor(() => expect(result.current).toEqual(["Explore the repo", "Write a test"]))
    await act(async () => pending.resolve(["Old reply"]))
    expect(result.current).toEqual(["Explore the repo", "Write a test"])
  })
})
