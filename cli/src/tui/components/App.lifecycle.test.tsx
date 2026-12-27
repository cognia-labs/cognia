/**
 * Session and pane lifecycle through the real App: the launch request, pane
 * close/replace, the sidebar's delete and fork, and resuming a session recorded
 * in another project. Each case drives the keys a user presses and asserts what
 * the session factory actually received, which is where a mis-addressed or lost
 * prompt shows up.
 */
import React from "react"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { act, render, waitFor } from "@testing-library/react"
import { __fireInput, __resetInk } from "ink"

import { readExternalLink, writeExternalLink } from "../../agent/external-session-link"
import { trustFolder } from "../../config/trusted-folders"
import { App } from "./App"
import { createCheckpointStore, realCheckpointFs } from "../runtime/checkpoint-store"
import { TuiInputProvider } from "../input/input-router"
import { DEFAULT_RESOLVED_CONFIG, type ResolvedConfig } from "../../config/schema"
import type { CreateSession } from "../hooks/useAgentSession"
import {
  appendTranscript,
  createTransientTranscriptFs,
  readTranscript,
} from "../../agent/transcript"
import { disposeOpenCliDb } from "../../db/bootstrap"
import { __disposeCliBackgroundJournalForTesting } from "../../agent/subagent-background-tasks"
import type { RunAndCaptureResult } from "@/lib/ai/agent/execution/capture-types"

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

function type(text: string) {
  for (const ch of text) act(() => __fireInput(ch))
}
function submit() {
  act(() => __fireInput("", { return: true }))
}
/** Ctrl+X Ctrl+E: focus the session sidebar. */
const focusSidebar = () => act(() => __fireInput("\x18\x05"))

Object.defineProperty(process.stdout, "columns", { value: 130, configurable: true })
const previousHome = process.env.COGNIA_HOME
let home: string
beforeEach(() => {
  __resetInk()
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-lifecycle-")))
  process.env.COGNIA_HOME = home
})
const testHomes: string[] = []
afterEach(() => {
  testHomes.push(home)
})
afterAll(async () => {
  if (previousHome === undefined) delete process.env.COGNIA_HOME
  else process.env.COGNIA_HOME = previousHome
  await __disposeCliBackgroundJournalForTesting()
  await disposeOpenCliDb()
  for (const dir of testHomes) fs.rmSync(dir, { recursive: true, force: true })
})

function setup(extra: Partial<React.ComponentProps<typeof App>> = {}) {
  const prompts: Array<[string, string]> = []
  const args: Array<Parameters<CreateSession>[0]> = []
  const closed: string[] = []
  let minted = 0
  const create = ((params: Parameters<CreateSession>[0]) => {
    args.push(params)
    const sessionId = params.sessionId ?? "unbound"
    return {
      sessionId,
      async send(prompt: string, opts: { onEvent?: (event: unknown) => void }) {
        prompts.push([sessionId, prompt])
        opts.onEvent?.({ type: "text-delta", delta: `answer-${sessionId}` })
        return result(`answer-${sessionId}`)
      },
      async close() {
        closed.push(sessionId)
      },
    }
  }) as unknown as CreateSession
  const { container } = render(
    <TuiInputProvider>
      <App
        home={home}
        config={{ ...config, cwd: home, sidebar: true }}
        sessionId="one"
        createSession={create}
        layoutCapability={{ stdoutIsTTY: true, stdinIsTTY: true, term: "xterm" }}
        screenOut={{ write: () => true }}
        mintId={() => ["two", "three", "four"][minted++] ?? `s${minted}`}
        {...extra}
      />
    </TuiInputProvider>
  )
  return { prompts, args, closed, container }
}

function saveTurn(id: string) {
  appendTranscript(home, id, { role: "user", content: "first-question" })
  appendTranscript(home, id, { role: "assistant", content: "first-answer" })
}

