import { act, renderHook, waitFor } from "@testing-library/react"

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { sessionRestartNotice, useAgentSession, type CreateSession } from "./useAgentSession"
import { appendTranscript, readTranscript } from "../../agent/transcript"
import { readExternalLink, writeExternalLink } from "../../agent/external-session-link"
import type { SendTurnOptions } from "../../agent/session-runner"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"
import type { ResolvedConfig } from "../../config/schema"
import {
  type CapturePermissionDecision,
  type RunAndCaptureResult,
  RunAndCaptureError,
} from "@/lib/ai/agent/execution/capture-types"
import type { HookRunner } from "../runtime/hook-runner"
import type { TuiAction } from "../state/types"
import { createCheckpointCapture, type CheckpointCapture } from "../runtime/checkpoint-capture"
import {
  createCheckpointStore,
  realCheckpointFs,
  type RewindFilesReport,
} from "../runtime/checkpoint-store"
import type {
  AgentEventEnvelope,
  ResolvedAgentExecutionSpec,
} from "@cognia/agent-config-types/agent-execution"
import type { AgentWorkspaceCaptureUnavailableReason } from "@cognia/agent-config-types/agent-run-result"
import { openWorkerTurnCapture } from "../../worker/workspace-client"
import {
  compactSession as mockCompactSession,
  HOST_OWNED_TRANSCRIPT_CONTROL,
} from "@/lib/ai/agent/execution/sidecar-client"

jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  ...jest.requireActual("@/lib/ai/agent/execution/sidecar-client"),
  compactSession: jest.fn(async () => undefined),
}))

jest.mock("../../worker/workspace-client", () => ({
  ...jest.requireActual("../../worker/workspace-client"),
  openWorkerTurnCapture: jest.fn(
    async (request: {
      input: { taskId: string; runId: string; workspaceRoot: string }
      unavailableReason?: AgentWorkspaceCaptureUnavailableReason
    }) => ({
      finish: jest.fn(async (_state: string, stopped = true) =>
        request.unavailableReason || !stopped
          ? { available: false as const, reason: request.unavailableReason ?? "capture-failed" }
          : {
              available: true as const,
              taskId: request.input.taskId,
              runId: request.input.runId,
              workspaceRoot: request.input.workspaceRoot,
            }
      ),
    })
  ),
}))

const handleRewindFiles = jest.fn()
const handleCancel = jest.fn(async () => undefined)
const createAgentExecutionHandle = jest.fn(
  (sessionId: string, spec: ResolvedAgentExecutionSpec, _transport?: unknown) => ({
    sessionId,
    spec,
    cancel: handleCancel,
    compact: jest.fn(async () => undefined),
    setModel: jest.fn(async () => undefined),
    setPermissionMode: jest.fn(async (mode: string) => mode),
    stopTask: jest.fn(async () => undefined),
    reinitialize: jest.fn(async () => undefined),
    rewindFiles: (messageId: string, options?: { dryRun?: boolean }) =>
      handleRewindFiles(messageId, options),
  })
)
jest.mock("@/lib/ai/agent/execution/agent-execution-handle", () => ({
  createAgentExecutionHandle: (
    sessionId: string,
    spec: ResolvedAgentExecutionSpec,
    transport?: unknown
  ) => createAgentExecutionHandle(sessionId, spec, transport),
  FrozenModelBindingError: class FrozenModelBindingError extends Error {},
}))

/** A spyable no-op HookRunner so tests can assert lifecycle-event firing. */
function spyHookRunner(): jest.Mocked<HookRunner> {
  return {
    onCapture: jest.fn(),
    onStop: jest.fn(),
    onPrompt: jest.fn(),
    preToolUse: jest.fn(async (_toolName: string, _input: unknown) => ({ deny: false })),
    onSessionStart: jest.fn(),
    onSessionEnd: jest.fn(),
    onPermissionRequest: jest.fn(),
    onPermissionDenied: jest.fn(),
  }
}

const config: ResolvedConfig = { ...DEFAULT_RESOLVED_CONFIG, cwd: "/work" }

const result = (): RunAndCaptureResult => ({
  text: "ok",
  messageId: "m",
  a2uiSurfaces: {},
  a2uiSurfaceOrder: [],
})

function harness(
  opts: {
    lastTurnId?: string
    isLive?: boolean
    sessionId?: string
    hooks?: HookRunner
    createHooks?: () => HookRunner
    /** Custom `session.send` — receives the gate responder so a test can simulate
     * a mid-turn tool permission request. */
    sendImpl?: (prompt: string, options: SendTurnOptions) => Promise<unknown>
    /** Make session creation itself fail (e.g. an unknown `--backend` id). */
    flushPendingInput?: () => Promise<void>
    createError?: Error
    nativeFileCheckpointing?: boolean
    resolvedSpec?: ResolvedAgentExecutionSpec
    canonicalEnvelopes?: AgentEventEnvelope[]
    createCheckpoints?: (getSessionId: () => string) => CheckpointCapture
    config?: Partial<ResolvedConfig>
  } = {}
) {
  const actions: TuiAction[] = []
  const dispatch = (a: TuiAction) => actions.push(a)
  let resolveExecution:
    ((spec: ResolvedAgentExecutionSpec, nativeFileCheckpointing: boolean) => void) | undefined
  const sendImpl: (prompt: string, options: SendTurnOptions) => Promise<unknown> =
    opts.sendImpl ??
    (async (_prompt, sendOptions) => {
      if (opts.resolvedSpec)
        resolveExecution?.(opts.resolvedSpec, opts.nativeFileCheckpointing === true)
      for (const envelope of opts.canonicalEnvelopes ?? []) sendOptions.onEnvelope?.(envelope)
      return result()
    })
  const send = jest.fn(sendImpl)
  const prepareForSubagent = jest.fn(async () => {})
  const preparePreviewHost = jest.fn(async (_signal: AbortSignal) => true)
  const close = jest.fn(async () => {})
  const compact = jest.fn(async (_focus?: string) => {})
  const invalidateOptions = jest.fn()
  const setPermissionMode = jest.fn(async (mode: string): Promise<string | null> => mode)
  const listThinkingLevels = jest.fn(async () => ["medium", "high", "max"])
  const setThinkingLevel = jest.fn(async (_level: unknown) => "swe-2-high" as string | undefined)
  const create: CreateSession = jest.fn((params) => {
    if (opts.createError) throw opts.createError
    resolveExecution = params.onResolvedExecutionSpec
    return {
      sessionId: "s",
      prepareForSubagent,
      preparePreviewHost,
      send,
      close,
      ...(opts.config?.agentBackend === "codex" ? { compact } : {}),
      invalidateOptions,
      setPermissionMode,
      listThinkingLevels,
      setThinkingLevel,
      isLive: () => opts.isLive ?? false,
      lastTurnId: opts.lastTurnId,
    }
  }) as unknown as CreateSession
  // The hook subscribes more than once (MCP logs, file snapshots); deliver to all.
  const sidecarHandlers = new Set<(p: unknown) => void>()
  const subscribeSidecar = jest.fn((h: (p: unknown) => void) => {
    sidecarHandlers.add(h)
    return () => void sidecarHandlers.delete(h)
  })
  const requestCompact = jest.fn(async () => undefined)
  const controlSession = jest.fn(async () => ({}))
  // Inject a fake checkpoint capture so tests never touch the real on-disk store.
  const rewindFiles = jest.fn((_sessionId: string, _seq: number): RewindFilesReport => ({
    restored: [],
    notRestored: [],
  }))
  const detachFrom = jest.fn()
  const dropFrom = jest.fn()
  const checkpoints: Array<Record<string, unknown>> = [
    { seq: 1, segment: 1, label: "first prompt", ts: 1, userTurns: 1, files: [{ absPath: "/a" }] },
  ]
  const capture = {
    beginTurn: jest.fn(() => 1),
    onToolCall: jest.fn(),
    onPreMutationFrame: jest.fn(),
    commit: jest.fn(),
    list: jest.fn(() => checkpoints),
    store: { rewindFiles, detachFrom, dropFrom },
  }
  const createCheckpoints = opts.createCheckpoints ?? jest.fn(() => capture as never)
  // Inject an off-disk MCP-log file sink so the `mcp_log`/`log` capture branch
  // never writes to the real `~/.cognia/logs/mcp.log` in tests.
  const appendMcpLog = jest.fn()
  const { result: hook, unmount } = renderHook(() =>
    useAgentSession({
      config: { ...config, ...opts.config },
      dispatch,
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      createSession: create,
      flushPendingInput: opts.flushPendingInput,
      subscribeSidecar,
      requestCompact,
      controlSession: controlSession as never,
      createCheckpoints,
      appendMcpLog,
      ...(opts.hooks ? { createHooks: () => opts.hooks as HookRunner } : {}),
      ...(opts.createHooks ? { createHooks: opts.createHooks } : {}),
    })
  )
  return {
    actions,
    prepareForSubagent,
    preparePreviewHost,
    send,
    close,
    compact,
    invalidateOptions,
    setPermissionMode,
    listThinkingLevels,
    setThinkingLevel,
    create,
    subscribeSidecar,
    requestCompact,
    controlSession,
    capture,
    rewindFiles,
    detachFrom,
    dropFrom,
    appendMcpLog,
    fireSidecar: (p: unknown) => {
      for (const h of [...sidecarHandlers]) h(p)
    },
    resolveExecution: (spec: ResolvedAgentExecutionSpec) =>
      resolveExecution?.(spec, opts.nativeFileCheckpointing === true),
    api: () => hook.current,
    unmount,
  }
}

it("prepares the external preview bridge without submitting a model turn", async () => {
  const h = harness({ config: { agentBackend: "pi-rpc" } })
  h.preparePreviewHost.mockResolvedValueOnce(false)
  try {
    const controller = new AbortController()
    expect(await h.api().preparePreviewHost!(controller.signal)).toBe(false)
    expect(await h.api().preparePreviewHost!(controller.signal)).toBe(true)
    controller.abort()
    expect(await h.api().preparePreviewHost!(controller.signal)).toBe(false)
    expect(h.preparePreviewHost).toHaveBeenCalledTimes(2)
    expect(h.preparePreviewHost).toHaveBeenCalledWith(controller.signal)
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(h.send).not.toHaveBeenCalled()
  } finally {
    h.unmount()
  }
})

it("prepares manual subagents on the owned cold session without a main turn", async () => {
  const h = harness()
  try {
    await h.api().prepareForSubagent!()
    await h.api().prepareForSubagent!()
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(h.prepareForSubagent).toHaveBeenCalledTimes(2)
    expect(h.send).not.toHaveBeenCalled()
    const controller = new AbortController()
    controller.abort()
    await expect(h.api().prepareForSubagent!(controller.signal)).rejects.toThrow()
    expect(h.prepareForSubagent).toHaveBeenCalledTimes(2)
  } finally {
    h.unmount()
  }
})

it("hands a typed turn's origin to the session and leaves an untagged send unattributed", async () => {
  const h = harness()
  await act(async () => {
    await h.api().send("typed", undefined, { kind: "human" })
  })
  await act(async () => {
    await h.api().send("automated")
  })
  expect(h.send).toHaveBeenCalledTimes(2)
  expect(h.send.mock.calls[0]?.[1].messageOrigin).toEqual({ kind: "human" })
  expect(h.send.mock.calls[1]?.[1]).not.toHaveProperty("messageOrigin")
})

it("binds each workspace capture to the actual session, cwd and backend with a fresh logical run", async () => {
  const previousDataDir = process.env.COGNIA_DATA_DIR
  process.env.COGNIA_DATA_DIR = "/capture-data"
  const start = jest.mocked(openWorkerTurnCapture).mock.calls.length
  const h = harness({ sessionId: "app-session", config: { agentBackend: "codex" } })
  try {
    await act(async () => {
      await h.api().send("first")
    })
    await act(async () => {
      await h.api().changeCwd("/next-workspace")
    })
    await act(async () => {
      await h.api().send("second")
    })
    const calls = jest.mocked(openWorkerTurnCapture).mock.calls.slice(start)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual([
      expect.objectContaining({
        persist: true,
        input: expect.objectContaining({
          taskId: "cli:s",
          sessionId: "s",
          agentId: "codex",
          agentKind: "external",
          workspaceRoot: "/work",
          base: { kind: "workingState" },
          surface: "cli-tui",
        }),
      }),
      { dataDir: "/capture-data" },
    ])
    expect(calls[1][0].input.workspaceRoot).toBe("/next-workspace")
    expect(calls[1][0].input.runId).not.toBe(calls[0][0].input.runId)
    for (const [request] of calls) {
      expect(request.input.executionRunId).toBe(request.input.runId)
      expect(request.input.turnId).toBe(`${request.input.runId}:t0`)
    }
    expect(h.actions).toContainEqual(
      expect.objectContaining({
        type: "NOTICE",
        message: expect.stringContaining(calls[1][0].input.runId),
      })
    )
  } finally {
    if (previousDataDir === undefined) delete process.env.COGNIA_DATA_DIR
    else process.env.COGNIA_DATA_DIR = previousDataDir
    h.unmount()
  }
})

