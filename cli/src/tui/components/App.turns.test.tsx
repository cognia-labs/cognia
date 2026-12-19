/**
 * Turn ownership through the real App: what a queued, retried, steered or
 * still-finishing turn may do once the conversation moved on (`/clear`, `/cd`),
 * and what each prompt carries. Each case asserts the prompts the session
 * factory actually received, keyed by the session they reached.
 */
import React from "react"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { act, render, waitFor } from "@testing-library/react"
import { __fireInput, __resetInk } from "ink"

import { App } from "./App"
import { TuiInputProvider } from "../input/input-router"
import { tuiReducer } from "../state/reducer"
import { DEFAULT_RESOLVED_CONFIG, type ResolvedConfig } from "../../config/schema"
import type { CreateSession } from "../hooks/useAgentSession"
import type { TuiAction, TuiState } from "../state/types"
import { disposeOpenCliDb } from "../../db/bootstrap"
import { __disposeCliBackgroundJournalForTesting } from "../../agent/subagent-background-tasks"
import { openWorkerTurnCapture } from "../../worker/workspace-client"
import {
  attachLocalHost,
  flushAttachedHostStateOutbox,
  queueAttachedHostStateAction,
  readAttachedHost,
} from "../../handoff/host-state-client"
import {
  createEmptyHostStateSession,
  sessionStateChannel,
} from "@cognia/agent-config-types/host-state"
import type { RunAndCaptureResult } from "@/lib/ai/agent/execution/capture-types"
import type { RunShellOpts, ShellResult } from "../../agent/run-shell"
import { animationClock } from "../render/animation-clock"

jest.mock("../state/reducer", () => {
  const actual = jest.requireActual("../state/reducer")
  return { ...actual, tuiReducer: jest.fn(actual.tuiReducer) }
})
jest.mock("../../worker/workspace-client", () => ({
  ...jest.requireActual("../../worker/workspace-client"),
  openWorkerTurnCapture: jest.fn(async () => ({
    finish: async () => ({ available: false, reason: "helper-unavailable" }),
  })),
}))
jest.mock("../input/history-store", () => ({
  appendHistory: jest.fn(),
  loadHistory: jest.fn(() => []),
}))
jest.mock("../runtime/model-meta", () => ({
  resolveModelMeta: () => new Promise(() => {}),
}))
// marked is ESM-only; these cases exercise App orchestration, not markdown.
jest.mock("../render/cell-terminal-block", () => ({
  ...jest.requireActual("../render/cell-terminal-block"),
  cellToTerminalBlock: (cell: {
    id?: string
    text?: string
    raw?: string
    result?: string
    message?: string
  }) => {
    const plainText = cell.text ?? cell.raw ?? cell.result ?? cell.message ?? ""
    return {
      id: cell.id ?? "cell",
      plainText,
      rowCount: 1,
      lines: [{ plain: plainText, spans: [{ text: plainText, style: "plain" }] }],
    }
  },
}))
jest.mock("./Markdown", () => ({
  Markdown: ({ raw }: { raw: string }) => raw,
  MarkdownLine: ({ line }: { line: { spans?: Array<{ text?: string }> } }) =>
    line.spans?.map((span) => span.text ?? "").join("") ?? "",
}))
jest.mock("../markdown/tokenize", () => ({
  tokenizeMarkdown: (raw: string) =>
    raw.split("\n").map((text) => ({ kind: "paragraph", spans: [{ text }] })),
}))
jest.mock("../../handoff/host-state-client", () => ({
  attachLocalHost: jest.fn(),
  attachedHostStatus: jest.fn(async () => null),
  detachLocalHost: jest.fn(),
  flushAttachedHostStateOutbox: jest.fn(async () => []),
  queueAttachedHostStateAction: jest.fn(),
  readAttachedHostStateOutbox: jest.fn(() => []),
  readAttachedHost: jest.fn(() => null),
}))
jest.mock("../runtime/backend-controller", () => ({
  ...jest.requireActual("../runtime/backend-controller"),
  disconnectBackend: jest.fn(async () => undefined),
}))

const config: ResolvedConfig = {
  ...DEFAULT_RESOLVED_CONFIG,
  model: "claude-x",
  providers: { anthropic: { model: "claude-x" } },
  cwd: "/work",
}

