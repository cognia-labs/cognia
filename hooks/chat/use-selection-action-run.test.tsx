/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

import type { LlmClient } from "@/lib/twin/distill/llm"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import { SELECTION_EXPLAIN_PROMPT } from "@/lib/chat/selection/run-selection-action"
import { useSelectionActionRun, type SelectionRunRequest } from "./use-selection-action-run"
import {
  finishToolExecutionRun,
  startToolExecutionRun,
  LOCAL_PERSON_RUN,
} from "@/lib/execution/acting-authority"

jest.mock("@/lib/execution/acting-authority", () => ({
  LOCAL_PERSON_RUN: Symbol("local-person"),
  startToolExecutionRun: jest.fn(async () => ({ id: "selection-owner-run" })),
  finishToolExecutionRun: jest.fn(async () => undefined),
}))
jest.mock("@/lib/execution/personal-visibility", () => {
  const { withholdForReaders } = jest.requireActual<
    typeof import("@cognia/plugin-contract/types/execution/personal-visibility")
  >("@cognia/plugin-contract/types/execution/personal-visibility")
  return {
    preparePersonalHistory: async <T extends { id: string; metadata?: unknown }>(
      _sessionId: string | undefined,
      messages: readonly T[],
      options?: { executionRunId?: string }
    ) => ({
      ...withholdForReaders(messages, options?.executionRunId ? [{ kind: "local-person" }] : []),
      readers: [],
    }),
  }
})
const mockSourceRows = new Map<string, Record<string, unknown>>()
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    messages: { bulkGet: async (ids: string[]) => ids.map((id) => mockSourceRows.get(id)) },
  }),
}))

const mockBuildClient = jest.fn()
jest.mock("@/lib/ai/generation/agent-backed-client", () => ({
  buildAgentBackedLlmClient: (...args: unknown[]) => mockBuildClient(...args),
}))

const mockGetSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}))

jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: () => ({ settings: { defaultProvider: "anthropic" } }) },
}))

const request = (over: Partial<SelectionRunRequest> = {}): SelectionRunRequest => ({
  action: "explain",
  quote: "memoize the selector",
  sessionId: "s1",
  messageIds: ["m1"],
  ...over,
})

function client(complete: LlmClient["complete"]): LlmClient {
  return { complete: jest.fn(complete) }
}

afterEach(() => {
  __setPromptOverrideSnapshotForTests(null)
  __resetPromptVerdictsForTests()
})

beforeEach(() => {
  jest.clearAllMocks()
  mockGetSession.mockResolvedValue({ id: "s1", model: "opus" })
  mockSourceRows.clear()
  mockSourceRows.set("m1", {
    id: "m1",
    sessionId: "s1",
    role: "assistant",
    parts: [{ type: "text", text: "public source" }],
  })
})