it("uses the shared runtime support policy and exposes remote capture unavailability", async () => {
  const start = jest.mocked(openWorkerTurnCapture).mock.calls.length
  const h = harness({
    config: { sandbox: { enabled: true, tier: "microvm" } as ResolvedConfig["sandbox"] },
  })
  try {
    await act(async () => {
      await h.api().send("remote")
    })
    expect(jest.mocked(openWorkerTurnCapture).mock.calls[start][0].unavailableReason).toBe(
      "remote-filesystem"
    )
    expect(h.actions).toContainEqual(
      expect.objectContaining({ type: "NOTICE", message: expect.stringMatching(/unavailable/i) })
    )
    expect(h.close).not.toHaveBeenCalled()
    expect(h.capture.beginTurn).toHaveBeenCalledTimes(1)
  } finally {
    h.unmount()
  }
})

it("waits for an already closing executor before finishing the cancelled capture", async () => {
  const order: string[] = []
  let rejectSend!: (error: Error) => void
  let finishClose!: () => void
  const h = harness({
    sendImpl: async () =>
      new Promise((_resolve, reject) => {
        rejectSend = reject
      }),
  })
  const finish = jest.fn(async () => {
    order.push("capture-finished")
    return { available: true as const, taskId: "cli:s", runId: "r", workspaceRoot: "/work" }
  })
  jest.mocked(openWorkerTurnCapture).mockResolvedValueOnce({ finish })
  h.close.mockImplementationOnce(async () => {
    order.push("closing")
    await new Promise<void>((resolve) => {
      finishClose = resolve
    })
    order.push("closed")
  })
  let turn!: Promise<unknown>
  let cleared!: Promise<void>
  try {
    act(() => {
      turn = h.api().send("edit")
    })
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1))
    act(() => {
      cleared = h.api().clear("new-session")
    })
    await waitFor(() => expect(h.close).toHaveBeenCalledTimes(1))
    await act(async () => {
      rejectSend(new Error("interrupted"))
      await Promise.resolve()
    })
    expect(finish).not.toHaveBeenCalled()
    await act(async () => {
      finishClose()
      await Promise.all([turn, cleared])
    })
    expect(order).toEqual(["closing", "closed", "capture-finished"])
    expect(h.close).toHaveBeenCalledTimes(1)
    expect(
      h.actions.some(
        (action) => action.type === "NOTICE" && action.message.includes("no longer visible")
      )
    ).toBe(false)
  } finally {
    h.unmount()
  }
})

it("routes manual child approvals through the UI and clears only the cancelled permission overlay", async () => {
  const h = harness()
  try {
    const controller = new AbortController()
    let pending: Promise<unknown>
    await act(async () => {
      pending = h.api().requestSubagentPermission!(
        { toolName: "plugin_probe", input: {} } as never,
        controller.signal
      )
      await Promise.resolve()
    })
    expect(h.actions).toContainEqual(
      expect.objectContaining({
        type: "OVERLAY_OPEN",
        overlay: expect.objectContaining({ kind: "permission" }),
      })
    )
    await act(async () => {
      controller.abort()
      await pending
    })
    await expect(pending!).resolves.toMatchObject({ decision: "deny" })
    expect(h.actions).toContainEqual({ type: "OVERLAY_CLOSE", ifKind: "permission" })
  } finally {
    h.unmount()
  }
})

it("rebuilds prepared parent options when permission mode changes before its first turn", async () => {
  const h = harness()
  try {
    await h.api().prepareForSubagent!()
    await h.api().switchMode("plan")
    expect(h.close).toHaveBeenCalledTimes(1)
    await h.api().prepareForSubagent!()
    expect(h.create).toHaveBeenCalledTimes(2)
    expect(jest.mocked(h.create).mock.lastCall?.[0].config.permissionMode).toBe("plan")
    expect(h.setPermissionMode).not.toHaveBeenCalled()
  } finally {
    h.unmount()
  }
})

function nativeSpec(): ResolvedAgentExecutionSpec {
  return {
    specVersion: 2,
    identity: {
      sessionId: "s",
      runId: "run-1",
      turnId: "turn-1",
      attemptId: "attempt-1",
    },
    executionFingerprint: "fp-native",
    executionKind: "agent",
    fallbackPolicy: "none",
    runtimeAdapter: "claude-agent-sdk",
    runtimePolicySource: "explicit",
    modelBindings: { primary: "sonnet" },
    route: { kind: "direct", routePolicy: "direct" },
    hostRef: "desktop-sidecar",
    compatibility: { evidence: "native" },
    capabilities: {
      effective: ["checkpoint"],
      disabledOptional: [],
      support: { checkpoint: { support: "native", reason: "test" } },
    },
  }
}

function userReplayEnvelope(): AgentEventEnvelope {
  return {
    schemaVersion: 1,
    eventId: "s:turn-1:attempt-1:0",
    sessionId: "s",
    runId: "run-1",
    turnId: "turn-1",
    attemptId: "attempt-1",
    sequence: 0,
    timestamp: "2026-08-10T00:00:00.000Z",
    hostRef: "desktop-sidecar",
    runtime: "claude-agent-sdk",
    event: { kind: "user-replay", messageId: "user-message-1", preview: "Native prompt" },
  }
}