describe("App session lifecycle", () => {
  it("replaces the only pane on close, so the composer still reaches an agent (T06)", async () => {
    const app = setup()
    type("start")
    submit()
    await waitFor(() => expect(app.container.textContent).toContain("answer-one"))
    focusSidebar()
    type("x")
    await act(async () => {})
    act(() => __fireInput("", { escape: true }))
    type("after")
    submit()
    await waitFor(() => expect(app.prompts).toContainEqual(["two", "after"]))
    expect(app.closed).toContain("one")
  })

  it("hands the transient store to the session factory under --no-session (T02)", async () => {
    const tx = createTransientTranscriptFs()
    const app = setup({ transcriptFs: tx, ephemeral: true })
    type("hello")
    submit()
    await waitFor(() => expect(app.container.textContent).toContain("answer-one"))
    expect(app.args[0]!.transcriptFs).toBe(tx)
  })

  it("forks a session into a replayed copy that continues on its own (T07)", async () => {
    saveTurn("one")
    const app = setup({ initialCommand: "/resume one" })
    await waitFor(() => expect(app.container.textContent).toContain("first-answer"))
    focusSidebar()
    type("f")
    await waitFor(() => expect(readTranscript(home, "two")).toHaveLength(2))
    await waitFor(() => expect(app.container.textContent).toContain("first-answer"))
    act(() => __fireInput("", { escape: true }))
    type("child")
    submit()
    await waitFor(() => expect(app.prompts).toContainEqual(["two", "child"]))
    expect(readTranscript(home, "one")).toHaveLength(2)
  })

  it("keeps a session another terminal shows when d d is pressed on it (T03)", async () => {
    const peers = path.join(home, "tui-sidebar", os.hostname())
    fs.mkdirSync(peers, { recursive: true })
    appendTranscript(home, "remote", { role: "user", content: "Other" })
    fs.writeFileSync(
      path.join(peers, "peer.json"),
      JSON.stringify({
        pid: process.pid,
        sessions: [
          { sessionId: "remote", workspace: home, title: "Other", status: "working", updatedAt: 1 },
        ],
      })
    )
    const app = setup()
    await waitFor(() => expect(app.container.textContent).toContain("Other"))
    focusSidebar()
    act(() => __fireInput("", { downArrow: true }))
    type("d")
    type("d")
    await act(async () => {})
    expect(readTranscript(home, "remote")).toHaveLength(1)
    await waitFor(() => expect(app.container.textContent).toContain("was not deleted"))
  })

  it("deletes a local session's transcript, checkpoints and link once nobody holds it (T03)", async () => {
    saveTurn("old")
    const checkpoints = path.join(home, "checkpoints", "old", "0")
    fs.mkdirSync(checkpoints, { recursive: true })
    fs.writeFileSync(path.join(checkpoints, "meta.json"), "{}")
    fs.writeFileSync(path.join(home, "sessions", "old.external.json"), "{}")
    fs.mkdirSync(path.join(home, "tui-sidebar"), { recursive: true })
    const settings = path.join(home, "tui-sidebar", "sessions.json")
    fs.writeFileSync(settings, JSON.stringify([["old", { workspace: home, title: "Old work" }]]))
    const app = setup()
    await waitFor(() => expect(app.container.textContent).toContain("Old work"))
    focusSidebar()
    act(() => __fireInput("", { downArrow: true }))
    type("d")
    type("d")
    await waitFor(() => expect(readTranscript(home, "old")).toHaveLength(0))
    expect(fs.existsSync(path.join(home, "checkpoints", "old"))).toBe(false)
    expect(fs.existsSync(path.join(home, "sessions", "old.external.json"))).toBe(false)
    expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toEqual([])
  })

  it.each([true, false])(
    "gates even an automatic launch prompt on acknowledgement, resume=%s",
    async (resume) => {
      if (resume) saveTurn("saved")
      const app = setup({
        config: {
          ...config,
          cwd: home,
          permissionMode: "bypassPermissions",
          bypassConfirmation: "ask",
        },
        sessionOnlyPermissionMode: "bypassPermissions",
        initialCommand: resume ? "/resume saved" : undefined,
        initialPrompt: "after-ack",
      })
      await act(async () => {})
      expect(app.prompts).toEqual([])
      expect(app.container.textContent).toContain("Enable bypassPermissions")
      submit()
      await waitFor(() => expect(app.prompts).toEqual([[resume ? "saved" : "one", "after-ack"]]))
      expect(app.args[0].config.permissionMode).toBe("bypassPermissions")
      await waitFor(() =>
        expect(app.container.textContent).toContain(resume ? "answer-saved" : "answer-one")
      )
    }
  )

  it("declines bypass before launching the first prompt in Chinese", async () => {
    const app = setup({
      config: {
        ...config,
        cwd: home,
        locale: "zh-CN",
        permissionMode: "bypassPermissions",
        bypassConfirmation: "ask",
      },
      sessionOnlyPermissionMode: "bypassPermissions",
      initialPrompt: "safe-launch",
    })
    await act(async () => {})
    expect(app.container.textContent).toContain("确认启用 bypassPermissions")
    expect(app.prompts).toEqual([])
    act(() => __fireInput("", { escape: true }))
    await waitFor(() => expect(app.prompts).toEqual([["one", "safe-launch"]]))
    expect(app.args[0].config.permissionMode).toBe("default")
    await waitFor(() => expect(app.container.textContent).toContain("answer-one"))
  })

  it("runs the launch prompt once, even after its pane closes (T05)", async () => {
    const app = setup({ initialPrompt: "only-once" })
    await waitFor(() => expect(app.container.textContent).toContain("answer-one"))
    focusSidebar()
    type("n")
    await waitFor(() => expect(app.container.textContent).toContain("All 2"))
    focusSidebar()
    type("b")
    await waitFor(() => expect(app.container.textContent).toContain("answer-one"))
    focusSidebar()
    type("x")
    await act(async () => {})
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
    })
    expect(app.prompts).toEqual([["one", "only-once"]])
  })

  it("keeps a shifted pane's session listed after an earlier pane closes (T16)", async () => {
    const app = setup()
    focusSidebar()
    type("n")
    await waitFor(() => expect(app.container.textContent).toContain("All 2"))
    focusSidebar()
    type("b")
    focusSidebar()
    type("x")
    await act(async () => {})
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3400))
    })
    expect(app.container.textContent).toContain("All 1")
  })

  it("keeps the launch prompt as a draft when the resumed id does not exist (T04)", async () => {
    const app = setup({ initialPrompt: "continue-task", initialCommand: "/resume missing" })
    await waitFor(() => expect(app.container.textContent).toContain("continue-task"))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
    })
    expect(app.prompts).toEqual([])
  })

  it("sends the launch prompt to the resumed session, after it resumes (T04)", async () => {
    saveTurn("saved")
    const app = setup({ initialPrompt: "continue-task", initialCommand: "/resume saved" })
    await waitFor(() => expect(app.prompts).toEqual([["saved", "continue-task"]]))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
    })
    expect(app.prompts).toEqual([["saved", "continue-task"]])
  })

  it("does not replay a launch resume into the pane left after closing the launch pane (T05)", async () => {
    saveTurn("saved")
    const app = setup({ initialCommand: "/resume saved" })
    await waitFor(() => expect(app.container.textContent).toContain("first-answer"))
    focusSidebar()
    type("n")
    await waitFor(() => expect(app.container.textContent).toContain("All 2"))
    type("mine")
    submit()
    await waitFor(() => expect(app.container.textContent).toContain("answer-two"))
    focusSidebar()
    type("b")
    await waitFor(() => expect(app.container.textContent).toContain("first-answer"))
    focusSidebar()
    type("x")
    await act(async () => {})
    await waitFor(() => expect(app.container.textContent).toContain("answer-two"))
    expect(app.args.map((a) => a.sessionId)).toEqual(["saved", "two"])
  })

  it("lists and continues sessions with the sidebar's titles, leaving archived ones out (T32)", async () => {
    // "archived" is the most recent transcript; /continue must skip it.
    appendTranscript(home, "kept", { role: "user", content: "kept-question" }, undefined, 1)
    appendTranscript(home, "kept", { role: "assistant", content: "kept-answer" }, undefined, 2)
    appendTranscript(home, "archived", { role: "user", content: "old-question" }, undefined, 3)
    appendTranscript(home, "archived", { role: "assistant", content: "old-answer" }, undefined, 4)
    fs.mkdirSync(path.join(home, "tui-sidebar"), { recursive: true })
    fs.writeFileSync(
      path.join(home, "tui-sidebar", "sessions.json"),
      JSON.stringify([
        ["kept", { workspace: home, title: "Renamed in sidebar" }],
        ["archived", { workspace: home, archived: true }],
      ])
    )
    const app = setup({ config: { ...config, cwd: home } })
    type("/sessions")
    act(() => __fireInput("", { escape: true }))
    submit()
    await waitFor(() => expect(app.container.textContent).toContain("Renamed in sidebar"))
    expect(app.container.textContent).not.toContain("old-question")
    act(() => __fireInput("", { escape: true }))
    type("/continue")
    act(() => __fireInput("", { escape: true }))
    submit()
    await waitFor(() => expect(app.container.textContent).toContain("kept-answer"))
    expect(app.container.textContent).not.toContain("old-answer")
  })

  it("resumes a session in the project it was recorded in, leaving that record alone (T08)", async () => {
    saveTurn("saved")
    const alt = path.join(home, "other-folder")
    fs.mkdirSync(alt, { recursive: true })
    fs.mkdirSync(path.join(home, "tui-sidebar"), { recursive: true })
    const settings = path.join(home, "tui-sidebar", "sessions.json")
    fs.writeFileSync(settings, JSON.stringify([["saved", { workspace: alt }]]))
    const app = setup({ initialCommand: "/resume saved" })
    // The other project is not trusted yet: its pane asks first, like the sidebar.
    await waitFor(() => expect(app.container.textContent).toContain("Do you trust"))
    submit()
    await waitFor(() => expect(app.container.textContent).toContain("first-answer"))
    await waitFor(() => expect(app.args[0]?.config.cwd).toBe(alt))
    expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toEqual([["saved", { workspace: alt }]])
  })
})