const result = (text: string): RunAndCaptureResult => ({
  text,
  messageId: "m",
  a2uiSurfaces: {},
  a2uiSurfaceOrder: [],
})

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function type(text: string) {
  for (const ch of text) act(() => __fireInput(ch))
}
function submit() {
  act(() => __fireInput("", { return: true }))
}
/** Submit a bare `/<cmd>`: dismiss the palette first so Enter runs the line. */
function runBareCommand(line: string) {
  type(line)
  act(() => __fireInput("", { escape: true }))
  submit()
}

Object.defineProperty(process.stdout, "columns", { value: 130, configurable: true })
const previousHome = process.env.COGNIA_HOME
let home: string
beforeEach(() => {
  __resetInk()
  jest.mocked(tuiReducer).mockClear()
  jest.mocked(readAttachedHost).mockReturnValue(null)
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-turns-")))
  process.env.COGNIA_HOME = home
})
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
})
afterAll(async () => {
  if (previousHome === undefined) delete process.env.COGNIA_HOME
  else process.env.COGNIA_HOME = previousHome
  await __disposeCliBackgroundJournalForTesting()
  await disposeOpenCliDb()
})

/**
 * A session factory whose `send` records `<session>:<prompt>` and can be held
 * open: `hold(n)` makes the n-th send (1-based) wait until released.
 */
function scripted(opts: { steer?: (text: string) => Promise<void> } = {}) {
  const prompts: string[] = []
  const origins: unknown[] = []
  const holds = new Map<number, Promise<void>>()
  const create = ((params: Parameters<CreateSession>[0]) => {
    const sessionId = params.sessionId ?? "unbound"
    return {
      sessionId,
      async send(
        prompt: string,
        sendOpts: { onEvent?: (event: unknown) => void; messageOrigin?: unknown }
      ) {
        prompts.push(`${sessionId}:${prompt}`)
        origins.push(sendOpts.messageOrigin)
        const hold = holds.get(prompts.length)
        if (hold) await hold
        sendOpts.onEvent?.({ type: "text-delta", delta: "done" })
        return result("done")
      },
      async close() {},
      ...(opts.steer ? { steer: opts.steer } : {}),
    }
  }) as unknown as CreateSession
  return {
    create,
    prompts,
    origins,
    hold(n: number) {
      const gate = deferred()
      holds.set(n, gate.promise)
      return gate
    },
  }
}

function mount(create: CreateSession, extra: Partial<React.ComponentProps<typeof App>> = {}) {
  return render(
    <TuiInputProvider>
      <App
        home={home}
        config={{ ...config, cwd: home }}
        sessionId="one"
        mintId={() => "two"}
        createSession={create}
        clearScreen={() => {}}
        {...extra}
      />
    </TuiInputProvider>
  )
}