describe("useAgentSession", () => {
  // Conversation rewind rewrites the session transcript under COGNIA_HOME;
  // keep it in a scratch dir instead of the developer's real ~/.cognia.
  const previousHome = process.env.COGNIA_HOME
  let scratchHome = ""
  beforeAll(() => {
    scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "use-agent-session-"))
    process.env.COGNIA_HOME = scratchHome
  })
  afterAll(() => {
    if (previousHome === undefined) delete process.env.COGNIA_HOME
    else process.env.COGNIA_HOME = previousHome
    fs.rmSync(scratchHome, { recursive: true, force: true })
  })
  beforeEach(() => {
    createAgentExecutionHandle.mockClear()
    handleCancel.mockClear()
    handleRewindFiles.mockReset().mockResolvedValue({ status: "ready", paths: ["/a"] })
  })
  it.each(["provider", "backend"])(
    "rotates the transcript before a %s switch can send again",
    async (kind) => {
      const h = harness({ sessionId: "previous" })
      await act(async () => {
        await h.api().send("first")
        const changed =
          kind === "provider"
            ? h.api().switchProvider("another-provider", "fresh-model")
            : h.api().switchBackend("codex")
        await Promise.all([changed, h.api().send("next")])
      })
      const reset = h.actions.find((a) => a.type === "RESET")
      expect(reset?.sessionId).toBeTruthy()
      expect(reset?.sessionId).not.toBe("previous")
      expect(
        h.actions.findIndex((a) => a.type === "TURN_START" && a.prompt === "next")
      ).toBeGreaterThan(h.actions.findIndex((a) => a.type === "RESET"))
      expect(h.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: reset?.sessionId,
          config: expect.objectContaining(
            kind === "provider"
              ? { provider: "another-provider", model: "fresh-model" }
              : { agentBackend: "codex" }
          ),
        })
      )
    }
  )

  it("says at the start, and when it is switched back on, that Windows only partly supports the sandbox", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!
    Object.defineProperty(process, "platform", { ...platform, value: "win32" })
    try {
      const dispatch = jest.fn()
      const create = jest.fn() as unknown as CreateSession
      const props = (enabled: boolean) =>
        ({ ...config, locale: "en", sandbox: { enabled } }) as const
      const { rerender, unmount } = renderHook(
        ({ current }: { current: ResolvedConfig }) =>
          useAgentSession({
            config: current,
            dispatch,
            sessionId: "s1",
            createSession: create,
            subscribeSidecar: () => () => {},
            appendMcpLog: jest.fn(),
            createHooks: () => spyHookRunner(),
          }),
        { initialProps: { current: props(true) } }
      )
      const notices = () =>
        dispatch.mock.calls.filter(([action]) =>
          String(action.message).includes("only partly works on Windows")
        ).length
      expect(notices()).toBe(1)
      rerender({ current: props(false) })
      expect(notices()).toBe(1)
      rerender({ current: props(true) })
      expect(notices()).toBe(2)
      unmount()
    } finally {
      Object.defineProperty(process, "platform", platform)
    }
  })

  it("replaces the workflow session when switching between two active drafts", async () => {
    const h = harness()
    await act(async () => {
      h.api().enterCopilot("a")
      await h.api().send("draft A")
      h.api().enterCopilot("b")
      await h.api().send("draft B")
    })
    expect(h.close).toHaveBeenCalledTimes(1)
    expect(h.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: "workflow:b",
        sessionKind: "workflow-editor",
      })
    )
  })

  it("compacts a live external session without posting to the sidecar", async () => {
    const h = harness({ isLive: true, config: { agentBackend: "codex" } })
    await act(async () => {
      await h.api().send("initial")
      const pending = h.api().compact("preserve URLs")
      expect(h.requestCompact).not.toHaveBeenCalled()
      await pending
    })
    expect(h.compact).toHaveBeenCalledWith("preserve URLs")
  })

  it("passes changed settings to the live session as soon as the cache is invalidated", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("initial")
      h.api().invalidate({ systemPrompt: "new prompt" })
    })
    expect(h.invalidateOptions).toHaveBeenCalledWith({ systemPrompt: "new prompt" })
  })

  it("discards the native external thread when a conversation is rewound", async () => {
    const h = harness({ sessionId: "s", config: { agentBackend: "codex" } })
    await act(async () => {
      await h.api().send("discard me")
      writeExternalLink(scratchHome, "s", { backend: "codex", externalSessionId: "old" })
      expect(readExternalLink(scratchHome, "s")?.externalSessionId).toBe("old")
      await h.api().forkConversationAt(0, [{ id: "u", kind: "user", text: "x", turn: 0 }])
    })
    expect(readExternalLink(scratchHome, "s")).toBeUndefined()
  })

  it("echoes the prompt before render flush, preprocessing and external session creation", async () => {
    let flush!: () => void
    const flushed = new Promise<void>((resolve) => {
      flush = resolve
    })
    const h = harness({ flushPendingInput: () => flushed })
    const prepare = jest.fn(async () => "prepared prompt")
    let pending!: ReturnType<ReturnType<typeof h.api>["send"]>
    act(() => {
      pending = h.api().send("original prompt", prepare)
    })
    expect(h.actions).toEqual([{ type: "TURN_START", prompt: "original prompt" }])
    expect(h.create).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    await act(async () => {
      flush()
      await pending
    })
    expect(h.send).toHaveBeenCalledWith("prepared prompt", expect.anything())
    expect(h.actions.filter((a) => a.type === "TURN_START")).toHaveLength(1)
    expect(h.capture.beginTurn).toHaveBeenCalledWith(0, "prepared prompt")
  })

  it("keeps the submitted prompt visible when preparation fails and can send again", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("keep this input", async () => {
        throw new Error("skill lookup failed")
      })
    })
    expect(h.actions[0]).toEqual({ type: "TURN_START", prompt: "keep this input" })
    expect(h.actions.at(-1)).toMatchObject({ type: "TURN_ERROR", message: "skill lookup failed" })
    expect(h.create).not.toHaveBeenCalled()
    await act(async () => {
      await h.api().send("retry")
    })
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it("does not start the backend after cancellation during prompt preparation", async () => {
    let finish!: (value: string) => void
    const h = harness()
    let pending!: ReturnType<ReturnType<typeof h.api>["send"]>
    act(() => {
      pending = h.api().send(
        "stop preparing",
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
    })
    act(() => h.api().abort())
    await act(async () => {
      finish("prepared")
      await pending
    })
    expect(h.create).not.toHaveBeenCalled()
    expect(h.actions.at(-1)).toEqual({ type: "TURN_ABORTED" })
  })

  it("cancels while the submitted prompt is painting without starting the external agent", async () => {
    let flush!: () => void
    const h = harness({
      flushPendingInput: () =>
        new Promise<void>((resolve) => {
          flush = resolve
        }),
    })
    let pending!: ReturnType<ReturnType<typeof h.api>["send"]>
    act(() => {
      pending = h.api().send("cancel this")
    })
    act(() => h.api().abort())
    await act(async () => {
      flush()
      await pending
    })
    expect(h.create).not.toHaveBeenCalled()
    expect(h.actions).toContainEqual({ type: "TURN_ABORTED" })
  })

  it("send drives a turn and lazily creates the session once", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("hi")
    })
    await act(async () => {
      await h.api().send("again")
    })
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(h.actions.map((a) => a.type)).toEqual([
      "TURN_START",
      "NOTICE",
      "TURN_COMMIT",
      "TURN_START",
      "NOTICE",
      "TURN_COMMIT",
    ])
    expect(h.actions.filter((action) => action.type === "NOTICE")).toEqual([
      expect.objectContaining({ message: expect.stringContaining("Turn changes recorded") }),
      expect.objectContaining({ message: expect.stringContaining("Turn changes recorded") }),
    ])
  })

  it("gives the capture receipt a one-line form for narrow terminals (T31)", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("hi")
    })
    const receipt = h.actions.find((action) => action.type === "NOTICE")
    // The full receipt names the run and the workspace path; a 20-column
    // terminal shows only the short form, so the reply above stays on screen.
    expect(receipt).toMatchObject({
      message: expect.stringContaining("workspace"),
      compactMessage: "Turn changes recorded",
    })
  })

  it("binds the lazily-created session to the app session id (so /export finds the transcript)", async () => {
    // Without this binding the runner mints its OWN id and writes the transcript
    // there, while /export reads under the app id → "no turns".
    const h = harness({ sessionId: "app-session-1" })
    await act(async () => {
      await h.api().send("hi")
    })
    expect(h.create).toHaveBeenCalledWith({
      config: expect.anything(),
      sessionId: "app-session-1",
      onResolvedExecutionSpec: expect.any(Function),
      fileCheckpoints: true,
    })
  })

  it("omits sessionId when the app id is unknown (runner mints its own)", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("hi")
    })
    expect(h.create).toHaveBeenCalledWith({
      config: expect.anything(),
      onResolvedExecutionSpec: expect.any(Function),
      fileCheckpoints: true,
    })
  })

  it("interactive turns disable the wall-clock cap (timeoutMs: 0)", async () => {
    // An interactive agentic turn can run for many minutes; the 5-minute
    // wall-clock that run-and-capture defaults to (for headless/connector runs)
    // would kill it mid-progress. The TUI must opt out and rely on the idle
    // watchdog + per-tool deadline instead.
    const h = harness()
    await act(async () => {
      await h.api().send("hi")
    })
    expect(h.send).toHaveBeenCalledWith("hi", expect.objectContaining({ timeoutMs: 0 }))
  })

  it("folds a usage_headers message into a SET_RATE_LIMITS action", () => {
    const h = harness()
    act(() => {
      h.fireSidecar({
        type: "usage_headers",
        headers: {
          "anthropic-ratelimit-requests-limit": "100",
          "anthropic-ratelimit-requests-remaining": "40",
        },
      })
    })
    const rl = h.actions.find((a) => a.type === "SET_RATE_LIMITS")
    expect(rl).toBeDefined()
    expect(rl).toMatchObject({ snapshot: { meters: [{ kind: "requests", usedPct: 60 }] } })
  })

  it("ignores non-usage_headers and unparseable header payloads", () => {
    const h = harness()
    act(() => {
      h.fireSidecar({ type: "event", foo: 1 })
      h.fireSidecar({ type: "usage_headers", headers: null })
      h.fireSidecar({ type: "usage_headers", headers: { "x-other": "1" } })
      h.fireSidecar("not-an-object")
    })
    expect(h.actions.some((a) => a.type === "SET_RATE_LIMITS")).toBe(false)
  })

  it("captures an mcp_log event into MCP_LOG_APPEND and the file sink", () => {
    const h = harness()
    act(() => {
      h.fireSidecar({
        type: "mcp_log",
        ts: 5,
        level: "info",
        source: "stderr",
        server: "github",
        message: "connected",
      })
    })
    const appended = h.actions.find((a) => a.type === "MCP_LOG_APPEND")
    expect(appended).toMatchObject({
      entry: { level: "info", server: "github", message: "connected", source: "stderr" },
    })
    expect(h.appendMcpLog).toHaveBeenCalledWith(
      expect.objectContaining({ message: "connected", server: "github" })
    )
  })

  it("keeps a session's MCP log to its own pane and writes a shared line once (S09)", () => {
    const a = harness({ sessionId: "s-a" })
    const b = harness({ sessionId: "s-b" })
    const own = { type: "mcp_log", sessionId: "s-a", level: "info", message: "a's server" }
    const child = { type: "mcp_log", sessionId: "s-a::sub-1", level: "info", message: "a's child" }
    const shared = { type: "log", level: "warn", message: "sidecar-wide" }
    act(() => {
      // One sidecar bus: every pane hears the same event object.
      for (const payload of [own, child, shared]) {
        a.fireSidecar(payload)
        b.fireSidecar(payload)
      }
    })
    const messages = (h: typeof a) =>
      h.actions.flatMap((action) =>
        action.type === "MCP_LOG_APPEND" ? [action.entry.message] : []
      )
    expect(messages(a)).toEqual(["a's server", "a's child", "sidecar-wide"])
    expect(messages(b)).toEqual(["sidecar-wide"])
    expect(a.appendMcpLog.mock.calls.length + b.appendMcpLog.mock.calls.length).toBe(3)
    expect(b.appendMcpLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: "a's server" })
    )
  })

  it("captures the generic sidecar log stream tagged source=sidecar", () => {
    const h = harness()
    act(() => {
      h.fireSidecar({ type: "log", level: "warn", message: "hook slow" })
    })
    expect(h.actions.find((a) => a.type === "MCP_LOG_APPEND")).toMatchObject({
      entry: { level: "warn", message: "hook slow", source: "sidecar" },
    })
  })

  it("raises a throttled error toast on an mcp_log error (once per burst)", () => {
    const h = harness()
    act(() => {
      h.fireSidecar({
        type: "mcp_log",
        level: "error",
        source: "stderr",
        server: "db",
        message: "boom",
      })
      h.fireSidecar({
        type: "mcp_log",
        level: "error",
        source: "stderr",
        server: "db",
        message: "again",
      })
    })
    const toasts = h.actions.filter(
      (a) => a.type === "TOAST_PUSH" && a.message === 'MCP server "db" error'
    )
    // Both lines are captured, but only ONE toast fires for the burst.
    expect(h.actions.filter((a) => a.type === "MCP_LOG_APPEND")).toHaveLength(2)
    expect(toasts).toHaveLength(1)
  })

  it("does not toast for a non-error mcp_log or a generic sidecar log", () => {
    const h = harness()
    act(() => {
      h.fireSidecar({ type: "mcp_log", level: "warn", source: "stderr", message: "slow" })
      h.fireSidecar({ type: "log", level: "error", message: "internal only" })
    })
    expect(h.actions.some((a) => a.type === "TOAST_PUSH")).toBe(false)
  })

  it("surfaces a sidecar_exited event as SIDECAR_STATUS + an error toast", () => {
    const h = harness()
    act(() => {
      h.fireSidecar({ type: "sidecar_exited" })
    })
    expect(h.actions).toContainEqual({ type: "SIDECAR_STATUS", down: true })
    const toast = h.actions.find((a) => a.type === "TOAST_PUSH")
    expect(toast).toMatchObject({ severity: "error", message: "Agent backend stopped" })
  })

  it("fires SessionStart when the session is lazily created", async () => {
    const hooks = spyHookRunner()
    const h = harness({ hooks })
    await act(async () => {
      await h.api().send("hi")
    })
    expect(hooks.onSessionStart).toHaveBeenCalledTimes(1)
    // A second send reuses the session — no second SessionStart.
    await act(async () => {
      await h.api().send("again")
    })
    expect(hooks.onSessionStart).toHaveBeenCalledTimes(1)
  })

  it("fires SessionEnd on /clear (drop + reset)", async () => {
    const hooks = spyHookRunner()
    const h = harness({ hooks })
    await act(async () => {
      await h.api().send("hi")
    })
    await act(async () => {
      await h.api().clear("new-session")
    })
    expect(hooks.onSessionEnd).toHaveBeenCalledTimes(1)
  })

  it("SDK hints reach the overlay and stale always answers remain single-use", async () => {
    let resolved: unknown
    const h = harness({
      sendImpl: async (_p, o) => {
        void o
          .gate({
            type: "permission_request",
            sessionId: "s",
            requestId: "sdk-hints",
            toolUseID: "t",
            toolName: "Edit",
            input: {},
            defaultToNo: true,
            suppressAlwaysAllowRule: true,
          })
          .then((decision) => {
            resolved = decision
          })
        return result()
      },
    })
    await act(async () => {
      await h.api().send("change")
    })
    const action = h.actions.find(
      (action) => action.type === "OVERLAY_OPEN" && action.overlay.kind === "permission"
    )
    expect(action).toMatchObject({
      overlay: {
        index: 1,
        choices: [{ value: "allow" }, { value: "deny" }],
        req: { defaultToNo: true, suppressAlwaysAllowRule: true },
      },
    })
    await act(async () => {
      h.api().resolvePermission({ decision: "allow_always" })
    })
    expect(resolved).toEqual({ decision: "allow" })
  })

  it("fires PermissionRequest on a tool ask and PermissionDenied on deny", async () => {
    const hooks = spyHookRunner()
    const h = harness({
      hooks,
      sendImpl: async (_p, o) => {
        // Simulate the model requesting a tool mid-turn (fire-and-forget; the
        // gate promise resolves when the UI later calls resolvePermission).
        void o.gate({
          type: "permission_request",
          sessionId: "s",
          requestId: "req-1",
          toolUseID: "tool-1",
          toolName: "Bash",
          input: { command: "rm -rf build" },
        })
        return result()
      },
    })
    await act(async () => {
      await h.api().send("clean up")
    })
    expect(hooks.onPermissionRequest).toHaveBeenCalledWith("Bash", { command: "rm -rf build" })
    act(() => h.api().resolvePermission({ decision: "deny", message: "nope" }))
    expect(hooks.onPermissionDenied).toHaveBeenCalledWith("Bash", "nope")
  })

  it("runs a read-only shell command without asking anybody", async () => {
    const hooks = spyHookRunner()
    let decision: unknown
    const h = harness({
      hooks,
      sendImpl: async (_p, o) => {
        decision = await o.gate({
          type: "permission_request",
          sessionId: "s",
          requestId: "req-1",
          toolUseID: "tool-1",
          toolName: "Bash",
          input: { command: "ls -la packages" },
        })
        return result()
      },
    })
    await act(async () => {
      await h.api().send("what is in packages")
    })
    // `bash` is one tool rated by its worst possible use, so this used to open
    // the same "[high risk]" prompt as `rm -rf /`.
    expect(decision).toEqual({ decision: "allow" })
    expect(hooks.onPermissionRequest).not.toHaveBeenCalled()
  })

  it("raises a rate-limit toast when a meter crosses crit, de-duped per level", () => {
    const h = harness()
    const critHeaders = {
      "anthropic-ratelimit-requests-limit": "100",
      "anthropic-ratelimit-requests-remaining": "5", // 95% used → crit
    }
    act(() => h.fireSidecar({ type: "usage_headers", headers: critHeaders }))
    const first = h.actions.filter((a) => a.type === "TOAST_PUSH")
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({
      severity: "warn",
      message: expect.stringMatching(/Approaching/),
    })
    // A second reading at the same crit level must NOT re-toast.
    act(() => h.fireSidecar({ type: "usage_headers", headers: critHeaders }))
    expect(h.actions.filter((a) => a.type === "TOAST_PUSH")).toHaveLength(1)
    // Escalating to exceeded toasts again (a new, more severe level).
    act(() =>
      h.fireSidecar({
        type: "usage_headers",
        headers: { ...critHeaders, "anthropic-ratelimit-requests-remaining": "0" },
      })
    )
    const all = h.actions.filter((a) => a.type === "TOAST_PUSH")
    expect(all).toHaveLength(2)
    expect(all[1]).toMatchObject({ severity: "error" })
  })

  it("clear closes the session and dispatches RESET", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("hi")
    })
    await act(async () => {
      await h.api().clear("ses-2")
    })
    expect(h.close).toHaveBeenCalled()
    expect(h.actions.at(-1)).toEqual({ type: "RESET", sessionId: "ses-2" })
  })

  it("clear mid-turn aborts the in-flight turn (clean interrupt, no stray error cell)", async () => {
    // /clear bypasses the busy gate, so it can fire while a turn streams. Killing
    // the sidecar from under a live capture must route through the abort path
    // (TURN_ABORTED) not the error path (TURN_ERROR), and the RESET must wipe it.
    const actions: TuiAction[] = []
    const dispatch = (a: TuiAction) => actions.push(a)
    let capturedSignal: AbortSignal | undefined
    const send = jest.fn(
      (_p: string, opts: { signal?: AbortSignal }) =>
        new Promise<RunAndCaptureResult>((_resolve, reject) => {
          capturedSignal = opts.signal
          opts.signal?.addEventListener("abort", () => reject(new Error("aborted")))
        })
    )
    const create = jest.fn(() => ({
      sessionId: "s",
      send,
      close: jest.fn(async () => {}),
      isLive: () => true,
    })) as unknown as CreateSession
    const capture = {
      beginTurn: jest.fn(() => 1),
      onToolCall: jest.fn(),
      commit: jest.fn(),
      list: jest.fn(() => []),
      store: { rewindFiles: jest.fn() },
    }
    const { result: hook } = renderHook(() =>
      useAgentSession({
        config,
        dispatch,
        createSession: create,
        subscribeSidecar: () => () => undefined,
        requestCompact: jest.fn(async () => undefined),
        createCheckpoints: () => capture as never,
      })
    )
    let turn: Promise<unknown>
    await act(async () => {
      turn = hook.current.send("hi") // hangs until aborted
      await Promise.resolve()
    })
    await act(async () => {
      await hook.current.clear("ses-2")
      await turn
    })
    expect(capturedSignal?.aborted).toBe(true)
    const types = actions.map((a) => a.type)
    expect(types).toContain("TURN_ABORTED")
    expect(types).not.toContain("TURN_ERROR")
    expect(actions.at(-1)).toEqual({ type: "RESET", sessionId: "ses-2" })
  })

  it("switchModel and switchThinking dispatch and drop the session", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("hi")
    })
    await act(async () => {
      await h.api().switchModel("claude-y")
    })
    expect(h.actions).toContainEqual({ type: "SET_MODEL", model: "claude-y" })
    await act(async () => {
      await h.api().switchThinking("high")
    })
    expect(h.actions).toContainEqual({ type: "SET_THINKING", level: "high" })
    expect(h.close).toHaveBeenCalled()
  })

  it("listThinkingLevels may create a session to read the live ladder", async () => {
    const h = harness()
    // No turn yet — reading the ladder is what materializes the ACP session
    // (Devin only answers thought_level once a session exists), so `create`
    // running here is the contract, not a leak.
    let levels: unknown
    await act(async () => {
      levels = await h.api().listThinkingLevels()
    })
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(h.listThinkingLevels).toHaveBeenCalled()
    expect(levels).toEqual(["medium", "high", "max"])
  })

  it("applyThinkingLevel never spawns a session just to write to it", async () => {
    const h = harness()
    let landed: unknown
    await act(async () => {
      landed = await h.api().applyThinkingLevel("high")
    })
    // Nothing live yet → undefined; the pick rides the next turn instead.
    expect(h.create).not.toHaveBeenCalled()
    expect(h.setThinkingLevel).not.toHaveBeenCalled()
    expect(landed).toBeUndefined()

    await act(async () => {
      await h.api().send("hi")
    })
    await act(async () => {
      landed = await h.api().applyThinkingLevel("high")
    })
    expect(h.setThinkingLevel).toHaveBeenCalledWith("high")
    expect(landed).toBe("swe-2-high")
  })

  it("waits for teardown and creates the next session in the new directory", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("first")
    })
    let release!: () => void
    h.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    await act(async () => {
      const switching = h.api().changeCwd("/new/dir")
      const sending = h.api().send("second")
      expect(h.create).toHaveBeenCalledTimes(1)
      expect(h.actions).not.toContainEqual(
        expect.objectContaining({
          type: "SET_CWD",
          config: expect.objectContaining({ cwd: "/new/dir" }),
        })
      )
      await Promise.resolve()
      release()
      await switching
      await sending
    })
    expect(h.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ config: expect.objectContaining({ cwd: "/new/dir" }) })
    )
  })

  it("serializes overlapping sends so the second turn waits for the first", async () => {
    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const prompts: string[] = []
    const h = harness({
      sendImpl: async (prompt) => {
        prompts.push(prompt)
        if (prompt === "first") await gate
        return result()
      },
    })
    let first!: Promise<unknown>
    let second!: Promise<unknown>
    await act(async () => {
      first = h.api().send("first")
      await Promise.resolve()
    })
    // A send fired while the first is still in flight must not reach the
    // session — before the chain, it opened a second concurrent turn.
    await act(async () => {
      second = h.api().send("second")
      await Promise.resolve()
    })
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(prompts).toEqual(["first"])
    expect(h.api().sendInFlight()).toBe(true)
    await act(async () => {
      releaseFirst()
      await first
      await second
    })
    expect(h.send).toHaveBeenCalledTimes(2)
    expect(prompts).toEqual(["first", "second"])
    expect(h.api().sendInFlight()).toBe(false)
  })

  it("does not wedge queued sends behind a failed turn", async () => {
    const prompts: string[] = []
    const h = harness({
      sendImpl: async (prompt) => {
        prompts.push(prompt)
        if (prompt === "first") throw new Error("provider blew up")
        return result()
      },
    })
    let first!: Promise<unknown>
    let second!: Promise<unknown>
    await act(async () => {
      first = h.api().send("first")
      await Promise.resolve()
    })
    await act(async () => {
      second = h.api().send("second")
      await Promise.resolve()
    })
    await act(async () => {
      await first
      await second
    })
    expect(prompts).toEqual(["first", "second"])
    expect(h.api().sendInFlight()).toBe(false)
  })

  it("reports a send waiting on a failed workspace switch through the normal turn error path", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("first")
    })
    let rejectClose!: (error: Error) => void
    h.close.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectClose = reject
        })
    )
    await act(async () => {
      const switching = h.api().changeCwd("/new/dir")
      const sending = h.api().send("second")
      await Promise.resolve()
      rejectClose(new Error("close failed"))
      await expect(switching).rejects.toThrow("close failed")
      await expect(sending).resolves.toBeNull()
    })
    expect(h.actions).toContainEqual(expect.objectContaining({ type: "TURN_ERROR" }))
  })

  it("does not change the displayed directory when teardown fails", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("first")
    })
    h.close.mockRejectedValueOnce(new Error("close failed"))
    await act(async () => {
      await expect(h.api().changeCwd("/new/dir")).rejects.toThrow("close failed")
    })
    expect(h.actions).not.toContainEqual(
      expect.objectContaining({
        type: "SET_CWD",
        config: expect.objectContaining({ cwd: "/new/dir" }),
      })
    )
  })

  it("reloads hook configuration and recreates the next session without clearing the transcript", async () => {
    const createHooks = jest.fn(() => spyHookRunner())
    const h = harness({ createHooks })
    await act(async () => {
      await h.api().send("first")
    })
    expect(createHooks).toHaveBeenCalledTimes(1)
    await act(async () => {
      await h.api().reloadHooks!()
    })
    expect(h.close).toHaveBeenCalledTimes(1)
    expect(createHooks).toHaveBeenCalledTimes(2)
    await act(async () => {
      await h.api().send("second")
    })
    expect(h.create).toHaveBeenCalledTimes(2)
    expect(h.actions.some((action) => action.type === "RESET")).toBe(false)
  })

  it("uses reloaded hooks and the current approval queue for a send waiting on reload", async () => {
    const runners: jest.Mocked<HookRunner>[] = []
    const createHooks = jest.fn(() => {
      const runner = spyHookRunner()
      runners.push(runner)
      return runner
    })
    let ask = false
    const h = harness({
      createHooks,
      sendImpl: async (_prompt, options) => {
        if (ask)
          await options.gate({
            type: "permission_request",
            sessionId: "s",
            requestId: "req",
            toolUseID: "tool",
            toolName: "Bash",
            input: { command: "rm file" },
          })
        return result()
      },
    })
    await act(async () => {
      await h.api().send("first")
    })
    let release!: () => void
    h.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    let sending!: Promise<unknown>
    await act(async () => {
      const reload = h.api().reloadHooks!()
      ask = true
      sending = h.api().send("second")
      await Promise.resolve()
      release()
      await reload
    })
    await waitFor(() => expect(runners[1].onPermissionRequest).toHaveBeenCalled())
    await act(async () => {
      h.api().resolvePermission({ decision: "allow" })
      await sending
    })
    expect(runners[1].onPrompt).toHaveBeenCalledWith("second")
    expect(runners[0].onPrompt).not.toHaveBeenCalledWith("second")
  })

  it("refuses hook reload while a response is active", async () => {
    let finish!: () => void
    const h = harness({
      sendImpl: () =>
        new Promise((resolve) => {
          finish = () => resolve(result())
        }),
    })
    let sending!: Promise<unknown>
    await act(async () => {
      sending = h.api().send("first")
    })
    await act(async () => {
      await expect(h.api().reloadHooks!()).rejects.toThrow()
    })
    expect(h.close).not.toHaveBeenCalled()
    await act(async () => {
      finish()
      await sending
    })
  })

  it("surfaces hook reload teardown errors and allows retry", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("first")
    })
    h.close.mockRejectedValueOnce(new Error("close failed"))
    await act(async () => {
      await expect(h.api().reloadHooks!()).rejects.toThrow("close failed")
    })
    await act(async () => {
      await expect(h.api().reloadHooks!()).resolves.toBeUndefined()
    })
  })

  it("warns about a mode model outside the provider catalog without changing the selection", () => {
    const h = harness({
      config: {
        provider: "deepseek",
        providers: {},
        agentMode: "reviewer",
        agentModeModel: "claude-sonnet-4-6",
      },
    })
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message: expect.stringMatching(/deepseek.*claude-sonnet-4-6/),
    })
  })

  it("sets the mode model before the next session starts", async () => {
    const h = harness()
    await act(async () => {
      await h.api().switchAgentMode("reviewer", "reviewer-model")
    })
    expect(h.actions).toContainEqual({
      type: "SET_AGENT_MODE",
      modeId: "reviewer",
      modeModel: "reviewer-model",
    })
  })

  it("changeCwd starts a new session in the new workspace (S06)", async () => {
    const h = harness({ sessionId: "ses-old-workspace" })
    await act(async () => {
      await h.api().send("hi")
    })
    await act(async () => {
      await h.api().changeCwd("/new/dir")
    })
    expect(h.actions).toContainEqual(
      expect.objectContaining({
        type: "SET_CWD",
        config: expect.objectContaining({ cwd: "/new/dir" }),
      })
    )
    expect(h.close).toHaveBeenCalled()
    const reset = h.actions.find(
      (action): action is { type: "RESET"; sessionId: string } => action.type === "RESET"
    )
    expect(reset?.sessionId).toBeTruthy()
    expect(reset?.sessionId).not.toBe("ses-old-workspace")
    await act(async () => {
      await h.api().send("in the new workspace")
    })
    const created = (h.create as jest.Mock).mock.calls.map(([params]) => params)
    expect(created.at(-1)).toMatchObject({
      sessionId: reset!.sessionId,
      config: expect.objectContaining({ cwd: "/new/dir" }),
    })
  })

  it("switchMode mutates a LIVE session in place without dropping it (context preserved)", async () => {
    const h = harness({ isLive: true })
    await act(async () => {
      await h.api().send("hi")
    })
    await act(async () => {
      await h.api().switchMode("acceptEdits")
    })
    expect(h.actions).toContainEqual({ type: "SET_MODE", mode: "acceptEdits" })
    expect(h.setPermissionMode).toHaveBeenCalledWith("acceptEdits")
    // The session is NOT torn down — the in-process conversation survives.
    expect(h.close).not.toHaveBeenCalled()
  })

  it("commits a live mode only after acknowledgement and preserves it after refusal", async () => {
    const h = harness({ isLive: true })
    await act(async () => {
      await h.api().send("hi")
    })
    let acknowledge!: () => void
    h.setPermissionMode.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          acknowledge = () => resolve("plan")
        })
    )
    let switching!: Promise<void>
    await act(async () => {
      switching = h.api().switchMode("plan")
    })
    expect(h.actions).not.toContainEqual({ type: "SET_MODE", mode: "plan" })
    await act(async () => {
      acknowledge()
      await switching
    })
    expect(h.actions).toContainEqual({ type: "SET_MODE", mode: "plan" })
    h.setPermissionMode.mockRejectedValueOnce(new Error("SDK refused"))
    await act(async () => {
      await h.api().switchMode("acceptEdits")
    })
    expect(h.actions).not.toContainEqual({ type: "SET_MODE", mode: "acceptEdits" })
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message: "Permission mode unchanged: SDK refused",
    })
  })

  it("shows the mode the agent put in force when it differs from the one asked for", async () => {
    const h = harness({ isLive: true })
    await act(async () => {
      await h.api().send("hi")
    })
    h.setPermissionMode.mockResolvedValueOnce("default")
    await act(async () => {
      await h.api().switchMode("bypassPermissions")
    })
    expect(h.actions).toContainEqual({ type: "SET_MODE", mode: "default" })
    expect(h.actions).not.toContainEqual({ type: "SET_MODE", mode: "bypassPermissions" })
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message: "The agent put default in force instead of bypassPermissions.",
    })
  })

  it("says a mode waits for the next message when the running agent cannot switch", async () => {
    const h = harness({ isLive: true })
    await act(async () => {
      await h.api().send("hi")
    })
    h.setPermissionMode.mockResolvedValueOnce(null)
    await act(async () => {
      await h.api().switchMode("plan")
    })
    expect(h.actions).toContainEqual({ type: "SET_MODE", mode: "plan" })
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message:
        "plan takes effect on your next message — this agent cannot change its permission mode while it is running, so its context restarts.",
    })
  })

  it("switchMode before a session is live only dispatches (no control message, no drop)", async () => {
    const h = harness({ isLive: false })
    await act(async () => {
      await h.api().switchMode("plan")
    })
    expect(h.actions).toContainEqual({ type: "SET_MODE", mode: "plan" })
    expect(h.setPermissionMode).not.toHaveBeenCalled()
    expect(h.close).not.toHaveBeenCalled()
  })

  it("resume adopts a session id and loads its cells", async () => {
    const h = harness()
    await act(async () => {
      await h.api().resume("ses-old", [{ id: "r0", kind: "user", text: "old" }])
    })
    expect(h.create).toHaveBeenCalledWith({
      config: expect.anything(),
      sessionId: "ses-old",
      onResolvedExecutionSpec: expect.any(Function),
      fileCheckpoints: true,
    })
    expect(h.actions).toContainEqual({ type: "RESET", sessionId: "ses-old" })
    expect(h.actions).toContainEqual({
      type: "LOAD_CELLS",
      cells: [{ id: "r0", kind: "user", text: "old" }],
    })
  })

  it("keeps the next send on the shown session when resuming another fails (S08)", async () => {
    const h = harness({ sessionId: "ses-shown" })
    const create = h.create as jest.Mock
    create.mockImplementationOnce(() => {
      throw new Error("backend unavailable")
    })
    await act(async () => {
      await expect(
        h.api().resume("ses-broken", [{ id: "r0", kind: "user", text: "old" }])
      ).rejects.toThrow("backend unavailable")
    })
    expect(h.actions).not.toContainEqual({ type: "RESET", sessionId: "ses-broken" })
    await act(async () => {
      await h.api().send("next")
    })
    expect(create.mock.calls.map(([params]) => params.sessionId)).toEqual([
      "ses-broken",
      "ses-shown",
    ])
  })

  it("resolvePermission resolves the gate and closes the overlay", () => {
    const h = harness()
    act(() => {
      h.api().resolvePermission({ decision: "allow" })
    })
    expect(h.actions).toContainEqual({ type: "OVERLAY_CLOSE" })
  })

  it("auto-approves a persisted tool through the gate without opening the overlay", async () => {
    const actions: TuiAction[] = []
    const dispatch = (a: TuiAction) => actions.push(a)
    let decision: CapturePermissionDecision | undefined
    const send = jest.fn(
      async (_p: string, opts: { gate: (r: unknown) => Promise<CapturePermissionDecision> }) => {
        decision = await opts.gate({ toolName: "mcp__cognia-tools__bash", input: {} })
        return result()
      }
    )
    const create = jest.fn(() => ({
      sessionId: "s",
      send,
      close: jest.fn(async () => {}),
      isLive: () => false,
    })) as unknown as CreateSession
    const capture = {
      beginTurn: jest.fn(() => 1),
      onToolCall: jest.fn(),
      commit: jest.fn(),
      list: jest.fn(() => []),
      store: { rewindFiles: jest.fn() },
    }
    const { result: hook } = renderHook(() =>
      useAgentSession({
        config,
        dispatch,
        createSession: create,
        subscribeSidecar: () => () => undefined,
        requestCompact: jest.fn(async () => undefined),
        createCheckpoints: () => capture as never,
        resolveApprovedTools: () => new Set(["mcp__cognia-tools__bash"]),
      })
    )
    await act(async () => {
      await hook.current.send("hi")
    })
    expect(decision).toEqual({ decision: "allow" })
    expect(actions.some((a) => a.type === "OVERLAY_OPEN")).toBe(false)
  })

  it("rememberApproval makes a later request to the same tool auto-approve", async () => {
    const actions: TuiAction[] = []
    const dispatch = (a: TuiAction) => actions.push(a)
    let decision: CapturePermissionDecision | undefined
    const send = jest.fn(
      async (_p: string, opts: { gate: (r: unknown) => Promise<CapturePermissionDecision> }) => {
        decision = await opts.gate({ toolName: "Edit", input: {} })
        return result()
      }
    )
    const create = jest.fn(() => ({
      sessionId: "s",
      send,
      close: jest.fn(async () => {}),
      isLive: () => false,
    })) as unknown as CreateSession
    const capture = {
      beginTurn: jest.fn(() => 1),
      onToolCall: jest.fn(),
      commit: jest.fn(),
      list: jest.fn(() => []),
      store: { rewindFiles: jest.fn() },
    }
    const { result: hook } = renderHook(() =>
      useAgentSession({
        config,
        dispatch,
        createSession: create,
        subscribeSidecar: () => () => undefined,
        requestCompact: jest.fn(async () => undefined),
        createCheckpoints: () => capture as never,
        resolveApprovedTools: () => new Set(),
      })
    )
    act(() => {
      hook.current.rememberApproval("Edit")
    })
    await act(async () => {
      await hook.current.send("hi")
    })
    expect(decision).toEqual({ decision: "allow" })
    expect(actions.some((a) => a.type === "OVERLAY_OPEN")).toBe(false)
  })

  it("rechecks persisted grants after revocation in the same live session", async () => {
    const grants = new Set(["Edit"])
    const actions: TuiAction[] = []
    const dispatch = (a: TuiAction) => actions.push(a)
    let decision: CapturePermissionDecision | undefined
    const send = jest.fn(
      async (_p: string, opts: { gate: (r: unknown) => Promise<CapturePermissionDecision> }) => {
        decision = await opts.gate({ toolName: "Edit", input: {} })
        return result()
      }
    )
    const create = jest.fn(() => ({
      sessionId: "s",
      send,
      close: jest.fn(async () => {}),
      isLive: () => false,
    })) as unknown as CreateSession
    const capture = {
      beginTurn: jest.fn(() => 1),
      onToolCall: jest.fn(),
      commit: jest.fn(),
      list: jest.fn(() => []),
      store: { rewindFiles: jest.fn() },
    }
    const { result: hook } = renderHook(() =>
      useAgentSession({
        config,
        dispatch,
        createSession: create,
        subscribeSidecar: () => () => undefined,
        requestCompact: jest.fn(async () => undefined),
        createCheckpoints: () => capture as never,
        resolveApprovedTools: () => grants,
      })
    )
    act(() => {
      hook.current.rememberApproval("Edit")
    })
    await act(async () => {
      await hook.current.send("hi")
    })
    expect(decision).toEqual({ decision: "allow" })
    expect(actions.some((a) => a.type === "OVERLAY_OPEN")).toBe(false)
    grants.clear()
    let pending: Promise<RunAndCaptureResult | null>
    act(() => {
      pending = hook.current.send("after revoke")
    })
    await waitFor(() => expect(actions.some((a) => a.type === "OVERLAY_OPEN")).toBe(true))
    await act(async () => {
      hook.current.denyPendingPermissions("revoked")
      await pending!
    })
    expect(decision?.decision).toBe("deny")
  })

  it.each(["close", "unmount"])("releases pending compaction on %s", async (operation) => {
    const h = harness({ isLive: true })
    await act(async () => {
      await h.api().send("hello")
    })
    jest.useFakeTimers()
    const setTimer = jest.spyOn(globalThis, "setTimeout")
    const clearTimer = jest.spyOn(globalThis, "clearTimeout")
    try {
      let settled = false
      const pending = h
        .api()
        .compact()
        .then(() => {
          settled = true
        })
      expect(jest.getTimerCount()).toBe(1)
      const compactTimer = setTimer.mock.results.find(
        (_, i) => setTimer.mock.calls[i][1] === 30_000
      )?.value
      expect(compactTimer).toBeDefined()
      await act(async () => {
        if (operation === "close") await h.api().close()
        else h.unmount()
      })
      expect(settled).toBe(true)
      expect(clearTimer).toHaveBeenCalledWith(compactTimer)
      await pending
    } finally {
      setTimer.mockRestore()
      clearTimer.mockRestore()
      jest.useRealTimers()
    }
  })

  it("compact notices when there is no live session yet", async () => {
    const h = harness({ isLive: false })
    await act(async () => {
      await h.api().send("hi") // creates the (non-live) session
    })
    await act(async () => {
      await h.api().compact("focus")
    })
    expect(h.requestCompact).not.toHaveBeenCalled()
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message: "Nothing to compact yet — send a message first.",
    })
  })

  it("resumes idle Claude for a focused manual compaction", async () => {
    const h = harness({ isLive: false, resolvedSpec: nativeSpec() })
    await act(async () => {
      await h.api().send("first")
    })
    await act(async () => {
      await h.api().compact("retain the tests")
    })
    expect(h.send).toHaveBeenLastCalledWith("/compact retain the tests", expect.anything())
    expect(h.requestCompact).not.toHaveBeenCalled()
  })

  it("sends the checkpoint turn identity and refuses absent boundaries instead of compacting all", async () => {
    const h = harness({ isLive: true, lastTurnId: "s:t4" })
    await act(async () => {
      await h.api().send("fourth")
    })
    await act(async () => {
      const pending = h.api().compact("decisions", 1)
      h.fireSidecar({
        type: "event",
        sessionId: "s",
        event: {
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 42, post_tokens: 7 },
        },
      })
      await pending
    })
    expect(h.requestCompact).toHaveBeenCalledWith("s", "decisions", "s:t4")
    await act(async () => {
      await h.api().compact("decisions", 9)
    })
    expect(h.requestCompact).toHaveBeenCalledTimes(1)
  })

  it("compact sends the control message and renders the boundary on a live session", async () => {
    const h = harness({ isLive: true })
    await act(async () => {
      await h.api().send("hi")
    })
    await act(async () => {
      const pending = h.api().compact("the API changes")
      // The sidecar streams the boundary back on the event channel.
      h.fireSidecar({
        type: "event",
        sessionId: "s",
        event: {
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 45_000, post_tokens: 8_000 },
        },
      })
      await pending
    })
    expect(h.requestCompact).toHaveBeenCalledWith("s", "the API changes")
    expect(h.actions).toContainEqual({
      type: "COMPACT_BOUNDARY",
      trigger: "manual",
      preTokens: 45_000,
      postTokens: 8_000,
    })
  })

  it("default compact verifies CLI visibility and passes HOST_OWNED_TRANSCRIPT_CONTROL to compactSession", async () => {
    const mockedCompact = jest.mocked(mockCompactSession)
    mockedCompact.mockClear()
    const actions: TuiAction[] = []
    const sidecarHandlers = new Set<(p: unknown) => void>()
    const assertPersonalControlVisibility = jest.fn(async () => undefined)
    const create: CreateSession = jest.fn(() => ({
      sessionId: "s",
      send: jest.fn(async () => result()),
      close: jest.fn(async () => {}),
      invalidateOptions: jest.fn(),
      setPermissionMode: jest.fn(async (mode: string) => mode),
      listThinkingLevels: jest.fn(async () => []),
      setThinkingLevel: jest.fn(async () => undefined),
      isLive: () => true,
      assertPersonalControlVisibility,
    })) as unknown as CreateSession
    const { result: hook, unmount } = renderHook(() =>
      useAgentSession({
        config,
        dispatch: (action) => actions.push(action),
        createSession: create,
        subscribeSidecar: (handler) => {
          sidecarHandlers.add(handler)
          return () => void sidecarHandlers.delete(handler)
        },
      })
    )
    try {
      await act(async () => {
        await hook.current.send("hi")
      })
      await act(async () => {
        const pending = hook.current.compact("keep decisions")
        await Promise.resolve()
        for (const handler of sidecarHandlers) {
          handler({
            type: "event",
            sessionId: "s",
            event: {
              type: "system",
              subtype: "compact_boundary",
              compact_metadata: { trigger: "manual", pre_tokens: 10_000, post_tokens: 2_000 },
            },
          })
        }
        await pending
      })
      expect(assertPersonalControlVisibility).toHaveBeenCalledTimes(1)
      expect(mockedCompact).toHaveBeenCalledWith("s", "keep decisions", {
        hostOwnedTranscriptControl: HOST_OWNED_TRANSCRIPT_CONTROL,
      })

      mockedCompact.mockClear()
      assertPersonalControlVisibility.mockRejectedValueOnce(
        new Error("personal_visibility_changed")
      )
      await act(async () => {
        await hook.current.compact("blocked")
      })
      expect(mockedCompact).not.toHaveBeenCalled()
      expect(actions).toContainEqual({
        type: "NOTICE",
        message: "Compaction failed: personal_visibility_changed",
      })

      // Aborting/closing while assertPersonalControlVisibility is pending must
      // not dispatch a stale compact against a closed or replaced session.
      mockedCompact.mockClear()
      let releaseVisibility!: () => void
      assertPersonalControlVisibility.mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            releaseVisibility = () => resolve(undefined)
          })
      )
      let stalePending!: Promise<void>
      act(() => {
        stalePending = hook.current.compact("stale")
      })
      await act(async () => {
        await hook.current.close()
        releaseVisibility()
        await stalePending
      })
      expect(mockedCompact).not.toHaveBeenCalled()
    } finally {
      unmount()
    }
  })

  it("drops the session on a NON-recoverable error (dead sidecar) so the next send respawns", async () => {
    const h = harness()
    // First send succeeds — session is created lazily.
    await act(async () => {
      await h.api().send("hi")
    })
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(h.close).not.toHaveBeenCalled()
    // A dead sidecar is unrecoverable → runTurn returns { ok: false, recoverable: false }.
    h.send.mockRejectedValueOnce(new RunAndCaptureError("sidecar exited mid-run", "sidecar_exited"))
    await act(async () => {
      await h.api().send("crash")
    })
    expect(h.actions).toContainEqual(
      expect.objectContaining({
        type: "TURN_ERROR",
        message: "sidecar exited mid-run",
        category: "sidecar",
      })
    )
    // …and the drop is announced permanently: the transcript above still shows
    // the whole conversation, but the respawned agent can no longer see it.
    expect(h.actions.at(-1)).toMatchObject({
      type: "NOTICE",
      message: expect.stringContaining("no longer visible") as unknown as string,
    })
    // The stale session is dropped — close called, gate reset.
    expect(h.close).toHaveBeenCalled()
    // The next send creates a fresh session.
    h.send.mockResolvedValueOnce(result())
    await act(async () => {
      await h.api().send("recovery")
    })
    expect(h.create).toHaveBeenCalledTimes(2)
  })

  it("surfaces a session that fails to be CREATED instead of swallowing the prompt", async () => {
    // e.g. `cognia-agent chat --backend cdoex` — the factory throws synchronously,
    // outside the turn engine's try, so the message used to vanish silently.
    const h = harness({ createError: new Error("Unknown external-agent backend: cdoex") })

    await act(async () => {
      await h.api().send("hi")
    })

    expect(h.actions.at(-1)).toMatchObject({
      type: "TURN_ERROR",
      message: "Unknown external-agent backend: cdoex",
    })
    expect(h.send).not.toHaveBeenCalled()
  })

  it("retires an idle executor before capture settlement and announces its context reset", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("hi")
    })
    expect(h.create).toHaveBeenCalledTimes(1)
    // A timeout can reject before its bounded interrupt drain has stopped all
    // mutations. Capture therefore requires authoritative executor teardown.
    h.send.mockRejectedValueOnce(new RunAndCaptureError("stream idle for 60000ms", "session_error"))
    await act(async () => {
      await h.api().send("stall")
    })
    expect(h.actions).toContainEqual(
      expect.objectContaining({
        type: "TURN_ERROR",
        message: "stream idle for 60000ms",
        category: "timeout",
      })
    )
    expect(h.close).toHaveBeenCalledTimes(1)
    expect(h.actions.at(-1)).toMatchObject({
      type: "NOTICE",
      message: expect.stringContaining("no longer visible"),
    })
    h.send.mockResolvedValueOnce(result())
    await act(async () => {
      await h.api().send("continue")
    })
    expect(h.create).toHaveBeenCalledTimes(2)
  })

  it("abort and close are safe to call", async () => {
    const h = harness()
    expect(() => h.api().abort()).not.toThrow()
    await act(async () => {
      await h.api().close()
    })
  })

  it("drains the interrupted send before closing and fences queued sends", async () => {
    let finish!: () => void
    let signal!: AbortSignal
    const h = harness({
      sendImpl: async (_prompt, options) => {
        signal = options.signal!
        return await new Promise((resolve) => {
          finish = () => resolve(result())
        })
      },
    })
    let running!: Promise<unknown>
    let queued!: Promise<unknown>
    act(() => {
      running = h.api().send("active")
      queued = h.api().send("must not start")
    })
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1))
    let closing!: Promise<void>
    act(() => {
      closing = h.api().close()
    })
    expect(signal.aborted).toBe(true)
    expect(h.close).not.toHaveBeenCalled()
    await act(async () => {
      finish()
      await Promise.all([running, queued, closing])
    })
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.close).toHaveBeenCalledTimes(1)
    await act(async () => {
      await h.api().send("after shutdown")
    })
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it("restores the last completed edit after closing without listing checkpoints", async () => {
    const home = fs.mkdtempSync(path.join(scratchHome, "checkpoint-exit-"))
    const file = path.join(home, "last.txt")
    fs.writeFileSync(file, "before the final turn\n")
    const makeCapture = (getSessionId: () => string) =>
      createCheckpointCapture({ home, getSessionId, fs: realCheckpointFs, now: Date.now })
    const h = harness({
      createCheckpoints: makeCapture,
      sendImpl: async () => {
        h.fireSidecar({
          type: "file_pre_mutation",
          sessionId: "s",
          entries: [
            {
              path: file,
              before: "file",
              contentBase64: Buffer.from("before the final turn\n").toString("base64"),
            },
          ],
        })
        fs.writeFileSync(file, "after the final turn\n")
        return result()
      },
    })
    await act(async () => {
      await h.api().send("edit last.txt")
    })
    // Normal exit unmounts before async backend cleanup finishes. The turn
    // must already be durable, independently of that cleanup.
    expect(makeCapture(() => "s").list()).toHaveLength(1)
    await act(async () => {
      await h.api().close()
    })

    // A new capture has none of the previous process's pending turn state.
    const resumed = makeCapture(() => "s")
    const checkpoints = resumed.list()
    expect(checkpoints).toHaveLength(1)
    expect(checkpoints[0].label).toBe("edit last.txt")
    resumed.store.rewindFiles("s", checkpoints[0]!.seq)
    expect(fs.readFileSync(file, "utf8")).toBe("before the final turn\n")
  })

  it("listCheckpoints maps the capture's checkpoints", () => {
    const h = harness()
    expect(h.api().listCheckpoints()).toEqual([
      { seq: 1, label: "first prompt", ts: 1, fileCount: 1, filesOnly: false },
    ])
  })

  it("rewind files undoes that turn and every later one without touching the conversation", async () => {
    const h = harness({ sessionId: "s" })
    await act(async () => {
      await h.api().rewind(1, "files", [])
    })
    expect(h.rewindFiles).toHaveBeenCalledWith("s", 1)
    expect(h.dropFrom).not.toHaveBeenCalled()
    expect(h.actions.some((a) => a.type === "LOAD_CELLS")).toBe(false)
  })

  it("rewind files reports the paths it kept because the user changed them", async () => {
    const h = harness({ sessionId: "s" })
    h.rewindFiles.mockReturnValue({
      restored: [],
      notRestored: [{ absPath: "/w/user-edited.ts", reason: "changed" }],
    })
    await act(async () => {
      await h.api().rewind(1, "files", [])
    })
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message: "Not restored: /w/user-edited.ts (changed since that turn; kept).",
      severity: "warn",
    })
  })

  it("rewind refuses while a turn is running", async () => {
    let finish!: () => void
    const h = harness({
      sessionId: "s",
      sendImpl: () => new Promise((resolve) => (finish = () => resolve(result()))),
    })
    let running!: Promise<unknown>
    act(() => {
      running = h.api().send("long turn")
    })
    await waitFor(() => expect(h.send).toHaveBeenCalledTimes(1))
    await act(async () => {
      await h.api().rewind(1, "both", [])
    })
    expect(h.rewindFiles).not.toHaveBeenCalled()
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message: "A turn is running. Stop it first (Esc), then rewind.",
      severity: "warn",
    })
    await act(async () => {
      finish()
      await running
    })
  })

  it("listPatchRecoveries and recoverPartialPatch drive Host partial-patch recovery and report conflicts", async () => {
    const h = harness({ sessionId: "s-patch" })
    h.controlSession.mockResolvedValueOnce({
      recoveries: [
        {
          recoveryId: "rec-abc-1234",
          written: [{ path: "/w/a.ts", action: "modify", recoverable: true }],
          failed: { path: "/w/b.ts", reason: "EIO" },
          pending: [],
        },
      ],
    })
    const listed = await h.api().listPatchRecoveries()
    expect(h.controlSession).toHaveBeenCalledWith("s-patch", "rewindFiles", {
      patchRecovery: "list",
    })
    expect(listed).toHaveLength(1)
    expect(listed[0]?.recoveryId).toBe("rec-abc-1234")

    h.controlSession.mockResolvedValueOnce({
      recoveryId: "rec-abc-1234",
      restored: ["/w/a.ts"],
      conflicts: [
        {
          path: "/w/c.ts",
          reason:
            "file changed on disk after the partial patch commit; refusing to overwrite subsequent edits",
        },
      ],
      errors: [],
    })
    await act(async () => {
      await h.api().recoverPartialPatch("rec-abc-1234")
    })
    expect(h.controlSession).toHaveBeenCalledWith("s-patch", "rewindFiles", {
      patchRecovery: "restore",
      recoveryId: "rec-abc-1234",
    })
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message: "Restored 1 file(s) from partial patch snapshot rec-abc-1234.",
    })
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message:
        "Not restored: /w/c.ts (file changed on disk after the partial patch commit; refusing to overwrite subsequent edits).",
    })
  })

  it("rewind conversation cuts the transcript at the checkpoint's persisted boundary (R06)", async () => {
    const h = harness({ sessionId: "s-cut" })
    appendTranscript(scratchHome, "s-cut", { role: "user", content: "a" })
    appendTranscript(scratchHome, "s-cut", { role: "assistant", content: "b" })
    appendTranscript(scratchHome, "s-cut", { role: "user", content: "c" })
    appendTranscript(scratchHome, "s-cut", { role: "assistant", content: "d" })
    // Live view: a tool cell and a failed send that never reached the transcript.
    const cells = [
      { id: "1", kind: "user", text: "a", turn: 0 },
      { id: "t", kind: "notice", message: "tool" },
      { id: "2", kind: "assistant", raw: "b" },
      { id: "f", kind: "user", text: "failed", turn: 1 },
      { id: "3", kind: "user", text: "c", turn: 1 },
      { id: "4", kind: "assistant", raw: "d" },
    ] as never as Parameters<ReturnType<typeof h.api>["rewind"]>[2]
    await act(async () => {
      await h.api().rewind(1, "conversation", cells)
    })
    expect(readTranscript(scratchHome, "s-cut").map((e) => e.content)).toEqual(["a", "b"])
    expect(h.actions).toContainEqual({ type: "LOAD_CELLS", cells: cells.slice(0, 3) })
    expect(h.detachFrom).toHaveBeenCalledWith("s-cut", 1)
    expect(h.rewindFiles).not.toHaveBeenCalled()
  })

  it("rewind both restores files, drops the later checkpoints and cuts the conversation", async () => {
    const h = harness({ sessionId: "s-both" })
    appendTranscript(scratchHome, "s-both", { role: "user", content: "a" })
    appendTranscript(scratchHome, "s-both", { role: "user", content: "c" })
    await act(async () => {
      await h.api().rewind(1, "both", [])
    })
    expect(h.rewindFiles).toHaveBeenCalledWith("s-both", 1)
    expect(h.dropFrom).toHaveBeenCalledWith("s-both", 1)
    expect(readTranscript(scratchHome, "s-both").map((e) => e.content)).toEqual(["a"])
  })

  it("rewind both keeps the later checkpoints' backups when a path did not come back (T09)", async () => {
    const h = harness({ sessionId: "s-kept" })
    appendTranscript(scratchHome, "s-kept", { role: "user", content: "a" })
    appendTranscript(scratchHome, "s-kept", { role: "user", content: "c" })
    h.rewindFiles.mockReturnValue({
      restored: ["/w/ok.ts"],
      notRestored: [{ absPath: "/w/user-edited.ts", reason: "changed" }],
    })
    await act(async () => {
      await h.api().rewind(1, "both", [])
    })
    expect(h.dropFrom).not.toHaveBeenCalled()
    // The cut detaches them, so `/rewind files 1` can still restore the path.
    expect(h.detachFrom).toHaveBeenCalledWith("s-kept", 1)
    expect(readTranscript(scratchHome, "s-kept").map((e) => e.content)).toEqual(["a"])
    expect(h.actions).toContainEqual(
      expect.objectContaining({
        type: "NOTICE",
        message: expect.stringContaining("/rewind files 1 restores them"),
      })
    )
  })

  it("rewind both still drops checkpoints whose missing paths no backup could restore (T09)", async () => {
    const h = harness({ sessionId: "s-gone" })
    appendTranscript(scratchHome, "s-gone", { role: "user", content: "a" })
    appendTranscript(scratchHome, "s-gone", { role: "user", content: "c" })
    h.rewindFiles.mockReturnValue({
      restored: [],
      notRestored: [
        { absPath: "/w/huge.bin", reason: "too-large" },
        { absPath: "/w/lost.ts", reason: "shadow-missing" },
      ],
    })
    await act(async () => {
      await h.api().rewind(1, "both", [])
    })
    expect(h.dropFrom).toHaveBeenCalledWith("s-gone", 1)
    expect(h.actions).not.toContainEqual(
      expect.objectContaining({ message: expect.stringContaining("restores them") })
    )
  })

  it("rewind keeps a detached checkpoint to its files", async () => {
    const h = harness({ sessionId: "s" })
    ;(h.capture.list as jest.Mock).mockReturnValue([
      { seq: 2, segment: 2, label: "gone", ts: 2, userTurns: 3, files: [], detached: true },
    ])
    expect(h.api().listCheckpoints()[0]).toMatchObject({ seq: 2, filesOnly: true })
    await act(async () => {
      await h.api().rewind(2, "conversation", [])
    })
    expect(h.actions).toContainEqual(
      expect.objectContaining({
        type: "NOTICE",
        message: expect.stringContaining("/rewind files 2"),
      })
    )
    await act(async () => {
      await h.api().rewind(2, "files", [])
    })
    expect(h.rewindFiles).toHaveBeenCalledWith("s", 2)
  })

  it("stamps each turn with its persisted position and commits the checkpoint at turn end", async () => {
    const h = harness({ sessionId: "s-stamp" })
    appendTranscript(scratchHome, "s-stamp", { role: "user", content: "earlier" })
    appendTranscript(scratchHome, "s-stamp", { role: "assistant", content: "reply" })
    await act(async () => {
      await h.api().send("next")
    })
    expect(h.actions).toContainEqual({ type: "TURN_START", prompt: "next", turn: 1 })
    expect(h.capture.beginTurn).toHaveBeenCalledWith(1, "next")
    expect(h.capture.commit).toHaveBeenCalledTimes(1)
  })

  it("feeds the session's pre-mutation snapshot frames into the checkpoint capture", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("hi")
    })
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ fileCheckpoints: true }))
    const frame = { type: "file_pre_mutation", sessionId: "s", toolName: "write", entries: [] }
    act(() => {
      h.fireSidecar(frame)
      h.fireSidecar({ ...frame, sessionId: "other" })
      h.fireSidecar({ type: "log", sessionId: "s" })
    })
    expect(h.capture.onPreMutationFrame).toHaveBeenCalledTimes(1)
    expect(h.capture.onPreMutationFrame).toHaveBeenCalledWith(frame)
  })

  it("rewind names the files it could not restore", async () => {
    const h = harness({ sessionId: "s" })
    h.rewindFiles.mockReturnValue({
      restored: [],
      notRestored: [
        { absPath: "/w/huge.bin", reason: "too-large" },
        { absPath: "/w/out", reason: "not-empty" },
      ],
    })
    await act(async () => {
      await h.api().rewind(1, "files", [])
    })
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message:
        "Not restored: /w/huge.bin (too large to snapshot), /w/out (directory holds files the checkpoint never saw; kept).",
      severity: "warn",
    })
  })

  it("rewind refuses a checkpoint number shared by two stored checkpoints", async () => {
    const h = harness({ sessionId: "s" })
    ;(h.capture.list as jest.Mock).mockReturnValue([
      { seq: 1, segment: 3, label: "after restart", ts: 2, userTurns: 2, files: [] },
      { seq: 1, segment: 0, label: "edit", ts: 1, userTurns: 0, files: [] },
    ])
    await act(async () => {
      await h.api().rewind(1, "files", [])
    })
    expect(h.rewindFiles).not.toHaveBeenCalled()
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message:
        "Checkpoint #1 matches 2 checkpoints written by different runs of this session, so nothing was restored.",
      severity: "warn",
    })
  })

  it("rewind notices when the checkpoint is missing", async () => {
    const h = harness({ sessionId: "s" })
    await act(async () => {
      await h.api().rewind(99, "both", [])
    })
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message: "Checkpoint #99 not found.",
      severity: "warn",
    })
  })

  it("keeps local file history when only the checkpoint child flag is enabled", async () => {
    const { claudeSdkRolloutOptions } = await import("@/lib/ai/agent/execution/claude-sdk-options")
    const sdk = claudeSdkRolloutOptions({ claudeSdkParityV1: false, claudeSdkCheckpoint: true })
    const h = harness({
      resolvedSpec: nativeSpec(),
      nativeFileCheckpointing: sdk?.enableFileCheckpointing,
      canonicalEnvelopes: [userReplayEnvelope()],
    })
    await act(async () => {
      await h.api().send("Local prompt")
    })
    expect(h.api().listCheckpoints()[0]).toMatchObject({ seq: 1, label: "first prompt" })
  })

  it("uses native user-replay checkpoints exclusively when the frozen session enables them", async () => {
    const h = harness({
      nativeFileCheckpointing: true,
      resolvedSpec: nativeSpec(),
      canonicalEnvelopes: [userReplayEnvelope()],
    })
    await act(async () => {
      await h.api().send("Native prompt")
    })

    expect(h.capture.onToolCall).not.toHaveBeenCalled()
    expect(h.api().listCheckpoints()).toEqual([
      expect.objectContaining({ seq: 0, label: "Native prompt", fileCount: 0, filesOnly: false }),
    ])

    await act(async () => {
      await h.api().rewind(0, "files", [])
    })
    expect(handleRewindFiles).toHaveBeenCalledWith("user-message-1", { dryRun: false })
    expect(h.rewindFiles).not.toHaveBeenCalled()
    expect(h.actions).toContainEqual(
      expect.objectContaining({
        type: "NOTICE",
        message: "Rewound files to #0 — Native prompt. The conversation was kept.",
      })
    )
  })

  it("leaves the files alone when the native checkpoint does not name them", async () => {
    // /redo saves the named files first; unnamed ones could not come back.
    handleRewindFiles.mockResolvedValueOnce({ status: "ready" })
    const h = harness({
      nativeFileCheckpointing: true,
      resolvedSpec: nativeSpec(),
      canonicalEnvelopes: [userReplayEnvelope()],
    })
    await act(async () => {
      await h.api().send("Native prompt")
    })
    await act(async () => {
      await h.api().rewind(0, "files", [])
    })
    expect(handleRewindFiles).toHaveBeenCalledWith("user-message-1", { dryRun: true })
    expect(handleRewindFiles).not.toHaveBeenCalledWith("user-message-1", { dryRun: false })
    expect(h.actions).toContainEqual(
      expect.objectContaining({
        type: "NOTICE",
        severity: "warn",
        message: "Could not save the current files for /redo. No files were rewound.",
      })
    )
  })

  const nativeReply = (content: string, sdkEntryId?: string) => ({
    role: "assistant" as const,
    content,
    meta: {
      runtimeHistory: {
        version: 1,
        runtime: "claude-agent-sdk",
        provider: "anthropic",
        sdkSessionId: "sdk-a",
        ...(sdkEntryId ? { sdkEntryId } : {}),
      },
    },
  })

  it("rewinds a native checkpoint's files and forks the conversation at the kept reply (R08)", async () => {
    const sid = "s-native-both"
    appendTranscript(scratchHome, sid, { role: "user", content: "a" })
    appendTranscript(scratchHome, sid, nativeReply("b", "entry-b"))
    const h = harness({
      sessionId: sid,
      nativeFileCheckpointing: true,
      resolvedSpec: nativeSpec(),
      canonicalEnvelopes: [userReplayEnvelope()],
    })
    await act(async () => {
      await h.api().send("Native prompt")
    })
    appendTranscript(scratchHome, sid, { role: "user", content: "Native prompt" })
    appendTranscript(scratchHome, sid, nativeReply("c", "entry-c"))

    await act(async () => {
      await h.api().rewind(0, "both", [])
    })
    expect(handleRewindFiles).toHaveBeenCalledWith("user-message-1", { dryRun: false })
    const kept = readTranscript(scratchHome, sid, undefined, "stored")
    expect(kept.map((e) => e.content)).toEqual(["a", "b"])
    expect(kept[1]!.meta?.runtimeHistory).toMatchObject({ resumeAt: "entry-b" })
    expect(h.actions).toContainEqual(
      expect.objectContaining({
        type: "NOTICE",
        message: "Rewound files and conversation to #0 — Native prompt.",
      })
    )
  })

  it("refuses a native cut it cannot fork before touching any file (R08)", async () => {
    const sid = "s-native-refuse"
    appendTranscript(scratchHome, sid, { role: "user", content: "a" })
    appendTranscript(scratchHome, sid, nativeReply("b"))
    const h = harness({
      sessionId: sid,
      nativeFileCheckpointing: true,
      resolvedSpec: nativeSpec(),
      canonicalEnvelopes: [userReplayEnvelope()],
    })
    await act(async () => {
      await h.api().send("Native prompt")
    })
    appendTranscript(scratchHome, sid, { role: "user", content: "Native prompt" })
    handleRewindFiles.mockClear()

    await act(async () => {
      await h.api().rewind(0, "both", [])
    })
    expect(handleRewindFiles).not.toHaveBeenCalled()
    expect(readTranscript(scratchHome, sid).map((e) => e.content)).toEqual([
      "a",
      "b",
      "Native prompt",
    ])
    expect(h.actions).toContainEqual(
      expect.objectContaining({
        type: "NOTICE",
        message: expect.stringContaining("can't be cut back to that turn"),
        severity: "warn",
      })
    )
  })

  it("freezes the first resolved execution handle for the live session", async () => {
    const h = harness()
    await act(async () => {
      await h.api().send("start")
    })
    const first = nativeSpec()
    const changed = { ...first, executionFingerprint: "fp-changed" }
    act(() => {
      h.resolveExecution(first)
      h.resolveExecution(changed)
    })

    expect(createAgentExecutionHandle).toHaveBeenCalledTimes(1)
    expect(createAgentExecutionHandle).toHaveBeenCalledWith("s", first, expect.any(Object))
  })

  it("keeps external-agent controls on the existing AgentSession transport", () => {
    const h = harness()
    const externalSpec = { ...nativeSpec(), runtimeAdapter: "external" as const }

    act(() => h.resolveExecution(externalSpec))

    expect(createAgentExecutionHandle).not.toHaveBeenCalled()
  })

  it("forkConversationAt truncates to the kept cells and re-mints the session", async () => {
    const h = harness({ sessionId: "s-fork" })
    await act(async () => {
      await h.api().send("hi") // create the session so a sessionId exists
    })
    const cells = [
      { id: "1", kind: "user", text: "a", turn: 0 },
      { id: "2", kind: "assistant", raw: "b" },
      { id: "3", kind: "user", text: "c", turn: 1 },
    ] as never as Parameters<ReturnType<typeof h.api>["forkConversationAt"]>[1]
    // The on-disk transcript of that session: the kept turn's assistant entry
    // carries the provider snapshot the next turn resumes from.
    const runtimeHistory = { version: 1, runtime: "ai-sdk", provider: "p", messages: [] }
    appendTranscript(scratchHome, "s-fork", { role: "user", content: "a" })
    appendTranscript(scratchHome, "s-fork", {
      role: "assistant",
      content: "b",
      meta: { runtimeHistory },
    })
    appendTranscript(scratchHome, "s-fork", { role: "user", content: "c" })
    appendTranscript(scratchHome, "s-fork", { role: "assistant", content: "d" })
    let cut = false
    await act(async () => {
      cut = await h.api().forkConversationAt(2, cells)
    })
    expect(cut).toBe(true)
    const onDisk = readTranscript(scratchHome, "s-fork")
    expect(onDisk.map((entry) => entry.content)).toEqual(["a", "b"])
    expect(onDisk[1]!.meta).toEqual({ runtimeHistory })
    // Keeps the first two cells, drops the rest, and resets onto the same id.
    expect(h.actions).toContainEqual({ type: "LOAD_CELLS", cells: [cells[0], cells[1]] })
    expect(h.actions.some((a) => a.type === "RESET")).toBe(true)
    // The session is re-minted (initial create + the fork's create).
    expect((h.create as jest.Mock).mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it("forkConversationAt still cuts after a model switch left nothing live (R07)", async () => {
    const h = harness({ sessionId: "s-model" })
    await act(async () => {
      await h.api().send("a")
    })
    await act(async () => {
      await h.api().switchModel("other-model") // drops the live session
    })
    appendTranscript(scratchHome, "s-model", { role: "user", content: "a" })
    appendTranscript(scratchHome, "s-model", { role: "assistant", content: "b" })
    const cells = [
      { id: "1", kind: "user", text: "a", turn: 0 },
      { id: "2", kind: "assistant", raw: "b" },
    ] as never as Parameters<ReturnType<typeof h.api>["forkConversationAt"]>[1]
    let cut = false
    await act(async () => {
      cut = await h.api().forkConversationAt(0, cells)
    })
    expect(cut).toBe(true)
    expect(readTranscript(scratchHome, "s-model")).toEqual([])
    expect(h.actions).toContainEqual({ type: "LOAD_CELLS", cells: [] })
  })

  it("forkConversationAt refuses a cell that is not a persisted turn", async () => {
    const h = harness({ sessionId: "s" })
    let cut = true
    await act(async () => {
      cut = await h
        .api()
        .forkConversationAt(0, [{ id: "x", kind: "user", text: "projected" }] as never)
    })
    expect(cut).toBe(false)
    expect(h.actions.some((a) => a.type === "LOAD_CELLS")).toBe(false)
    expect(h.actions).toContainEqual(expect.objectContaining({ type: "NOTICE", severity: "warn" }))
  })
})

describe("sessionRestartNotice", () => {
  it("names the external backend whose memory was actually lost", () => {
    expect(sessionRestartNotice({ ...config, agentBackend: "codex" })).toContain("codex")
  })

  it("falls back to a generic subject on the built-in backend", () => {
    expect(sessionRestartNotice(config)).toContain("the agent")
    expect(sessionRestartNotice({ ...config, agentBackend: undefined })).toContain("the agent")
  })
})

it("subscribes the created session to idle UI and detaches before clearing", async () => {
  const actions: TuiAction[] = []
  let listener:
    ((event: import("../../agent/session-runner").AgentSessionUiEvent) => void) | undefined
  const unsubscribe = jest.fn()
  const create: CreateSession = () => ({
    sessionId: "native",
    send: async () => result(),
    close: async () => undefined,
    subscribeUiEvents: (callback) => {
      listener = callback
      return unsubscribe
    },
  })
  const { result: hook } = renderHook(() =>
    useAgentSession({
      config,
      dispatch: (action) => actions.push(action),
      createSession: create,
      subscribeSidecar: () => () => undefined,
      createHooks: spyHookRunner,
    })
  )
  await act(async () => {
    await hook.current.send("hello")
  })
  act(() =>
    listener?.({
      kind: "extension-ui",
      id: "one",
      update: { kind: "status", key: "ext", text: "idle" },
    })
  )
  expect(actions).toContainEqual({
    type: "EXTENSION_UI_UPDATE",
    event: expect.objectContaining({
      id: "one",
      update: { kind: "status", key: "ext", text: "idle" },
    }),
  })
  await act(async () => {
    await hook.current.clear("next")
  })
  expect(unsubscribe).toHaveBeenCalledTimes(1)
  const count = actions.length
  act(() => listener?.({ kind: "input-queue-cleared", text: "stale", imagePaths: [] }))
  expect(actions).toHaveLength(count)
})

it.each(["completed", "failed", "cancelled"] as const)(
  "makes autonomous %s turns visibly untracked without inventing a baseline or historical controls",
  async (terminal) => {
    const actions: TuiAction[] = []
    let emit!: (event: AgentEventEnvelope) => void
    const beginTurn = jest.fn()
    const close = jest.fn(async () => {})
    const create: CreateSession = () => ({
      sessionId: "autonomous-session",
      send: async () => result(),
      close,
      isLive: () => true,
      subscribeEvents: (callback) => {
        emit = callback
        return () => undefined
      },
    })
    const { result: hook, unmount } = renderHook(() =>
      useAgentSession({
        config: { ...config, agentBackend: "pi" },
        dispatch: (action) => actions.push(action),
        createSession: create,
        subscribeSidecar: () => () => undefined,
        createHooks: spyHookRunner,
        createCheckpoints: () =>
          ({
            beginTurn,
            onToolCall: jest.fn(),
            commit: jest.fn(),
            list: () => [],
            store: { rewindFiles: jest.fn() },
          }) as never,
      })
    )
    try {
      await act(async () => {
        await hook.current.send("owned prompt")
      })
      actions.length = 0
      beginTurn.mockClear()
      const captureCount = jest.mocked(openWorkerTurnCapture).mock.calls.length
      const envelope = (
        event: AgentEventEnvelope["event"],
        sequence: number,
        turn = 1
      ): AgentEventEnvelope => ({
        schemaVersion: 1,
        eventId: `oob:${turn}:${sequence}`,
        sessionId: "autonomous-session",
        runId: `s:oob${turn}`,
        turnId: `s:oob${turn}`,
        attemptId: `s:oob${turn}:a0`,
        sequence,
        timestamp: new Date().toISOString(),
        hostRef: "external-agent:pi",
        runtime: "pi",
        event,
      })
      await act(async () => {
        emit(envelope({ kind: "lifecycle", phase: "started" }, 0))
        emit(
          envelope(
            {
              kind: "tool-call",
              toolCallId: "write-1",
              toolName: "write",
              input: { path: "/work/file" },
            },
            1
          )
        )
        emit(
          envelope(
            terminal === "failed"
              ? { kind: "failure", code: "provider_error", message: "background failed" }
              : { kind: "lifecycle", phase: terminal === "completed" ? "ended" : "interrupted" },
            2
          )
        )
      })
      expect(actions).toContainEqual({
        type: "NOTICE",
        message: expect.stringContaining("cannot be tracked or undone"),
      })
      expect(actions.findIndex((action) => action.type === "NOTICE")).toBeLessThan(
        actions.findIndex((action) => action.type === "TOOL_CALL")
      )
      expect(actions.filter((action) => action.type === "NOTICE")).toHaveLength(1)
      expect(jest.mocked(openWorkerTurnCapture).mock.calls).toHaveLength(captureCount)
      expect(beginTurn).not.toHaveBeenCalled()
      expect(hook.current.listCheckpoints()).toEqual([])
      expect(close).not.toHaveBeenCalled()
      await act(async () => {
        emit(envelope({ kind: "lifecycle", phase: "started" }, 0, 2))
        emit(envelope({ kind: "lifecycle", phase: "ended" }, 1, 2))
      })
      expect(actions.filter((action) => action.type === "NOTICE")).toHaveLength(2)
      await act(async () => {
        await hook.current.clear("replacement")
      })
      const count = actions.length
      act(() => emit(envelope({ kind: "lifecycle", phase: "started" }, 0, 3)))
      expect(actions).toHaveLength(count)
    } finally {
      unmount()
    }
  }
)

describe("--no-session (ephemeral)", () => {
  const previousHome = process.env.COGNIA_HOME
  let home: string
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-ephemeral-"))
    process.env.COGNIA_HOME = home
    jest.mocked(openWorkerTurnCapture).mockClear()
  })
  afterEach(() => {
    if (previousHome === undefined) delete process.env.COGNIA_HOME
    else process.env.COGNIA_HOME = previousHome
    fs.rmSync(home, { recursive: true, force: true })
  })

  function filesUnder(dir: string): string[] {
    if (!fs.existsSync(dir)) return []
    return fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
  }

  it("keeps the transcript, checkpoints and workspace capture off disk", async () => {
    const transientFs = {
      append: jest.fn(),
      read: jest.fn(() => null),
      mkdirp: jest.fn(),
      write: jest.fn(),
    }
    const createParams: Array<Record<string, unknown>> = []
    const create: CreateSession = jest.fn((params) => {
      createParams.push(params as never)
      return {
        sessionId: "s_incognito",
        send: jest.fn(async () => result()),
        close: jest.fn(async () => {}),
        isLive: () => false,
      }
    }) as unknown as CreateSession
    const { result: hook, unmount } = renderHook(() =>
      useAgentSession({
        config,
        dispatch: () => {},
        sessionId: "s_incognito",
        createSession: create,
        subscribeSidecar: () => () => {},
        appendMcpLog: jest.fn(),
        createHooks: () => spyHookRunner(),
        ephemeral: true,
        transcriptFs: transientFs,
      })
    )
    try {
      await act(async () => {
        await hook.current.send("INCOGNITO_MARKER prompt")
      })
      await act(async () => {
        await hook.current.send("second INCOGNITO_MARKER")
      })
      expect(createParams).toHaveLength(1)
      expect(createParams[0]!.transcriptFs).toBe(transientFs)
      // The engine keeps its own native session in memory too (T02).
      expect(createParams[0]!.incognito).toBe(true)
      const captures = jest.mocked(openWorkerTurnCapture).mock.calls
      expect(captures.length).toBeGreaterThan(0)
      expect(captures.every(([request]) => request.persist === false)).toBe(true)
      // The checkpoint record still exists for /rewind, only in memory.
      expect(hook.current.listCheckpoints().map((cp) => cp.label)).toContain(
        "INCOGNITO_MARKER prompt"
      )
      const leaked = filesUnder(home).filter((file) =>
        fs.readFileSync(file, "utf8").includes("INCOGNITO_MARKER")
      )
      expect(leaked).toEqual([])
      expect(filesUnder(path.join(home, "checkpoints"))).toEqual([])
    } finally {
      unmount()
    }
  })
})