describe("editing an earlier message (G04)", () => {
  /** Two saved turns, resumed so each user cell knows its transcript turn. */
  async function editSecondMessage() {
    appendTranscript(home, "one", { role: "user", content: "first-question" })
    appendTranscript(home, "one", { role: "assistant", content: "first-answer" })
    appendTranscript(home, "one", { role: "user", content: "second-question" })
    appendTranscript(home, "one", { role: "assistant", content: "second-answer" })
    const app = setup({ initialCommand: "/resume one" })
    await waitFor(() => expect(app.container.textContent).toContain("second-answer"))
    // Double-Esc selects the last message, Enter loads it for editing.
    act(() => __fireInput("", { escape: true }))
    act(() => __fireInput("", { escape: true }))
    act(() => __fireInput("", { return: true }))
    type(" edited")
    submit()
    await waitFor(() =>
      expect(app.container.textContent).toContain("Edit message #2/2: replaces it and its reply")
    )
    // Nothing changed yet: no prompt sent, the transcript is whole.
    expect(app.prompts).toEqual([])
    expect(readTranscript(home, "one")).toHaveLength(4)
    return app
  }

  it("forks by default: the edit runs in a new session and the original stays whole", async () => {
    const app = await editSecondMessage()
    submit()
    await waitFor(() => expect(app.prompts).toContainEqual(["two", "second-question edited"]))
    expect(readTranscript(home, "two").map((entry) => entry.content)).toEqual([
      "first-question",
      "first-answer",
    ])
    expect(readTranscript(home, "one")).toHaveLength(4)
    expect(app.prompts.some(([id]) => id === "one")).toBe(false)
  })

  it("cuts this session in place when that is chosen", async () => {
    const app = await editSecondMessage()
    act(() => __fireInput("", { downArrow: true }))
    submit()
    await waitFor(() => expect(app.prompts).toContainEqual(["one", "second-question edited"]))
    expect(readTranscript(home, "one").map((entry) => entry.content)).toEqual([
      "first-question",
      "first-answer",
    ])
    expect(fs.existsSync(path.join(home, "sessions", "two.jsonl"))).toBe(false)
  })

  it("Esc keeps editing with the text back in the composer", async () => {
    const app = await editSecondMessage()
    act(() => __fireInput("", { escape: true }))
    await waitFor(() =>
      expect(app.container.textContent).not.toContain("Edit message #2/2: replaces")
    )
    expect(app.container.textContent).toContain("second-question edited")
    expect(app.prompts).toEqual([])
    expect(readTranscript(home, "one")).toHaveLength(4)
  })

  it("forks an incognito session in memory only", async () => {
    const tx = createTransientTranscriptFs()
    appendTranscript(home, "one", { role: "user", content: "first-question" }, tx)
    appendTranscript(home, "one", { role: "assistant", content: "first-answer" }, tx)
    appendTranscript(home, "one", { role: "user", content: "second-question" }, tx)
    appendTranscript(home, "one", { role: "assistant", content: "second-answer" }, tx)
    const app = setup({ initialCommand: "/resume one", transcriptFs: tx, ephemeral: true })
    await waitFor(() => expect(app.container.textContent).toContain("second-answer"))
    act(() => __fireInput("", { escape: true }))
    act(() => __fireInput("", { escape: true }))
    act(() => __fireInput("", { return: true }))
    type(" edited")
    submit()
    await waitFor(() => expect(app.container.textContent).toContain("Fork into a new session"))
    submit()
    await waitFor(() => expect(app.prompts).toContainEqual(["two", "second-question edited"]))
    expect(readTranscript(home, "two", tx)).toHaveLength(2)
    expect(fs.existsSync(path.join(home, "sessions"))).toBe(false)
  })
})

