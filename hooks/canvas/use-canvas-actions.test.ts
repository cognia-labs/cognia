/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"

const generateTextMock = jest.fn()
const streamTextMock = jest.fn()
jest.mock("ai", () => ({
  generateText: (args: unknown) => generateTextMock(args),
  experimental_streamTextLowMemory: (args: unknown) => streamTextMock(args),
}))

// `@/lib/ai/generation/canvas-actions` is deliberately NOT mocked: it is the
// single prompt builder and PII gate this hook was consolidated onto, and
// stubbing it would test the seam instead of the behaviour.

const canvasSettingsRef = { current: { ai: { streamingResponses: false } } }
jest.mock("@/stores/canvas/canvas-settings-store", () => ({
  useCanvasSettingsStore: <T>(
    selector: (s: { settings: typeof canvasSettingsRef.current }) => T
  ): T => selector({ settings: canvasSettingsRef.current }),
}))

const createFeatureProviderModelMock = jest.fn((_connection: unknown) => ({ provider: "feature" }))
jest.mock("@/lib/ai/provider-consumption", () => ({
  createFeatureProviderModel: (connection: unknown) => createFeatureProviderModelMock(connection),
}))

const ANTHROPIC_KEY = { providerSettings: { anthropic: { enabled: true, apiKey: "k" } } }
const settingsRef = { current: ANTHROPIC_KEY as object | null }
jest.mock("@/stores/settings", () => ({
  useSettingsStore: <T>(selector: (s: { settings: typeof settingsRef.current }) => T): T =>
    selector({ settings: settingsRef.current }),
}))

jest.mock("@cognia/logging", () => ({
  ...jest.requireActual("@cognia/logging"),
  loggers: {
    ...jest.requireActual("@cognia/logging").loggers,
    canvas: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
  },
}))

import { useCanvasActions } from "./use-canvas-actions"

beforeEach(() => {
  generateTextMock.mockReset()
  streamTextMock.mockReset()
  createFeatureProviderModelMock.mockClear()
  settingsRef.current = ANTHROPIC_KEY
  canvasSettingsRef.current = { ai: { streamingResponses: false } }
})