describe("useSelectionActionRun", () => {
  it("checks canonical selection provenance under a separate admitted owner run", async () => {
    const llm = client(async () => "Withheld source.")
    mockBuildClient.mockResolvedValue(llm)
    mockSourceRows.set("m1", {
      id: "m1",
      sessionId: "s1",
      role: "assistant",
      parts: [{ type: "text", text: "private source" }],
      metadata: {
        personalMarks: [
          {
            person: { kind: "platform", platform: "lark", adapterId: "a", remoteUserId: "other" },
            source: "test",
            markedAt: 1,
          },
        ],
      },
    })
    const { result } = renderHook(() => useSelectionActionRun())
    await act(() => result.current.run(request({ quote: "private quote" })))
    expect(llm.complete).not.toHaveBeenCalled()
    expect(result.current.state).toMatchObject({
      status: "unavailable",
      reason: "source-unavailable",
    })
    expect(startToolExecutionRun).toHaveBeenCalledWith(undefined, {
      localAuthorization: LOCAL_PERSON_RUN,
      title: "Selection explanation",
    })
    expect(finishToolExecutionRun).toHaveBeenCalledWith("selection-owner-run", false)
  })

  // Whole messages: the summary reads them labelled by who said them, split
  // between messages, rather than the unlabelled text a reference keeps.
  it("summarizes from the per-message segments when the request carries them", async () => {
    const llm = client(async () => "A summary.")
    mockBuildClient.mockResolvedValue(llm)
    const { result } = renderHook(() => useSelectionActionRun())

    await act(async () => {
      await result.current.run(
        request({
          action: "summarize",
          quote: "Why is CI red?\nLint fails.",
          segments: ["user: Why is CI red?", "assistant: Lint fails."],
        })
      )
    })

    const [prompt] = (llm.complete as jest.Mock).mock.calls[0]!
    expect(prompt).toContain("user: Why is CI red?")
    expect(prompt).toContain("assistant: Lint fails.")
    expect(result.current.state).toMatchObject({ status: "done", text: "A summary." })
  })

  it("builds the agent-backed client for the selection's conversation and shows the result", async () => {
    const llm = client(async () => "It caches the result.")
    mockBuildClient.mockResolvedValue(llm)
    const { result } = renderHook(() => useSelectionActionRun())

    await act(async () => {
      await result.current.run(request())
    })

    expect(mockGetSession).toHaveBeenCalledWith("s1")
    expect(mockBuildClient).toHaveBeenCalledWith(
      expect.objectContaining({
        session: { id: "s1", model: "opus" },
        featureId: "chat-selection-actions",
        label: "Selection explanation",
      })
    )
    expect(result.current.state).toEqual({
      status: "done",
      request: request(),
      text: "It caches the result.",
      parts: 1,
    })
    // An explanation is written in the UI's language — `en` under the suite's
    // global next-intl mock.
    const [prompt] = (llm.complete as jest.Mock).mock.calls[0]!
    expect(prompt).toContain("Write the explanation in English.")
  })

  // The rendered row also carries timestamps and button labels; the stored body
  // is what the message says.
  it("explains against the stored messages, around the place the selection was made", async () => {
    const llm = client(async () => "ok")
    mockBuildClient.mockResolvedValue(llm)
    const body = `FIRST same words ${"x".repeat(6_000)} SECOND same words`
    mockSourceRows.set("m1", {
      id: "m1",
      sessionId: "s1",
      role: "assistant",
      parts: [{ type: "text", text: body }],
    })
    const { result } = renderHook(() => useSelectionActionRun())
    await act(async () => {
      await result.current.run(
        request({
          quote: "same words",
          position: { rendered: body, offset: body.lastIndexOf("same words") },
        })
      )
    })
    const [prompt] = (llm.complete as jest.Mock).mock.calls[0]!
    expect(prompt).toContain("SECOND same words")
    expect(prompt).not.toContain("FIRST")
  })

  it("translates into the chosen language, not the UI's", async () => {
    const llm = client(async () => "Mémoïser")
    mockBuildClient.mockResolvedValue(llm)
    const { result } = renderHook(() => useSelectionActionRun())
    await act(async () => {
      await result.current.run(request({ action: "translate", targetLocale: "fr" }))
    })
    const [prompt] = (llm.complete as jest.Mock).mock.calls[0]!
    expect(prompt).toContain("into French")
  })

  it("says why nothing ran when no model is reachable", async () => {
    mockBuildClient.mockResolvedValue(null)
    const { result } = renderHook(() => useSelectionActionRun())
    await act(async () => {
      await result.current.run(request({ action: "summarize" }))
    })
    expect(result.current.state).toMatchObject({ status: "unavailable", reason: "no-client" })
  })

  it("reports a provider failure with its message", async () => {
    mockBuildClient.mockResolvedValue(
      client(async () => {
        throw new Error("rate limited")
      })
    )
    const { result } = renderHook(() => useSelectionActionRun())
    await act(async () => {
      await result.current.run(request())
    })
    expect(result.current.state).toMatchObject({ status: "failed", message: "rate limited" })
  })

  it("stops on request and keeps the run's request for a retry", async () => {
    let rejectCall: ((error: unknown) => void) | null = null
    mockBuildClient.mockResolvedValue(
      client(
        (_prompt, options) =>
          new Promise((_resolve, reject) => {
            rejectCall = reject
            options?.abortSignal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError"))
            )
          })
      )
    )
    const { result } = renderHook(() => useSelectionActionRun())
    let pending: Promise<void> | undefined
    act(() => {
      pending = result.current.run(request())
    })
    await waitFor(() => expect(rejectCall).not.toBeNull())
    await act(async () => {
      result.current.stop()
      await pending
    })
    expect(result.current.state).toMatchObject({ status: "stopped", request: request(), text: "" })
  })

  // A provider that ignores the abort, or answers just as Stop is pressed, used
  // to turn the stopped run into a finished one (ST77).
  it("stays stopped when the answer arrives after Stop", async () => {
    let answer: ((text: string) => void) | null = null
    mockBuildClient.mockResolvedValue(
      client(() => new Promise<string>((resolve) => (answer = resolve)))
    )
    const { result } = renderHook(() => useSelectionActionRun())
    let pending: Promise<void> | undefined
    act(() => {
      pending = result.current.run(request())
    })
    await waitFor(() => expect(answer).not.toBeNull())
    act(() => result.current.stop())
    // At once, not when the provider gets round to it.
    expect(result.current.state).toMatchObject({ status: "stopped", text: "" })
    await act(async () => {
      answer!("too late")
      await pending
    })
    expect(result.current.state).toMatchObject({ status: "stopped", text: "" })
    expect(finishToolExecutionRun).toHaveBeenCalledWith("selection-owner-run", true)
  })

  describe("a passage in parts", () => {
    const long = request({
      quote: Array.from({ length: 3 }, (_, i) => `P${i} ${"word ".repeat(3_000)}`).join("\n\n"),
    })
    const partOf = (prompt: string) => Number(/part (\d+) of/.exec(prompt)![1])

    it("reports the empty part, and retrying the same request asks only for it (ST76)", async () => {
      let answers = 0
      const llm = client(async (prompt) => {
        answers += 1
        return partOf(prompt) === 2 && answers <= 3 ? "" : `answer ${partOf(prompt)}`
      })
      mockBuildClient.mockResolvedValue(llm)
      const { result } = renderHook(() => useSelectionActionRun())
      await act(() => result.current.run(long))
      expect(result.current.state).toMatchObject({ status: "incomplete", missing: [2] })
      const parts = (result.current.state as { parts: number }).parts
      const sent = (llm.complete as jest.Mock).mock.calls.length
      expect(sent).toBe(parts)

      await act(() => result.current.run(long))
      expect((llm.complete as jest.Mock).mock.calls.slice(sent).map(([p]) => partOf(p))).toEqual([
        2,
      ])
      expect(result.current.state).toMatchObject({ status: "done" })
      expect((result.current.state as { text: string }).text).toContain("answer 1")
      expect((result.current.state as { text: string }).text).toContain("answer 2")
    })

    it("keeps finished parts through a provider error, and starts over for a new request", async () => {
      let fail = true
      const llm = client(async (prompt) => {
        if (partOf(prompt) === 2 && fail) throw new Error("rate limited")
        return `answer ${partOf(prompt)}`
      })
      mockBuildClient.mockResolvedValue(llm)
      const { result } = renderHook(() => useSelectionActionRun())
      await act(() => result.current.run(long))
      expect(result.current.state).toMatchObject({ status: "failed", message: "rate limited" })

      fail = false
      const calls = (llm.complete as jest.Mock).mock.calls
      let sent = calls.length
      await act(() => result.current.run(long))
      expect(partOf(calls[sent]![0])).toBe(2)

      sent = calls.length
      await act(() => result.current.run({ ...long }))
      expect(partOf(calls[sent]![0])).toBe(1)
    })
  })

  // Two quick actions in a row: the first answer must not land under the second
  // action's title.
  it("drops a superseded run's late result", async () => {
    const resolvers: ((text: string) => void)[] = []
    mockBuildClient.mockResolvedValue(
      client(
        (_prompt, options) =>
          new Promise((resolve, reject) => {
            resolvers.push(resolve)
            options?.abortSignal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError"))
            )
          })
      )
    )
    const { result } = renderHook(() => useSelectionActionRun())
    let first: Promise<void> | undefined
    let second: Promise<void> | undefined
    act(() => {
      first = result.current.run(request({ action: "explain" }))
    })
    await waitFor(() => expect(resolvers).toHaveLength(1))
    act(() => {
      second = result.current.run(request({ action: "summarize" }))
    })
    await waitFor(() => expect(resolvers).toHaveLength(2))
    await act(async () => {
      resolvers[0]!("the explanation")
      resolvers[1]!("the summary")
      await Promise.allSettled([first, second])
    })
    expect(result.current.state).toMatchObject({
      status: "done",
      request: { action: "summarize" },
      text: "the summary",
    })
  })

  it("closes back to idle and ignores what the closed run produces", async () => {
    let resolveCall: ((text: string) => void) | null = null
    mockBuildClient.mockResolvedValue(
      client(
        () =>
          new Promise((resolve) => {
            resolveCall = resolve
          })
      )
    )
    const { result } = renderHook(() => useSelectionActionRun())
    let pending: Promise<void> | undefined
    act(() => {
      pending = result.current.run(request())
    })
    await waitFor(() => expect(resolveCall).not.toBeNull())
    act(() => result.current.close())
    await act(async () => {
      resolveCall!("too late")
      await pending
    })
    expect(result.current.state).toEqual({ status: "idle" })
  })

  // The prompt resolves in the selection's conversation and its workspace, so
  // a workspace's customized explanation reaches its chats and no others.
  it("resolves the explain prompt in the conversation's workspace", async () => {
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob",
          promptId: SELECTION_EXPLAIN_PROMPT.id,
          scope: "workspace",
          targetId: "ws-1",
          revisionId: "por-selection-hook-workspace",
          body: "Workspace explanation rules.",
          contractVersion: SELECTION_EXPLAIN_PROMPT.contractVersion,
        },
      ])
    )
    mockGetSession.mockResolvedValue({ id: "s1", model: "opus", projectId: "ws-1" })
    const llm = client(async () => "ok")
    mockBuildClient.mockResolvedValue(llm)
    const { result } = renderHook(() => useSelectionActionRun())
    await act(async () => {
      await result.current.run(request())
    })
    expect((llm.complete as jest.Mock).mock.calls[0]![1]).toMatchObject({
      system: "Workspace explanation rules.",
    })

    mockGetSession.mockResolvedValue({ id: "s1", model: "opus" })
    await act(async () => {
      await result.current.run(request())
    })
    expect((llm.complete as jest.Mock).mock.calls[1]![1]).toMatchObject({
      system: SELECTION_EXPLAIN_PROMPT.defaultBody,
    })
  })

  it("reports broker-aborted runs (`code: 'aborted'`) as stopped instead of failed (#25)", async () => {
    const llm = client(async () => {
      const error = Object.assign(new Error("lease cancelled by broker"), { code: "aborted" })
      throw error
    })
    mockBuildClient.mockResolvedValue(llm)
    const { result } = renderHook(() => useSelectionActionRun())
    await act(async () => {
      await result.current.run(request())
    })
    expect(result.current.state.status).toBe("stopped")
  })
})