it("deletes only the selected transient session, even with a matching persistent id (S01)", async () => {
  saveTurn("one")
  const tx = createTransientTranscriptFs()
  appendTranscript(home, "one", { role: "user", content: "private-1" }, tx)
  appendTranscript(home, "one", { role: "assistant", content: "private-2" }, tx)
  const app = setup({ initialCommand: "/resume one", transcriptFs: tx, ephemeral: true })
  await waitFor(() => expect(app.container.textContent).toContain("private-2"))
  focusSidebar()
  type("dd")
  await waitFor(() => expect(app.closed).toContain("one"))
  expect(readTranscript(home, "one")).toHaveLength(2)
  expect(readTranscript(home, "one", tx)).toHaveLength(0)
  act(() => __fireInput("", { escape: true }))
  type("/resume one")
  act(() => __fireInput("", { escape: true }))
  submit()
  await waitFor(() => expect(app.container.textContent).not.toContain("private-2"))
  expect(app.args.filter((a) => a.sessionId === "one")).toHaveLength(1)
})
it("in-place edit invalidates the transient native session link (S02)", async () => {
  const tx = createTransientTranscriptFs()
  appendTranscript(home, "one", { role: "user", content: "private-1" }, tx)
  appendTranscript(home, "one", { role: "assistant", content: "private-2" }, tx)
  const link = { backend: "test", externalSessionId: "external1", contextVersion: "v1" }
  writeExternalLink(home, "one", link, tx)
  const app = setup({ initialCommand: "/resume one", transcriptFs: tx, ephemeral: true })
  await waitFor(() => expect(app.container.textContent).toContain("private-2"))
  act(() => __fireInput("", { escape: true }))
  act(() => __fireInput("", { escape: true }))
  act(() => __fireInput("", { return: true }))
  type(" edited")
  submit()
  await waitFor(() => expect(app.container.textContent).toContain("Fork into a new session"))
  act(() => __fireInput("", { downArrow: true }))
  submit()
  await waitFor(() => expect(app.prompts).toContainEqual(["one", "private-1 edited"]))
  expect(readTranscript(home, "one", tx)).toHaveLength(0)
  expect(readExternalLink(home, "one", tx)).toBeUndefined()
})
it("closing the only pane after cd keeps its active project and model (S03, S04)", async () => {
  const alt = path.join(home, "other")
  fs.mkdirSync(path.join(alt, ".cognia"), { recursive: true })
  fs.writeFileSync(
    path.join(alt, ".cognia", "config.json"),
    JSON.stringify({
      provider: "anthropic",
      providers: { anthropic: { model: "new-model" } },
      additionalRoots: [alt],
    })
  )
  trustFolder(home, alt)
  const app = setup({
    config: { ...config, cwd: home, sidebar: true, additionalRoots: ["/old-only"] },
  })
  type("first")
  submit()
  await waitFor(() => expect(app.container.textContent).toContain("answer-one"))
  type("/cd other")
  submit()
  await waitFor(() => expect(app.container.textContent).not.toContain("answer-one"))
  type("second")
  submit()
  await waitFor(() => expect(app.container.textContent).toContain("answer-two"))
  expect(app.args.at(-1)!.config).toMatchObject({
    cwd: alt,
    model: "new-model",
    additionalRoots: [alt],
  })
  focusSidebar()
  type("x")
  await waitFor(() => expect(app.closed).toContain("two"))
  act(() => __fireInput("", { escape: true }))
  type("third")
  submit()
  await waitFor(() => expect(app.prompts).toContainEqual(["three", "third"]))
  expect(app.args.at(-1)!.config.cwd).toBe(alt)
  expect(app.args.at(-1)!.config.model).toBe("new-model")
})

it("runs /rewind and /redo from the live composer, restoring the conversation and files (G2)", async () => {
  saveTurn("one")
  const file = path.join(home, "edited")
  const store = createCheckpointStore({ home, fs: realCheckpointFs })
  fs.writeFileSync(file, "before")
  store.recordPreMutation("one", file)
  fs.writeFileSync(file, "after")
  store.commitCheckpoint("one", { seq: 0, label: "task", ts: 1, userTurns: 0 })
  const app = setup({ initialCommand: "/resume one" })
  await waitFor(() => expect(app.container.textContent).toContain("first-answer"))
  type("/rewind apply 0")
  submit()
  await waitFor(() => expect(app.container.textContent).toContain("Use /redo"))
  expect(app.container.textContent).not.toContain("first-answer")
  expect(fs.readFileSync(file, "utf8")).toBe("before")
  type("/redo")
  act(() => __fireInput("", { escape: true }))
  submit()
  await waitFor(() => expect(app.container.textContent).toContain("first-answer"))
  expect(fs.readFileSync(file, "utf8")).toBe("after")
  expect(app.prompts).toEqual([])
})