describe("useCanvasActions", () => {
  it("initial state", () => {
    const { result } = renderHook(() => useCanvasActions())
    expect(result.current.running).toBe(false)
    expect(result.current.actionType).toBeNull()
    expect(result.current.output).toBe("")
    expect(result.current.error).toBeNull()
    expect(result.current.errorKind).toBeNull()
    expect(result.current.cancellable).toBe(false)
    expect(result.current.retryable).toBe(false)
  })

  it("run() success populates output", async () => {
    generateTextMock.mockResolvedValueOnce({ text: "improved" })
    const { result } = renderHook(() => useCanvasActions())
    let out: string | undefined
    await act(async () => {
      out = await result.current.run({
        actionType: "improve" as never,
        content: "hello",
      })
    })
    expect(out).toBe("improved")
    expect(result.current.output).toBe("improved")
  })

  it("runs on the app default pair", async () => {
    settingsRef.current = {
      defaultProvider: "openai",
      defaultModel: "gpt-5",
      providerSettings: { openai: { enabled: true, apiKey: "sk-openai" } },
    } as never
    generateTextMock.mockResolvedValueOnce({ text: "ok" })
    const { result } = renderHook(() => useCanvasActions())
    await act(async () => {
      await result.current.run({ actionType: "improve" as never, content: "x" })
    })
    expect(createFeatureProviderModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "openai", model: "gpt-5", apiKey: "sk-openai" })
    )
    expect(generateTextMock).toHaveBeenCalled()
  })

  it("reports a data policy refusal as such, sends nothing and offers no retry", async () => {
    settingsRef.current = {
      ...ANTHROPIC_KEY,
      autoRouting: { enabled: false, dataPolicy: { locality: "local-only" } },
    } as never
    const { result } = renderHook(() => useCanvasActions())
    await act(async () => {
      await result.current
        .run({ actionType: "improve" as never, content: "x" })
        .catch(() => undefined)
    })
    expect(generateTextMock).not.toHaveBeenCalled()
    expect(result.current.errorKind).toBe("data-policy")
    expect(result.current.retryable).toBe(false)
  })

  it("sends the shared prompt pair, attachments included", async () => {
    // One builder for the hook and the plugin path. Attachments are fenced data
    // in the user turn, never system instructions (F08).
    generateTextMock.mockResolvedValueOnce({ text: "ok" })
    const { result } = renderHook(() => useCanvasActions())
    await act(async () => {
      await result.current.run({
        actionType: "improve" as never,
        content: "body",
        language: "typescript",
        prompt: "be terse",
        attachments: [
          {
            id: "a1",
            sourceType: "canvas-document",
            sourceId: "doc_2",
            label: "Notes",
            snapshot: "snapshot text",
          },
        ],
      })
    })
    const args = generateTextMock.mock.calls[0][0]
    expect(args.system).toContain("Language: typescript")
    expect(args.system).toContain("be terse")
    expect(args.system).not.toContain("snapshot text")
    expect(args.prompt).toContain("<untrusted_content>\nsnapshot text\n</untrusted_content>")
    expect(args.prompt.endsWith("\n\nbody")).toBe(true)
  })

  it("uses a low temperature for the deterministic actions", async () => {
    generateTextMock.mockResolvedValueOnce({ text: "ok" })
    const { result } = renderHook(() => useCanvasActions())
    await act(async () => {
      await result.current.run({ actionType: "format" as never, content: "x" })
    })
    expect(generateTextMock.mock.calls[0][0].temperature).toBe(0.3)
  })

  it("run() rethrows and surfaces error state", async () => {
    generateTextMock.mockRejectedValueOnce(new Error("boom"))
    const { result } = renderHook(() => useCanvasActions())
    await act(async () => {
      try {
        await result.current.run({ actionType: "improve" as never, content: "x" })
      } catch (err) {
        expect((err as Error).message).toBe("boom")
      }
    })
    expect(result.current.error).toBe("boom")
    expect(result.current.errorKind).toBe("failed")
    expect(result.current.retryable).toBe(true)
  })

  it("blocks provider dispatch when the assembled action prompt contains PII", async () => {
    const { result } = renderHook(() => useCanvasActions())

    await act(async () => {
      await expect(
        result.current.run({ actionType: "improve" as never, content: "jane@example.com" })
      ).rejects.toThrow("PII gate")
    })

    expect(generateTextMock).not.toHaveBeenCalled()
    expect(result.current.error).toContain("PII gate")
    expect(result.current.errorKind).toBe("pii-blocked")
    // A redaction refusal refuses identically next time, so a retry button here
    // would be one that always fails.
    expect(result.current.retryable).toBe(false)
  })

  it("stream() accumulates deltas and resolves with full text", async () => {
    streamTextMock.mockReturnValueOnce({
      finishReason: "stop",
      textStream: (async function* () {
        yield "hel"
        yield "lo"
      })(),
    })
    const { result } = renderHook(() => useCanvasActions())
    const onDelta = jest.fn()
    let out: string | undefined
    await act(async () => {
      out = await result.current.stream({ actionType: "improve" as never, content: "x" }, onDelta)
    })
    expect(out).toBe("hello")
    expect(onDelta).toHaveBeenCalledTimes(2)
  })

  it("stream() rethrows and stores partial output", async () => {
    streamTextMock.mockReturnValueOnce({
      finishReason: "stop",
      textStream: (async function* () {
        yield "p"
        throw new Error("net")
      })(),
    })
    const { result } = renderHook(() => useCanvasActions())
    await act(async () => {
      try {
        await result.current.stream({ actionType: "improve" as never, content: "x" }, jest.fn())
      } catch (err) {
        expect((err as Error).message).toBe("net")
      }
    })
    expect(result.current.error).toBe("net")
    expect(result.current.output).toBe("p")
  })

  it("blocks streaming dispatch when the assembled action prompt contains PII", async () => {
    const { result } = renderHook(() => useCanvasActions())

    await act(async () => {
      await expect(
        result.current.stream(
          { actionType: "improve" as never, content: "jane@example.com" },
          jest.fn()
        )
      ).rejects.toThrow("PII gate")
    })

    expect(streamTextMock).not.toHaveBeenCalled()
  })

  it("reset() returns to the initial state", () => {
    const { result } = renderHook(() => useCanvasActions())
    act(() => result.current.reset())
    expect(result.current.output).toBe("")
    expect(result.current.error).toBeNull()
  })

  it("streams without a delta callback when the setting asks for it", async () => {
    // Settings, Canvas, AI, "Stream responses" had no runtime consumer at all.
    canvasSettingsRef.current = { ai: { streamingResponses: true } }
    streamTextMock.mockReturnValueOnce({
      finishReason: "stop",
      textStream: (async function* () {
        yield "a"
        yield "b"
      })(),
    })
    const { result } = renderHook(() => useCanvasActions())
    await act(async () => {
      await result.current.run({ actionType: "improve" as never, content: "x" })
    })
    expect(streamTextMock).toHaveBeenCalled()
    expect(generateTextMock).not.toHaveBeenCalled()
    expect(result.current.output).toBe("ab")
  })

  it("hands the provider a real abort signal, and cancel() aborts it", async () => {
    let seenSignal: AbortSignal | undefined
    generateTextMock.mockImplementationOnce(
      (args: { abortSignal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          seenSignal = args.abortSignal
          args.abortSignal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError"))
          )
        })
    )
    const { result } = renderHook(() => useCanvasActions())

    let pending: Promise<string> | undefined
    act(() => {
      pending = result.current.run({ actionType: "improve" as never, content: "x" })
      pending.catch(() => undefined)
    })
    expect(result.current.cancellable).toBe(true)
    // The action prompt resolves (ADR-0236) before the provider is called.
    await waitFor(() => expect(seenSignal).toBeInstanceOf(AbortSignal))

    await act(async () => {
      result.current.cancel()
      await expect(pending).rejects.toThrow()
    })

    expect(result.current.errorKind).toBe("cancelled")
    expect(result.current.running).toBe(false)
    // A cancellation is a user decision, so it offers no retry.
    expect(result.current.retryable).toBe(false)
  })

  it("retry() replays the last invocation verbatim", async () => {
    generateTextMock.mockRejectedValueOnce(new Error("flaky"))
    generateTextMock.mockResolvedValueOnce({ text: "second time" })
    const { result } = renderHook(() => useCanvasActions())

    await act(async () => {
      await result.current
        .run({ actionType: "improve" as never, content: "body", language: "python" })
        .catch(() => undefined)
    })
    expect(result.current.retryable).toBe(true)

    await act(async () => {
      await result.current.retry()
    })

    expect(result.current.output).toBe("second time")
    expect(generateTextMock).toHaveBeenCalledTimes(2)
    expect(generateTextMock.mock.calls[1][0].prompt).toBe(generateTextMock.mock.calls[0][0].prompt)
  })

  it("retry() is a no-op before anything has run", async () => {
    const { result } = renderHook(() => useCanvasActions())
    await act(async () => {
      await expect(result.current.retry()).resolves.toBe("")
    })
    expect(generateTextMock).not.toHaveBeenCalled()
  })

  it("aborts an in-flight run when the hook unmounts", async () => {
    let seenSignal: AbortSignal | undefined
    generateTextMock.mockImplementationOnce(
      (args: { abortSignal?: AbortSignal }) =>
        new Promise(() => {
          seenSignal = args.abortSignal
        })
    )
    const { result, unmount } = renderHook(() => useCanvasActions())
    act(() => {
      result.current.run({ actionType: "improve" as never, content: "x" }).catch(() => undefined)
    })
    await waitFor(() => expect(seenSignal).toBeDefined())

    unmount()
    expect(seenSignal?.aborted).toBe(true)
  })

  it("never dispatches a run cancelled while its prompt was resolving", async () => {
    const { result } = renderHook(() => useCanvasActions())
    let pending: Promise<string> | undefined
    act(() => {
      pending = result.current.run({ actionType: "improve" as never, content: "x" })
      pending.catch(() => undefined)
      result.current.cancel()
    })
    await act(async () => {
      await expect(pending).rejects.toThrow()
    })
    expect(generateTextMock).not.toHaveBeenCalled()
    expect(result.current.errorKind).toBe("cancelled")
  })

  it("forwards the document's prompt context to the action builder (ADR-0236)", async () => {
    const { __setPromptOverrideSnapshotForTests, buildPromptOverrideSnapshot } =
      await import("@/lib/prompts/snapshot")
    const { CANVAS_ACTION_PROMPTS } = await import("@/lib/ai/generation/canvas-actions")
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob",
          promptId: CANVAS_ACTION_PROMPTS.improve.id,
          scope: "workspace",
          targetId: "ws-1",
          revisionId: "por",
          body: "House style: plain words.",
          contractVersion: CANVAS_ACTION_PROMPTS.improve.contractVersion,
        },
      ])
    )
    try {
      generateTextMock.mockResolvedValueOnce({ text: "ok" })
      const { result } = renderHook(() => useCanvasActions())
      await act(async () => {
        await result.current.run({
          actionType: "improve" as never,
          content: "x",
          promptContext: { sessionId: "s-1", workspaceId: "ws-1" },
        })
      })
      expect(generateTextMock.mock.calls[0][0].system).toBe("House style: plain words.")
    } finally {
      __setPromptOverrideSnapshotForTests(null)
    }
  })

  it("prevents a cancelled older run from overwriting the newer active run's state (A08)", async () => {
    let rejectFirst!: (err: unknown) => void
    let resolveSecond!: (val: { text: string }) => void
    generateTextMock
      .mockImplementationOnce(
        () =>
          new Promise((_res, rej) => {
            rejectFirst = rej
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveSecond = res
          })
      )

    const { result } = renderHook(() => useCanvasActions())

    let p1!: Promise<string>
    let p2!: Promise<string>
    await act(async () => {
      p1 = result.current.run({ actionType: "improve" as never, content: "one" }).catch(() => "")
      // Let resolvePromptAsync settle so generateTextMock captures rejectFirst.
      for (let i = 0; i < 6 && !rejectFirst; i++) await Promise.resolve()
    })
    expect(result.current.running).toBe(true)

    await act(async () => {
      p2 = result.current.run({ actionType: "fix" as never, content: "two" })
      for (let i = 0; i < 6 && !resolveSecond; i++) await Promise.resolve()
    })
    expect(result.current.running).toBe(true)
    expect(result.current.actionType).toBe("fix")

    // First run rejects with AbortError after second run is already active.
    await act(async () => {
      rejectFirst(new DOMException("Aborted", "AbortError"))
      await p1
    })

    // Second run must remain running with no error from the superseded run.
    expect(result.current.running).toBe(true)
    expect(result.current.actionType).toBe("fix")
    expect(result.current.error).toBeNull()

    await act(async () => {
      resolveSecond({ text: "fixed-two" })
      await p2
    })
    expect(result.current.running).toBe(false)
    expect(result.current.output).toBe("fixed-two")
    expect(result.current.error).toBeNull()
  })
})