describe("--no-session on an external agent", () => {
  function notices(agentBackend: string | undefined, ephemeral: boolean, locale?: "zh-CN") {
    const dispatched: TuiAction[] = []
    const { unmount } = renderHook(() =>
      useAgentSession({
        config: { ...config, agentBackend, ...(locale ? { locale } : {}) } as typeof config,
        dispatch: (action) => dispatched.push(action),
        sessionId: "s_external",
        createSession: (() => ({
          sessionId: "s_external",
          send: async () => result(),
          close: async () => {},
        })) as unknown as CreateSession,
        subscribeSidecar: () => () => {},
        appendMcpLog: jest.fn(),
        createHooks: () => spyHookRunner(),
        ephemeral,
      })
    )
    unmount()
    return dispatched.filter(
      (action): action is Extract<TuiAction, { type: "NOTICE" }> =>
        action.type === "NOTICE" && action.severity === "warn"
    )
  }

  it("warns at start that the external agent keeps its own sessions (T02)", () => {
    const [warning, ...rest] = notices("codex", true)
    expect(rest).toEqual([])
    expect(warning?.toast).toBe(true)
    expect(warning?.message).toMatch(/Codex/)
    expect(notices("codex", true, "zh-CN")[0]?.message).toMatch(/[\u4e00-\u9fff]/)
  })

  it("stays quiet for the built-in agent or a saved session", () => {
    expect(notices(undefined, true)).toEqual([])
    expect(notices("codex", false)).toEqual([])
  })
})