describe("App turn ownership", () => {
  it("sends typed lines, and follow-ups drained at the boundary, as human input", async () => {
    const agent = scripted()
    const first = agent.hold(1)
    mount(agent.create)
    type("first")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    type("followup")
    submit()
    await act(async () => {
      first.resolve()
    })
    await waitFor(() => expect(agent.prompts).toHaveLength(2))
    expect(agent.origins).toEqual([{ kind: "human" }, { kind: "human" }])
  })

  it("delivers a follow-up typed during /retry right after the retry turn (T18)", async () => {
    const agent = scripted()
    const retry = agent.hold(2)
    mount(agent.create)
    type("original")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    runBareCommand("/retry")
    await waitFor(() => expect(agent.prompts).toHaveLength(2))
    type("followup")
    submit()
    await act(async () => {
      retry.resolve()
    })
    await waitFor(() => expect(agent.prompts).toHaveLength(3))
    expect(agent.prompts[2]).toContain("followup")
  })

  it("keeps follow-ups in typing order when a live steer is refused late (T11)", async () => {
    const late = deferred()
    const agent = scripted({
      steer: async () => {
        await late.promise
        throw new Error("turn ended")
      },
    })
    const first = agent.hold(1)
    mount(agent.create)
    type("first")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    type("followup")
    submit()
    await act(async () => {
      first.resolve()
    })
    await act(async () => {
      late.resolve()
    })
    type("third")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(3))
    expect(agent.prompts[1]).toContain("followup")
    expect(agent.prompts[2]).toContain("third")
  })

  it("withdraws a queued follow-up with ↑ so the turn boundary does not send it (G01)", async () => {
    const agent = scripted()
    const first = agent.hold(1)
    const { container } = mount(agent.create)
    type("first")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    type("followup")
    submit()
    await waitFor(() => expect(container.textContent).toContain("⏵ followup"))
    act(() => __fireInput("", { upArrow: true }))
    await waitFor(() => expect(container.textContent).not.toContain("⏵ followup"))
    await act(async () => {
      first.resolve()
    })
    await act(async () => {})
    expect(agent.prompts).toEqual(["one:first"])
    // The recalled text sits in the composer, ready to send as edited.
    type(" please")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(2))
    expect(agent.prompts[1]).toBe("one:followup please")
  })

  it("deletes one queued message from /queue and drains only the rest (G01)", async () => {
    const agent = scripted()
    const first = agent.hold(1)
    const { container } = mount(agent.create)
    type("first")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    type("drop me")
    submit()
    type("keep me")
    submit()
    await waitFor(() => expect(container.textContent).toContain("⏵ keep me"))
    runBareCommand("/queue")
    await waitFor(() => expect(container.textContent).toContain("Queued messages"))
    act(() => __fireInput("d"))
    await waitFor(() => expect(container.textContent).not.toContain("1. drop me"))
    expect(container.textContent).toContain("1. keep me")
    act(() => __fireInput("", { escape: true }))
    await waitFor(() => expect(container.textContent).not.toContain("Queued messages"))
    await act(async () => {
      first.resolve()
    })
    await waitFor(() => expect(agent.prompts).toHaveLength(2))
    expect(agent.prompts[1]).toContain("keep me")
    expect(agent.prompts.join("\n")).not.toContain("drop me")
  })

  it("drops a live steer refused after /clear instead of sending it in the new session (T11)", async () => {
    const late = deferred()
    const agent = scripted({
      steer: async () => {
        await late.promise
        throw new Error("turn ended")
      },
    })
    const first = agent.hold(1)
    const { container } = mount(agent.create)
    type("first")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    type("followup")
    submit()
    await act(async () => {
      first.resolve()
    })
    runBareCommand("/clear")
    await waitFor(() => expect(container.textContent).not.toContain("first"))
    await act(async () => {
      late.resolve()
    })
    type("third")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(2))
    await act(async () => {})
    expect(agent.prompts).toEqual(["one:first", "two:third"])
  })

  it("does not run a /retry queued behind a turn once /clear replaced the session (T10)", async () => {
    const agent = scripted()
    const first = agent.hold(1)
    const { container } = mount(agent.create)
    type("first")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    runBareCommand("/retry")
    runBareCommand("/clear")
    await waitFor(() => expect(container.textContent).not.toContain("first"))
    await act(async () => {
      first.resolve()
    })
    await act(async () => {})
    expect(agent.prompts).toEqual(["one:first"])
  })

  it("keeps a finishing turn's commit out of the session /clear started (T20)", async () => {
    const release = deferred()
    const finish = jest.fn(async () => {
      await release.promise
      return { available: false as const, reason: "helper-unavailable" as const }
    })
    jest.mocked(openWorkerTurnCapture).mockResolvedValueOnce({ finish } as never)
    const agent = scripted()
    const { container } = mount(agent.create)
    type("first")
    submit()
    await waitFor(() => expect(finish).toHaveBeenCalled())
    runBareCommand("/clear")
    await waitFor(() => expect(container.textContent).not.toContain("first"))
    const before = container.textContent
    await act(async () => {
      release.resolve()
    })
    await act(async () => {})
    expect(container.textContent).toEqual(before)
    const leaked = jest
      .mocked(tuiReducer)
      .mock.calls.filter(
        ([state, action]: [TuiState, TuiAction]) =>
          state.sessionId === "two" && action.type === "TURN_COMMIT"
      )
    expect(leaked).toHaveLength(0)
  })

  it("does not carry one workspace's !command output into the next workspace's prompt (T12)", async () => {
    const agent = scripted()
    const other = path.join(home, "b")
    fs.mkdirSync(other)
    const { container } = mount(agent.create, {
      runShell: async () => ({ stdout: "sentinel_a", stderr: "", code: 0 }),
    })
    type("!pwd")
    submit()
    await waitFor(() => expect(container.textContent).toContain("sentinel_a"))
    type(`/cd ${other}`)
    submit()
    await waitFor(() => expect(container.textContent).not.toContain("sentinel_a"))
    type("hello")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    expect(agent.prompts[0]).toBe("two:hello")
  })

  it("still attaches the output to the next prompt in the same workspace (T12)", async () => {
    const agent = scripted()
    const { container } = mount(agent.create, {
      runShell: async () => ({ stdout: "sentinel_a", stderr: "", code: 0 }),
    })
    type("!pwd")
    submit()
    await waitFor(() => expect(container.textContent).toContain("sentinel_a"))
    type("hello")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    expect(agent.prompts[0]).toContain("sentinel_a")
    expect(agent.prompts[0]).toContain("hello")
  })

  it("feeds a line typed under a foreground !command to its stdin and keeps it out of history (T23)", async () => {
    const agent = scripted()
    const exited = deferred<ShellResult>()
    const written: string[] = []
    const runShell = jest.fn((_command: string, opts: RunShellOpts) => {
      opts.registerInput?.((data) => written.push(data))
      return exited.promise
    })
    mount(agent.create, { runShell })
    type("!read answer")
    submit()
    await waitFor(() => expect(runShell).toHaveBeenCalled())
    type("y")
    submit()
    expect(written).toEqual(["y\n"])
    await act(async () => {
      exited.resolve({ stdout: "", stderr: "", code: 0 })
    })
    // ↑ recalls the last chat entry: the `!command`, never the stdin line.
    act(() => __fireInput("", { upArrow: true }))
    const recalled = jest
      .mocked(tuiReducer)
      .mock.results.map((entry) => (entry.value as TuiState).input.history.entries)
      .at(-1)
    expect(recalled).toEqual(["!read answer"])
    expect(agent.prompts).toEqual([])
  })

  it("consumes !command output once on an attached Host (T19)", async () => {
    const targetId = "target-a"
    const sessionId = "session-a"
    const channel = sessionStateChannel(targetId, sessionId)
    const record = {
      accountId: "local-default",
      runtimeTargetId: targetId,
      hostId: "host-a",
      hostGeneration: 3,
      sessionId,
      attachedAt: 1,
    }
    const state = createEmptyHostStateSession(channel, sessionId)
    const snapshot = {
      channel,
      hostId: record.hostId,
      hostGeneration: 3,
      cutHostSeq: 0,
      revision: 0,
      digest: "test",
      state,
    }
    let events!: Parameters<typeof attachLocalHost>[0]
    jest.mocked(attachLocalHost).mockImplementationOnce(async (opts) => {
      events = opts
      opts.onHostStateSnapshot?.(snapshot as never)
      return { record, client: {} as never, snapshot, subscriptions: [] } as never
    })
    const intents: Array<ReturnType<typeof queueAttachedHostStateAction>> = []
    jest.mocked(queueAttachedHostStateAction).mockImplementation((_, action) => {
      const item = {
        ...record,
        channel,
        action,
        actionId: `action-${intents.length}`,
        clientId: "client",
        clientSeq: intents.length + 1,
        createdAt: 1,
      }
      intents.push(item as never)
      return item as never
    })
    jest.mocked(flushAttachedHostStateOutbox).mockImplementation(
      async () =>
        intents.map((action) => ({
          action,
          status: "sent",
          receipt: { actionId: action.actionId, outcome: "applied", hostGeneration: 3, hostSeq: 1 },
        })) as never
    )
    const agent = scripted()
    const { container } = mount(agent.create, {
      sessionId: "local",
      runShell: async () => ({ stdout: "marker", stderr: "", code: 0 }),
    })
    type(`/attach --target ${targetId} --session ${sessionId}`)
    submit()
    await waitFor(() => expect(container.textContent).toContain(`Attached to ${targetId}`))
    type("!pwd")
    submit()
    await waitFor(() => expect(container.textContent).toContain("marker"))
    const ended = (turnId: string) =>
      act(() =>
        events.onAgentEvent?.({
          sessionId,
          turnId,
          eventId: turnId,
          event: { kind: "lifecycle", phase: "ended" },
        } as never)
      )
    type("first")
    submit()
    await waitFor(() => expect(intents).toHaveLength(1))
    // The Host's end of turn completes the attached send.
    ended("turn-1")
    await act(async () => {})
    type("second")
    submit()
    await waitFor(() => expect(intents).toHaveLength(2))
    const text = (index: number) => (intents[index]!.action as { text: string }).text
    expect(text(0)).toContain("marker")
    expect(text(1)).toBe("second")
  })
})

describe("App frames", () => {
  it("lets animation ticks join the frame of every dispatch", async () => {
    const join = jest.spyOn(animationClock, "joinFrame")
    try {
      const agent = scripted()
      mount(agent.create)
      type("hello")
      join.mockClear()
      submit()
      await waitFor(() => expect(agent.prompts).toHaveLength(1))
      // The submit's dispatches each offered their commit to due ticks.
      expect(join).toHaveBeenCalled()
    } finally {
      join.mockRestore()
    }
  })
})