const mockReserve = jest.fn()
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () =>
    mockReserve.getMockImplementation()
      ? { routerFusion: { enabled: true, surfaces: { utilityLedger: true } } }
      : null,
}))
jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: async () => ({ beginLedgeredUtilityCall: mockReserve }),
}))

it("propagates the configured Canvas provider to the ledger and refuses before dispatch", async () => {
  mockReserve.mockResolvedValue({ kind: "refused", code: "BUDGET_EXHAUSTED" })
  settingsRef.current = {
    defaultProvider: "openai",
    defaultModel: "gpt-5",
    providerSettings: { openai: { enabled: true, apiKey: "sk-openai" } },
  } as never
  const { result } = renderHook(() => useCanvasActions())
  await act(async () => {
    await expect(
      result.current.run({
        actionType: "improve",
        content: "test",
        promptContext: { workspaceId: "ws" },
      })
    ).rejects.toThrow("BUDGET_EXHAUSTED")
  })
  expect(mockReserve).toHaveBeenCalledWith(
    expect.objectContaining({
      featureId: "canvas-action",
      providerId: "openai",
      modelId: "gpt-5",
      workspaceId: "ws",
    })
  )
  expect(generateTextMock).not.toHaveBeenCalled()
  expect(result.current.retryable).toBe(false)
})
