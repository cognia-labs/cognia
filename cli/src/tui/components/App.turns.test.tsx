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
import { buildAgentsRunDispatch } from "../../agent/agents-run-dispatch"
import { EXPLORE_AGENT_ID } from "../../agent/builtin-agents"
import {
  attachLocalHost,
  flushAttachedHostStateOutbox,
  queueAttachedHostStateAction,
  readAttachedHost,
} from "../../handoff/host-state-client"
import {
  createEmptyHostStateSession,
  sessionStateChannel,
  type HostStateMutation,
} from "@cognia/agent-config-types/host-state"
import type { RunAndCaptureResult } from "@/lib/ai/agent/execution/capture-types"
import type { RunShellOpts, ShellResult } from "../../agent/run-shell"
import { createTransientTranscriptFs } from "../../agent/transcript"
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
jest.mock("../../agent/agents-run-dispatch", () => ({ buildAgentsRunDispatch: jest.fn() }))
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
  createTransientHostStateDeps: jest.requireActual("../../handoff/host-state-client")
    .createTransientHostStateDeps,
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

function hostQueued(actionId: string, text: string, revision: number): HostStateMutation {
  return {
    kind: "message.queued",
    revision,
    draftRevision: revision,
    message: { actionId, clientId: "client", messageId: actionId, text, attachments: [] },
    operation: {
      kind: "message.enqueue",
      actionId,
      clientId: "client",
      createdAt: 1,
      updatedAt: 1,
      status: "accepted",
    },
  }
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

const mentionProviders: NonNullable<React.ComponentProps<typeof App>["mentionProviders"]> = {
  files: () => [],
  agents: async () => [
    { kind: "agent", id: EXPLORE_AGENT_ID, label: "Explore", insert: `@agent:${EXPLORE_AGENT_ID}` },
  ],
  skills: async () =>
    ["drop", "keep"].map((id) => ({
      kind: "skill" as const,
      id,
      label: id,
      insert: `@skill:${id}`,
    })),
}
describe("App turn ownership", () => {
  it("lets the sender choose next turn for one message without disabling live steering (G1)", async () => {
    const steer = jest.fn(async (_text: string) => {})
    const agent = scripted({ steer })
    const first = agent.hold(1)
    const { container } = mount(agent.create)
    type("first")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    type("live")
    submit()
    await waitFor(() => expect(steer).toHaveBeenCalledWith("live"))
    type("later")
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("n", { ctrl: true }))
    await waitFor(() => expect(container.textContent).toContain("queued ×1"))
    expect(steer).toHaveBeenCalledTimes(1)
    await act(async () => first.resolve())
    await waitFor(() => expect(agent.prompts[1]).toContain("later"))
  })

  it("defers mention effects until the follow-up runs and skips deleted ones (H11)", async () => {
    const steer = jest.fn(async (_text: string) => {})
    const agent = scripted({ steer })
    const first = agent.hold(1)
    const enabled = jest.fn()
    const { container } = mount(agent.create, { mentionProviders, persistSkillEnabled: enabled })
    type("first")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    type("discard @skill:drop please")
    submit()
    await waitFor(() => expect(container.textContent).toContain("queued ×1"))
    type("check @skill:keep path")
    submit()
    await waitFor(() => expect(container.textContent).toContain("queued ×2"))
    act(() => __fireInput("", { upArrow: true }))
    type(" edited")
    submit()
    runBareCommand("/queue")
    await waitFor(() => expect(container.textContent).toContain("Queued messages"))
    act(() => __fireInput("d"))
    act(() => __fireInput("", { escape: true }))
    expect(steer).not.toHaveBeenCalled()
    expect(enabled).not.toHaveBeenCalled()
    await act(async () => first.resolve())
    await waitFor(() => expect(agent.prompts).toHaveLength(2))
    expect(agent.prompts[1]).toContain("check path edited")
    expect(agent.prompts[1]).not.toContain("@skill:")
    expect(enabled.mock.calls).toEqual([["keep"]])
  })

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

  it("drops a line typed behind a pending steer verdict once /clear replaced the session (A02)", async () => {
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
    // The turn ended but the steer verdict is still pending: this line waits
    // behind it, in the conversation it was typed in.
    type("old-secret")
    submit()
    await act(async () => {})
    expect(agent.prompts).toEqual(["one:first"])
    runBareCommand("/clear")
    await waitFor(() => expect(container.textContent).not.toContain("first"))
    await act(async () => {
      late.resolve()
    })
    await act(async () => {})
    expect(agent.prompts).toEqual(["one:first"])
    type("new")
    submit()
    await waitFor(() => expect(agent.prompts).toEqual(["one:first", "two:new"]))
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

  it("sends a line typed during a loop's last turn once the loop finishes (A08)", async () => {
    const agent = scripted()
    const first = agent.hold(1)
    const { container } = mount(agent.create, { persistDb: () => {} })
    type("/loop 5m check --n 1")
    submit()
    await waitFor(() => expect(agent.prompts).toHaveLength(1))
    type("LOOP_MESSAGE")
    submit()
    await waitFor(() => expect(container.textContent).toContain("queued ×1"))
    await act(async () => {
      first.resolve()
    })
    await waitFor(() => expect(container.textContent).toContain("Loop finished"))
    await waitFor(() => expect(agent.prompts).toHaveLength(2))
    expect(agent.prompts[1]).toContain("LOOP_MESSAGE")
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
    await waitFor(() => expect(container.textContent).toContain("Do you trust"))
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

  it("sends a line typed after /clear to the new chat, not the old foreground !command (A03)", async () => {
    const agent = scripted()
    const exited = deferred<ShellResult>()
    const written: string[] = []
    const runShell = jest.fn((_command: string, opts: RunShellOpts) => {
      opts.registerInput?.((data) => written.push(data))
      return exited.promise
    })
    const { container } = mount(agent.create, { runShell })
    type("!read answer")
    submit()
    await waitFor(() => expect(runShell).toHaveBeenCalled())
    runBareCommand("/clear")
    await waitFor(() => expect(container.textContent).not.toContain("read answer"))
    type("NEW_MESSAGE")
    submit()
    await waitFor(() => expect(agent.prompts).toEqual(["two:NEW_MESSAGE"]))
    await act(async () => {
      exited.resolve({ stdout: "", stderr: "", code: 0 })
    })
    expect(written).toEqual([])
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
    let revision = 0
    const text = (index: number) => (intents[index]!.action as { text: string }).text
    const ended = (turnId: string) =>
      act(() => {
        const item = intents.at(-1)!
        events.onHostStateEvent?.({
          mutation: hostQueued(item.actionId, text(intents.length - 1), ++revision),
        } as never)
        events.onHostStateEvent?.({
          mutation: { kind: "turn.started", turnId, startedAt: 1, revision: ++revision },
        } as never)
        events.onAgentEvent?.({
          sessionId,
          turnId,
          eventId: turnId,
          event: { kind: "lifecycle", phase: "ended" },
        } as never)
        events.onHostStateEvent?.({
          mutation: { kind: "turn.settled", turn: "completed", revision: ++revision },
        } as never)
      })
    type("first")
    submit()
    await waitFor(() => expect(intents).toHaveLength(1))
    // The Host's end of turn completes the attached send.
    ended("turn-1")
    await act(async () => {})
    type("second")
    submit()
    await waitFor(() => expect(intents).toHaveLength(2))
    expect(text(0)).toContain("marker")
    expect(text(1)).toBe("second")
  })
})

describe("App Host attachment ownership", () => {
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
  const snapshotOf = (state = createEmptyHostStateSession(channel, sessionId)) => ({
    channel,
    hostId: record.hostId,
    hostGeneration: 3,
    cutHostSeq: 0,
    revision: 0,
    digest: "test",
    state,
  })
  /** Queue and flush stubs that record every Host intent and receipt it as sent. */
  function recordIntents() {
    const intents: Array<{ action: { kind: string; text?: string }; deps: unknown }> = []
    jest.mocked(queueAttachedHostStateAction).mockReset()
    jest.mocked(queueAttachedHostStateAction).mockImplementation((_, action, deps) => {
      const item = {
        ...record,
        channel,
        action,
        actionId: `action-${intents.length}`,
        clientId: "client",
        clientSeq: intents.length + 1,
        createdAt: 1,
      }
      intents.push({ action: action as never, deps })
      return item as never
    })
    jest.mocked(flushAttachedHostStateOutbox).mockReset()
    jest.mocked(flushAttachedHostStateOutbox).mockImplementation(
      async () =>
        intents.map((_, index) => ({
          action: { actionId: `action-${index}` },
          status: "sent",
          receipt: {
            actionId: `action-${index}`,
            outcome: "applied",
            hostGeneration: 3,
            hostSeq: 1,
          },
        })) as never
    )
    return intents
  }
  const incognito = () => ({
    ephemeral: true,
    transcriptFs: createTransientTranscriptFs(),
    persistHistory: () => {},
    persistDb: () => {},
  })

  function attachRunningHost() {
    let events!: Parameters<typeof attachLocalHost>[0]
    let disconnect!: (error: Error) => void
    const subscription = new Promise<void>((_, reject) => {
      disconnect = reject
    })
    jest.mocked(attachLocalHost).mockReset()
    jest.mocked(readAttachedHost).mockReturnValue(record)
    jest.mocked(attachLocalHost).mockImplementationOnce(async (opts) => {
      events = opts
      opts.onHostStateSnapshot?.(snapshotOf())
      return { record, client: {} as never, snapshot: snapshotOf(), subscriptions: [subscription] }
    })
    const intents = recordIntents()
    const view = mount(scripted().create, { mentionProviders })
    return { events, disconnect, intents, ...view }
  }

  it("holds the hidden local transcript lease for the entire Host attachment", async () => {
    const { createSidebarCatalog } = await import("../runtime/sidebar-catalog")
    const peer = createSidebarCatalog(home)
    const agent = scripted()
    const { container, unmount } = mount(agent.create)
    type("local prompt")
    submit()
    await waitFor(() => expect(container.textContent).toContain("done"))
    jest.mocked(attachLocalHost).mockImplementationOnce(async (opts) => {
      opts.onHostStateSnapshot?.(snapshotOf())
      return { record, client: {} as never, snapshot: snapshotOf(), subscriptions: [] }
    })
    recordIntents()
    type(`/attach --target ${targetId} --session ${sessionId}`)
    submit()
    await waitFor(() => expect(container.textContent).toContain("Attached to target-a"))
    try {
      expect(peer.claimWriter("one", "second")).toBe(false)
      unmount()
      expect(peer.claimWriter("one", "second")).toBe(true)
    } finally {
      peer.releaseWriter("one")
    }
  })

  it("serializes an attached /retry behind a running prompt (H01)", async () => {
    const { events, intents, container } = attachRunningHost()
    await waitFor(() => expect(container.textContent).toContain("Attached to target-a"))
    type("first")
    submit()
    await waitFor(() => expect(intents).toHaveLength(1))
    runBareCommand("/retry")
    await act(async () => {})
    expect(intents).toHaveLength(1)
    await act(async () => {
      events.onHostStateEvent?.({
        mutation: { kind: "turn.started", turnId: "other", revision: 1, startedAt: 1 },
      } as never)
      events.onHostStateEvent?.({
        mutation: { kind: "turn.settled", turn: "completed", revision: 2 },
      } as never)
    })
    expect(intents).toHaveLength(1)
    await act(async () => {
      events.onHostStateEvent?.({ mutation: hostQueued("action-0", "first", 3) } as never)
      events.onHostStateEvent?.({
        mutation: { kind: "turn.started", turnId: "t1", revision: 4, startedAt: 4 },
      } as never)
      events.onHostStateEvent?.({
        mutation: { kind: "turn.settled", turn: "completed", revision: 5 },
      } as never)
    })
    await waitFor(() => expect(intents).toHaveLength(2))
    expect(intents[1]?.action.text).toBe("first")
  })

  it.each(["Esc", "Ctrl+C"])(
    "blocks Enter in the same batch as a Host %s abort (H05)",
    async (key) => {
      const { container, events, intents } = attachRunningHost()
      await waitFor(() => expect(container.textContent).toContain("Attached to target-a"))
      const emit = (mutation: HostStateMutation) =>
        events.onHostStateEvent?.({
          channel,
          hostGeneration: 3,
          hostId: record.hostId,
          hostSeq: mutation.revision,
          outcome: "applied",
          mutation,
        })
      act(() => {
        emit({ kind: "turn.started", turnId: "running", revision: 1, startedAt: 1 })
        emit({
          kind: "decision.requested",
          decision: {
            kind: "tool-approval",
            status: "pending",
            requestId: "p",
            requestedAt: 2,
            label: "ls",
          },
          revision: 2,
        })
        events.onAgentEvent?.({
          sessionId,
          turnId: "running",
          event: {
            kind: "permission-request",
            requestId: "p",
            toolName: "ls",
            input: { path: "." },
          },
        } as never)
      })
      await waitFor(() => expect(container.textContent).toContain("Allow ls"))
      await act(async () => {
        if (key === "Esc") __fireInput("", { escape: true })
        else __fireInput("c", { ctrl: true })
        __fireInput("", { return: true })
      })
      expect(intents.map(({ action }) => action)).toEqual([
        { kind: "turn.abort", expectedTurnId: "running" },
      ])
      expect(container.textContent).not.toContain("Allow ls")
      act(() =>
        emit({
          kind: "operation.accepted",
          revision: 3,
          operation: {
            kind: "turn.abort",
            actionId: "action-0",
            clientId: "client",
            status: "accepted",
            createdAt: 1,
            updatedAt: 1,
          },
        })
      )
      expect(container.textContent).not.toContain("Allow ls")
      act(() =>
        emit({ kind: "operation.changed", actionId: "action-0", status: "failed", revision: 4 })
      )
      await waitFor(() => expect(container.textContent).toContain("Allow ls"))
      submit()
      await waitFor(() =>
        expect(intents[1]?.action).toMatchObject({ kind: "approval.respond", requestId: "p" })
      )
    }
  )

  it("answers a local @agent gate and a simultaneous Host approval by owner (H08)", async () => {
    const local = jest.fn()
    jest.mocked(buildAgentsRunDispatch).mockImplementationOnce(({ gate }) => async () => {
      local(
        await gate!({
          type: "permission_request",
          toolName: "ls",
          input: { path: "." },
          requestId: "both",
          sessionId: "child",
          toolUseID: "call",
        })
      )
      return { text: "local result" }
    })
    const { container, events, intents } = attachRunningHost()
    await waitFor(() => expect(container.textContent).toContain("Attached to target-a"))
    type(`@agent:${EXPLORE_AGENT_ID} inspect`)
    submit()
    await waitFor(() => expect(container.textContent).toContain("Allow ls"))
    act(() => {
      events.onHostStateEvent?.({
        mutation: {
          kind: "decision.requested",
          revision: 1,
          decision: {
            kind: "tool-approval",
            status: "pending",
            requestId: "both",
            requestedAt: 2,
            label: "write_file",
          },
        },
      } as never)
      events.onAgentEvent?.({
        sessionId,
        turnId: "t1",
        event: {
          kind: "permission-request",
          requestId: "both",
          toolName: "write_file",
          input: { path: "file" },
        },
      } as never)
    })
    expect(container.textContent).toContain("Allow ls")
    submit()
    await waitFor(() => expect(local).toHaveBeenCalledWith({ decision: "allow" }))
    await waitFor(() => expect(container.textContent).toContain("Allow write_file"))
    await waitFor(() => expect(intents[0]?.action.text).toContain("local result"))
    submit()
    await waitFor(() =>
      expect(intents[1]?.action).toMatchObject({ kind: "approval.respond", requestId: "both" })
    )
    expect(local).toHaveBeenCalledTimes(1)
  })

  it("sends the Host a typed answer or a cancel without interrupting the turn (H10)", async () => {
    const { container, events, intents } = attachRunningHost()
    await waitFor(() => expect(container.textContent).toContain("Attached to target-a"))
    const ask = (id: string, revision: number) =>
      act(() => {
        events.onHostStateEvent?.({
          mutation: {
            kind: "decision.requested",
            revision,
            decision: {
              kind: "elicitation",
              status: "pending",
              requestId: id,
              requestedAt: revision,
              label: "Choose",
            },
          },
        } as never)
        events.onAgentEvent?.({
          sessionId,
          turnId: "t1",
          event: {
            kind: "elicitation-request",
            requestId: id,
            source: "ask_user",
            prompt: "Choose",
          },
        } as never)
      })
    act(() =>
      events.onHostStateEvent?.({
        mutation: { kind: "turn.started", revision: 1, turnId: "t1", startedAt: 1 },
      } as never)
    )
    ask("q", 2)
    await waitFor(() => expect(container.textContent).toContain("Decline"))
    submit()
    type("hello")
    submit()
    await waitFor(() =>
      expect(intents[0]?.action).toMatchObject({
        kind: "elicitation.respond",
        requestId: "q",
        response: { text: "hello", cancelled: false },
      })
    )
    ask("q2", 3)
    await waitFor(() => expect(container.textContent).toContain("Decline"))
    act(() => __fireInput("", { escape: true }))
    await waitFor(() =>
      expect(intents[1]?.action).toMatchObject({
        kind: "elicitation.respond",
        requestId: "q2",
        response: { action: "cancel", cancelled: true },
      })
    )
    expect(intents).toHaveLength(2)
  })

  it("returns unsubmitted follow-ups to the composer when a Host stream disconnects (H04)", async () => {
    const { container, disconnect, intents } = attachRunningHost()
    await waitFor(() => expect(container.textContent).toContain("Attached to target-a"))
    type("first")
    submit()
    await waitFor(() => expect(intents).toHaveLength(1))
    type("unsent follow-up")
    submit()
    await waitFor(() => expect(container.textContent).toContain("queued ×1"))
    await act(async () => disconnect(new Error("lost")))
    await waitFor(() => expect(container.textContent).toContain("lost"))
    const state = jest.mocked(tuiReducer).mock.results.at(-1)?.value as TuiState
    expect(state.input.buffer.lines.join("\n")).toBe("unsent follow-up")
    expect(state.steerQueue).toEqual([])
    expect(intents).toHaveLength(1)
  })

  it("keeps the raw follow-up on disconnect during mention resolution, exactly once (H04)", async () => {
    const pause = deferred()
    const started = jest.fn()
    jest.mocked(buildAgentsRunDispatch).mockImplementationOnce(() => async () => {
      started()
      await pause.promise
      return { text: "late result" }
    })
    const { container, disconnect, intents, events } = attachRunningHost()
    await waitFor(() => expect(container.textContent).toContain("Attached to target-a"))
    act(() =>
      events.onHostStateEvent?.({
        mutation: { kind: "turn.started", turnId: "a", revision: 1, startedAt: 1 },
      } as never)
    )
    const line = `@agent:${EXPLORE_AGENT_ID} inspect`
    type(line)
    submit()
    await waitFor(() => expect(container.textContent).toContain("queued ×1"))
    act(() =>
      events.onHostStateEvent?.({
        mutation: { kind: "turn.settled", turn: "completed", revision: 2 },
      } as never)
    )
    await waitFor(() => expect(started).toHaveBeenCalledTimes(1))
    const draft = () =>
      (jest.mocked(tuiReducer).mock.results.at(-1)?.value as TuiState).input.buffer.lines.join("\n")
    await act(async () => disconnect(new Error("lost")))
    expect(draft()).toBe(line)
    await act(async () => pause.resolve())
    expect(draft()).toBe(line)
    expect(intents).toHaveLength(0)
  })

  it("does not restore the saved Host attachment in incognito (A04)", async () => {
    jest.mocked(attachLocalHost).mockReset()
    jest.mocked(readAttachedHost).mockReturnValue(record)
    const intents = recordIntents()
    const agent = scripted()
    const { container } = mount(agent.create, incognito())
    await waitFor(() =>
      expect(container.textContent).toContain("saved Host attachment was not restored")
    )
    type("INCOGNITO_MARKER")
    submit()
    await waitFor(() => expect(agent.prompts).toEqual(["one:INCOGNITO_MARKER"]))
    expect(attachLocalHost).not.toHaveBeenCalled()
    expect(intents).toEqual([])
    expect(fs.existsSync(path.join(home, "attached-host-outbox.json"))).toBe(false)
  })

  it("keeps an explicit incognito attachment's files off disk and says the Host keeps it (A04)", async () => {
    jest.mocked(attachLocalHost).mockReset()
    jest.mocked(attachLocalHost).mockImplementationOnce(async (opts, deps) => {
      opts.onHostStateSnapshot?.(snapshotOf() as never)
      // The binding goes to the session's files, not `attached-host.json`.
      deps?.writeFile?.(path.join(home, "attached-host.json"), JSON.stringify(record))
      return { record, client: {} as never, snapshot: snapshotOf(), subscriptions: [] } as never
    })
    const intents = recordIntents()
    const { container } = mount(scripted().create, incognito())
    type(`/attach --target ${targetId} --session ${sessionId}`)
    submit()
    await waitFor(() => expect(container.textContent).toContain(`Attached to ${targetId}`))
    expect(container.textContent).toContain("the attached Host keeps this conversation")
    type("INCOGNITO_MARKER")
    submit()
    await waitFor(() => expect(intents).toHaveLength(1))
    expect(intents[0]!.action.text).toBe("INCOGNITO_MARKER")
    const deps = intents[0]!.deps as { writeFile?: unknown; readFile?: unknown }
    expect(typeof deps.writeFile).toBe("function")
    expect(typeof deps.readFile).toBe("function")
    expect(fs.readdirSync(home).filter((name) => name.startsWith("attached-host"))).toEqual([])
  })

  it("sends a launch prompt to the Host once the saved reattach connects (A07)", async () => {
    const pause = deferred()
    jest.mocked(readAttachedHost).mockReturnValue(record)
    jest.mocked(attachLocalHost).mockReset()
    jest.mocked(attachLocalHost).mockImplementationOnce(async (opts) => {
      await pause.promise
      opts.onHostStateSnapshot?.(snapshotOf() as never)
      return { record, client: {} as never, snapshot: snapshotOf(), subscriptions: [] } as never
    })
    const intents = recordIntents()
    const agent = scripted()
    const { container } = mount(agent.create, { initialPrompt: "UNIQUE_LAUNCH" })
    await act(async () => {})
    expect(intents).toEqual([])
    await act(async () => {
      pause.resolve()
    })
    await waitFor(() => expect(container.textContent).toContain(`Attached to ${targetId}`))
    await waitFor(() => expect(intents).toHaveLength(1))
    expect(intents[0]!.action.text).toBe("UNIQUE_LAUNCH")
    expect(agent.prompts).toEqual([])
  })

  it("puts a launch prompt back in the composer when the saved reattach fails (A07)", async () => {
    const pause = deferred()
    jest.mocked(readAttachedHost).mockReturnValue(record)
    jest.mocked(attachLocalHost).mockReset()
    jest.mocked(attachLocalHost).mockImplementationOnce(async () => {
      await pause.promise
      throw new Error("no_running_cognia_desktop")
    })
    const intents = recordIntents()
    const agent = scripted()
    const { container } = mount(agent.create, { initialPrompt: "UNIQUE_LAUNCH" })
    await act(async () => {})
    await act(async () => {
      pause.resolve()
    })
    await waitFor(() => expect(container.textContent).toContain("your message was not sent"))
    const draft = (
      jest.mocked(tuiReducer).mock.results.at(-1)?.value as TuiState
    ).input.buffer.lines.join("\n")
    expect(draft).toBe("UNIQUE_LAUNCH")
    expect({ local: agent.prompts, host: intents }).toEqual({ local: [], host: [] })
  })

  it("drains a follow-up when a turn already running at attach settles (A09)", async () => {
    let events!: Parameters<typeof attachLocalHost>[0]
    const running = {
      ...createEmptyHostStateSession(channel, sessionId),
      turn: "running",
      activeTurn: { turnId: "remote-first" },
    }
    jest.mocked(readAttachedHost).mockReturnValue(record)
    jest.mocked(attachLocalHost).mockReset()
    jest.mocked(attachLocalHost).mockImplementationOnce(async (opts) => {
      events = opts
      opts.onHostStateSnapshot?.(snapshotOf(running as never) as never)
      return { record, client: {} as never, snapshot: snapshotOf(), subscriptions: [] } as never
    })
    const intents = recordIntents()
    const { container } = mount(scripted().create)
    await waitFor(() => expect(container.textContent).toContain(`Attached to ${targetId}`))
    type("REMOTE_FOLLOWUP")
    submit()
    await waitFor(() => expect(container.textContent).toContain("queued ×1"))
    expect(intents).toEqual([])
    await act(async () => {
      events.onHostStateEvent?.({
        mutation: { revision: 1, kind: "turn.settled", turn: "completed", turnId: "remote-first" },
      } as never)
    })
    await waitFor(() => expect(intents).toHaveLength(1))
    expect(intents[0]!.action.text).toContain("REMOTE_FOLLOWUP")
  })
})

describe("App incognito export", () => {
  it("exports the in-memory transcript of an incognito session (A10)", async () => {
    const transcriptFs = createTransientTranscriptFs()
    const { appendTranscript } =
      jest.requireActual<typeof import("../../agent/transcript")>("../../agent/transcript")
    appendTranscript(home, "one", { role: "user", content: "IN_MEMORY" }, transcriptFs)
    mount(scripted().create, {
      ephemeral: true,
      transcriptFs,
      persistHistory: () => {},
      persistDb: () => {},
    })
    type("/export jsonl")
    submit()
    await waitFor(() =>
      expect(fs.readdirSync(home).filter((name) => name.startsWith("cognia-export"))).toHaveLength(
        1
      )
    )
    const [file] = fs.readdirSync(home).filter((name) => name.startsWith("cognia-export"))
    expect(fs.readFileSync(path.join(home, file!), "utf8")).toContain("IN_MEMORY")
    // Only the requested export reached the disk: no transcript file for the session.
    expect(fs.existsSync(path.join(home, "sessions", "one.jsonl"))).toBe(false)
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