describe("checkpoints on the real store", () => {
  const previousHome = process.env.COGNIA_HOME
  let home: string
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-checkpoints-")))
    process.env.COGNIA_HOME = home
  })
  afterEach(() => {
    if (previousHome === undefined) delete process.env.COGNIA_HOME
    else process.env.COGNIA_HOME = previousHome
    fs.rmSync(home, { recursive: true, force: true })
  })

  function localAgent(extra: Partial<Parameters<typeof useAgentSession>[0]> = {}) {
    const create = (({ sessionId }: { sessionId?: string }) => ({
      sessionId: sessionId ?? "fixture",
      send: async () => result(),
      close: async () => {},
    })) as unknown as CreateSession
    return renderHook(() =>
      useAgentSession({
        config: { ...config, cwd: home },
        sessionId: "fixture",
        createSession: create,
        dispatch: () => {},
        subscribeSidecar: () => () => {},
        appendMcpLog: jest.fn(),
        createHooks: () => spyHookRunner(),
        ...extra,
      })
    )
  }

  it("lists the bound session's checkpoints after a model switch left nothing live (T17)", async () => {
    const hook = localAgent()
    try {
      await act(async () => {
        await hook.result.current.send("task")
      })
      const before = hook.result.current.listCheckpoints()
      expect(before.map((cp) => cp.label)).toEqual(["task"])
      await act(async () => {
        await hook.result.current.switchModel("other-model")
      })
      expect(hook.result.current.listCheckpoints()).toEqual(before)
    } finally {
      hook.unmount()
    }
  })

  it("keeps the only backup of a file the user changed after a both-rewind (T09)", async () => {
    const file = path.join(home, "file.txt")
    fs.writeFileSync(file, "before")
    const store = createCheckpointStore({ home, fs: realCheckpointFs })
    store.openSegment("fixture")
    store.recordPreMutation("fixture", file)
    fs.writeFileSync(file, "after")
    const cp = store.commitCheckpoint("fixture", { userTurns: 0, label: "task", ts: 1, seq: 0 })
    fs.writeFileSync(file, "outside-change")
    appendTranscript(home, "fixture", { role: "user", content: "task" })
    const hook = localAgent()
    try {
      await act(async () => {
        await hook.result.current.resume("fixture", [])
      })
      await act(async () => {
        await hook.result.current.rewind(0, "both", [])
      })
      expect(fs.readFileSync(file, "utf8")).toBe("outside-change")
      expect(fs.existsSync(cp.files[0]!.shadowPath!)).toBe(true)
      // Once the user puts the file back as that turn left it, the backup restores it.
      fs.writeFileSync(file, "after")
      await act(async () => {
        await hook.result.current.rewind(0, "files", [])
      })
      expect(fs.readFileSync(file, "utf8")).toBe("before")
    } finally {
      hook.unmount()
    }
  })

  it.each(["conversation", "files", "both"] as const)(
    "reapplies a %s rewind with its original checkpoints (G2)",
    async (scope) => {
      const file = path.join(home, "a")
      const store = createCheckpointStore({ home, fs: realCheckpointFs })
      fs.writeFileSync(file, "old")
      store.recordPreMutation("fixture", file)
      fs.writeFileSync(file, "new")
      store.commitCheckpoint("fixture", { seq: 0, ts: 1, label: "edit", userTurns: 0 })
      appendTranscript(home, "fixture", { role: "user", content: "task" })
      const hook = localAgent()
      try {
        await act(async () => {
          await hook.result.current.rewind(0, scope, [])
        })
        expect(fs.readFileSync(file, "utf8")).toBe(scope === "conversation" ? "new" : "old")
        expect(readTranscript(home, "fixture")).toHaveLength(scope === "files" ? 1 : 0)
        await act(async () => {
          await hook.result.current.redo()
        })
        expect(fs.readFileSync(file, "utf8")).toBe("new")
        expect(readTranscript(home, "fixture").map((row) => row.content)).toEqual(["task"])
        expect(hook.result.current.listCheckpoints()).toMatchObject([{ seq: 0, filesOnly: false }])
        await act(async () => {
          await hook.result.current.rewind(0, "files", [])
        })
        expect(fs.readFileSync(file, "utf8")).toBe("old")
      } finally {
        hook.unmount()
      }
    }
  )
  it("declines the entire redo on conflict, and expires it at the next send (G2)", async () => {
    const files = ["a", "b"].map((name) => path.join(home, name))
    const store = createCheckpointStore({ home, fs: realCheckpointFs })
    for (const file of files) {
      fs.writeFileSync(file, "old")
      store.recordPreMutation("fixture", file)
      fs.writeFileSync(file, "new")
    }
    store.commitCheckpoint("fixture", { seq: 0, ts: 1, label: "edit", userTurns: 0 })
    appendTranscript(home, "fixture", { role: "user", content: "task" })
    const dispatch = jest.fn()
    const hook = localAgent({ dispatch })
    try {
      await act(async () => {
        await hook.result.current.rewind(0, "both", [])
      })
      fs.writeFileSync(files[1]!, "mine")
      await act(async () => {
        await hook.result.current.redo()
      })
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "NOTICE", message: expect.stringContaining(files[1]!) })
      )
      expect(files.map((file) => fs.readFileSync(file, "utf8"))).toEqual(["old", "mine"])
      expect(readTranscript(home, "fixture")).toHaveLength(0)
      fs.writeFileSync(files[1]!, "old")
      await act(async () => {
        await hook.result.current.send("new task")
      })
      await act(async () => {
        await hook.result.current.redo()
      })
      expect(files.map((file) => fs.readFileSync(file, "utf8"))).toEqual(["old", "old"])
      expect(readTranscript(home, "fixture")).toHaveLength(0)
    } finally {
      hook.unmount()
    }
  })

  it("reports the turn boundary once the last queued send settles", async () => {
    const onSettled = jest.fn()
    const hook = localAgent({ onSettled })
    try {
      await act(async () => {
        await Promise.all([hook.result.current.send("one"), hook.result.current.send("two")])
      })
      expect(onSettled).toHaveBeenCalledTimes(1)
    } finally {
      hook.unmount()
    }
  })

  it("passes canonicalPrompt to session.send when preparePrompt injects shell output", async () => {
    const h = harness()
    const injected =
      '<shell_output command="node -v" exit="0">\nv26.12.1\n</shell_output>\n\nShip v1.'
    await act(async () => {
      await h.api().send("Ship v1.", async () => injected)
    })
    expect(h.actions).toContainEqual(
      expect.objectContaining({ type: "TURN_START", prompt: "Ship v1." })
    )
    expect(h.send).toHaveBeenCalledWith(
      injected,
      expect.objectContaining({ canonicalPrompt: "Ship v1." })
    )
  })
})
