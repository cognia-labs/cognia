/**
 * @jest-environment node
 */
import {
  createLineReader,
  interpretLine,
  chatCommand,
  launchCommandFromFlags,
  selectSessionFactory,
} from "./chat"
import { PassThrough, Writable } from "node:stream"
import { parseArgv } from "./args"
import type { OutputSink } from "./output"
import type { AgentSession, AgentSessionParams } from "../agent/session-runner"
import { DEFAULT_RESOLVED_CONFIG, type ResolvedConfig } from "../config/schema"
import { DEFAULT_BUILTIN_TOOLS } from "@cognia/agent-config-types"
import type { WorkerTurnCapture } from "../worker/workspace-client"
import { WorkerWorkspaceError } from "../worker/workspace-client"

const mockCaptureFinish = jest.fn(async () => ({
  available: false as const,
  reason: "helper-unavailable" as const,
}))
const mockOpenCapture = jest.fn(
  async () => ({ finish: mockCaptureFinish }) satisfies WorkerTurnCapture
)
jest.mock("../worker/workspace-client", () => ({
  ...jest.requireActual("../worker/workspace-client"),
  openWorkerTurnCapture: (...args: unknown[]) => mockOpenCapture(...(args as [])),
}))

beforeEach(() => {
  mockOpenCapture.mockClear()
  mockCaptureFinish.mockClear()
})

const mockTuiModeEvents: string[] = []
jest.mock("../tui/mount", () => {
  mockTuiModeEvents.push(`load:${process.env.NODE_ENV}`)
  return {
    renderTui: async () => {
      mockTuiModeEvents.push(`render:${process.env.NODE_ENV}`)
      return 0
    },
  }
})

function cfg(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    ...DEFAULT_RESOLVED_CONFIG,
    builtinTools: { ...DEFAULT_BUILTIN_TOOLS },
    providers: {},
    cwd: "/work",
    ...overrides,
  }
}

function sink() {
  const stdout: string[] = []
  const stderr: string[] = []
  const out: OutputSink = {
    write: (t) => stdout.push(t),
    error: (t) => stderr.push(t),
    json: () => undefined,
  }
  return { out, stdout: () => stdout.join(""), stderr: () => stderr.join("") }
}

/** Scripted line reader: yields each line, then null (EOF). */
function scriptedReader(lines: string[]) {
  let i = 0
  return async () => (i < lines.length ? lines[i++] : null)
}

function fakeSessionFactory() {
  const sessions: Array<{ sessionId: string; send: jest.Mock; close: jest.Mock }> = []
  const factory = jest.fn((_options: AgentSessionParams) => {
    const send = jest.fn(async (_prompt: string, opts: { onEvent?: (e: unknown) => void }) => {
      opts.onEvent?.({ type: "text-delta", delta: "reply" })
      return { text: "reply", messageId: "m", a2uiSurfaces: {}, a2uiSurfaceOrder: [] }
    })
    const s = { sessionId: `s_${sessions.length}`, send, close: jest.fn(async () => undefined) }
    sessions.push(s)
    return s as unknown as AgentSession
  })
  return { factory, sessions }
}

describe("launchCommandFromFlags", () => {
  it("maps --continue / -c to /continue", () => {
    expect(launchCommandFromFlags(parseArgv(["chat", "--continue"]))).toBe("/continue")
    expect(launchCommandFromFlags(parseArgv(["chat", "-c"]))).toBe("/continue")
  })

  it("maps --resume <id> to /resume <id> and bare --resume to the picker", () => {
    expect(launchCommandFromFlags(parseArgv(["chat", "--resume", "s-42"]))).toBe("/resume s-42")
    expect(launchCommandFromFlags(parseArgv(["chat", "--resume"]))).toBe("/resume")
  })

  it("returns undefined with no session flags", () => {
    expect(launchCommandFromFlags(parseArgv(["chat"]))).toBeUndefined()
  })

  it("prefers --continue when both flags are passed", () => {
    expect(launchCommandFromFlags(parseArgv(["chat", "-c", "--resume", "s-1"]))).toBe("/continue")
  })
})

describe("interpretLine", () => {
  it.each([
    ["/exit", "exit"],
    ["/quit", "exit"],
    ["/clear", "clear"],
    ["/new", "clear"],
    ["/handoff", "handoff"],
    ["/help", "help"],
  ])("maps %s", (line, kind) => {
    expect(interpretLine(line).kind).toBe(kind)
  })
  it("treats plain text as send", () => {
    expect(interpretLine("fix the bug")).toEqual({ kind: "send", text: "fix the bug" })
  })
  it("treats blank as noop", () => {
    expect(interpretLine("   ").kind).toBe("noop")
  })
  it("flags an unknown slash command", () => {
    expect(interpretLine("/frob")).toEqual({ kind: "unknown", command: "frob" })
  })
})

describe("chatCommand", () => {
  const baseDeps = () => ({ loadConfig: () => cfg(), confirm: async () => true })

  it("loads the lazy TUI in production and restores the user environment before rendering", async () => {
    const original = process.env.NODE_ENV
    Reflect.deleteProperty(process.env, "NODE_ENV")
    try {
      expect(
        await chatCommand(parseArgv(["chat"]), {
          ...baseDeps(),
          out: sink().out,
          createSession: fakeSessionFactory().factory,
          isTty: () => true,
          configureLogging: jest.fn(),
        })
      ).toBe(0)
      expect(mockTuiModeEvents).toEqual(["load:production", "render:undefined"])
      expect(process.env.NODE_ENV).toBeUndefined()
    } finally {
      if (original === undefined) Reflect.deleteProperty(process.env, "NODE_ENV")
      else Reflect.set(process.env, "NODE_ENV", original)
    }
  })

  it("sends a line as a turn and streams the reply", async () => {
    const s = sink()
    const f = fakeSessionFactory()
    const code = await chatCommand(parseArgv(["chat"]), {
      ...baseDeps(),
      out: s.out,
      createSession: f.factory,
      readLine: scriptedReader(["hello", "/exit"]),
    })
    expect(code).toBe(0)
    // A line read from the terminal is a person's typing.
    expect(f.sessions[0].send).toHaveBeenCalledWith(
      "hello",
      expect.objectContaining({ messageOrigin: { kind: "human" } })
    )
    expect(s.stdout()).toMatch(/reply/)
    expect(f.sessions[0].close).toHaveBeenCalled()
    expect(mockOpenCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          sessionId: "s_0",
          workspaceRoot: "/work",
          surface: "cli",
        }),
        persist: true,
      }),
      expect.objectContaining({ dataDir: expect.any(String) })
    )
    expect(mockOpenCapture.mock.invocationCallOrder[0]).toBeLessThan(
      f.sessions[0].send.mock.invocationCallOrder[0]
    )
    expect(mockCaptureFinish).toHaveBeenCalledWith("ready", true)
  })

  it("honors no-session for capture and uses an ephemeral transcript in the REPL", async () => {
    const f = fakeSessionFactory()
    await chatCommand(parseArgv(["chat", "--no-session"]), {
      ...baseDeps(),
      out: sink().out,
      createSession: f.factory,
      readLine: scriptedReader(["hi", "/clear", "/exit"]),
    })
    expect(mockOpenCapture).toHaveBeenCalledWith(
      expect.objectContaining({ persist: false }),
      expect.anything()
    )
    expect(f.factory.mock.calls[0][0]).toEqual(
      expect.objectContaining({ transcriptFs: expect.any(Object), incognito: true })
    )
    expect(f.factory.mock.calls[1][0].transcriptFs).not.toBe(
      f.factory.mock.calls[0][0].transcriptFs
    )
    // `/clear` starts another incognito session, never a persistent one.
    expect(f.factory.mock.calls[1][0].incognito).toBe(true)
  })

  it("keeps a persistent REPL session off the incognito path", async () => {
    const f = fakeSessionFactory()
    await chatCommand(parseArgv(["chat"]), {
      ...baseDeps(),
      out: sink().out,
      createSession: f.factory,
      readLine: scriptedReader(["/exit"]),
    })
    expect(f.factory.mock.calls[0][0]).not.toHaveProperty("incognito")
    expect(f.factory.mock.calls[0][0]).not.toHaveProperty("transcriptFs")
  })

  it.each([
    ["en", /^Incognito: .*Codex CLI saves its own session history on disk/],
    ["zh-CN", /^无痕模式：.*Codex CLI 会在磁盘上保存它自己的会话记录/],
  ] as const)(
    "warns at startup that an external agent keeps its own history (%s)",
    async (locale, expected) => {
      const f = fakeSessionFactory()
      const output = sink()
      await chatCommand(parseArgv(["chat", "--no-session"]), {
        ...baseDeps(),
        loadConfig: () => cfg({ agentBackend: "codex", locale }),
        out: output.out,
        externalCreateSession: f.factory,
        readLine: scriptedReader(["/exit"]),
      })
      expect(output.stderr()).toMatch(expected)
    }
  )

  it.each([
    ["win32", true],
    ["linux", false],
  ])(
    "warns at startup when the sandbox cannot work on this platform (%s)",
    async (value, warns) => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!
      Object.defineProperty(process, "platform", { ...platform, value })
      try {
        const output = sink()
        await chatCommand(parseArgv(["chat"]), {
          ...baseDeps(),
          loadConfig: () => cfg({ locale: "en", sandbox: { enabled: true, tier: "os" } }),
          out: output.out,
          createSession: fakeSessionFactory().factory,
          readLine: scriptedReader(["/exit"]),
        })
        expect(output.stderr().includes("only partly works on Windows")).toBe(warns)
      } finally {
        Object.defineProperty(process, "platform", platform)
      }
    }
  )

  it("shows no external-agent warning for the built-in agent or a persistent chat", async () => {
    for (const [argv, backend] of [
      [["chat", "--no-session"], "builtin"],
      [["chat"], "codex"],
    ] as const) {
      const f = fakeSessionFactory()
      const output = sink()
      await chatCommand(parseArgv([...argv]), {
        ...baseDeps(),
        loadConfig: () => cfg({ agentBackend: backend }),
        out: output.out,
        createSession: f.factory,
        externalCreateSession: f.factory,
        readLine: scriptedReader(["/exit"]),
      })
      expect(output.stderr()).not.toMatch(/Incognito|无痕/)
    }
  })

  it("keeps the reply when capture acquisition fails", async () => {
    mockOpenCapture.mockRejectedValueOnce(new Error("helper failed"))
    const f = fakeSessionFactory()
    const output = sink()
    expect(
      await chatCommand(parseArgv(["chat"]), {
        ...baseDeps(),
        out: output.out,
        createSession: f.factory,
        readLine: scriptedReader(["hello", "/exit"]),
      })
    ).toBe(0)
    expect(f.sessions[0].send).toHaveBeenCalled()
    expect(output.stdout()).toMatch(/reply/)
    expect(output.stderr()).toMatch(/Workspace capture unavailable/)
  })

  it.each([true, false])("refuses a fenced REPL root before send (persist=%s)", async (persist) => {
    mockOpenCapture.mockRejectedValueOnce(
      new WorkerWorkspaceError("capture_refused", "local workspace observation is already active")
    )
    const f = fakeSessionFactory()
    const output = sink()
    expect(
      await chatCommand(parseArgv(persist ? ["chat"] : ["chat", "--no-session"]), {
        ...baseDeps(),
        out: output.out,
        createSession: f.factory,
        readLine: scriptedReader(["hello", "/exit"]),
      })
    ).toBe(0)
    expect(f.sessions[0].send).not.toHaveBeenCalled()
    expect(f.factory).toHaveBeenCalledTimes(1)
    expect(output.stdout()).not.toMatch(/reply/)
    expect(output.stderr()).toContain("local workspace observation is already active")
    expect(output.stderr()).toContain("worker settle --run-id RUN_ID --executor-stopped")
    expect(mockCaptureFinish).not.toHaveBeenCalled()
  })

  it("supports --no-session incognito mode and initial prompt in TUI mode (P01)", async () => {
    const f = fakeSessionFactory()
    const out = sink()
    const renderTui = jest.fn(async () => 0)
    expect(
      await chatCommand(parseArgv(["chat", "--no-session", "fix", "bug"]), {
        ...baseDeps(),
        out: out.out,
        createSession: f.factory,
        renderTui: renderTui as never,
        isTty: () => true,
      })
    ).toBe(0)
    expect(renderTui).toHaveBeenCalledWith(
      expect.objectContaining({ noSession: true, initialPrompt: "fix bug" })
    )
  })

  it("hands the TUI both session factories so /backend can switch mid-session", async () => {
    const external = fakeSessionFactory()
    const builtin = fakeSessionFactory()
    const renderTui = jest.fn(
      async (_deps: {
        config: ResolvedConfig
        createSession: unknown
        createExternalSession: unknown
        pushHandoff: unknown
      }) => 0
    )
    await chatCommand(parseArgv(["chat", "--backend", "claude-code"]), {
      loadConfig: (overrides) => ({
        ...cfg(),
        ...(overrides?.agentBackend ? { agentBackend: overrides.agentBackend } : {}),
      }),
      out: sink().out,
      createSession: builtin.factory,
      externalCreateSession: external.factory,
      isTty: () => true,
      renderTui,
    })

    const mounted = renderTui.mock.calls[0][0]
    // The launcher no longer picks: it reports the selection through the config
    // and lets the TUI route, so a runtime `/backend` switch is possible at all.
    expect(mounted.config.agentBackend).toBe("claude-code")
    expect(mounted.createSession).toBe(builtin.factory)
    expect(mounted.createExternalSession).toBe(external.factory)
  })

  it("marks --bypass as a session-only TUI permission mode", async () => {
    const renderTui = jest.fn(
      async (_deps: { sessionOnlyPermissionMode?: ResolvedConfig["permissionMode"] }) => 0
    )
    await chatCommand(parseArgv(["chat", "--bypass"]), {
      ...baseDeps(),
      isTty: () => true,
      renderTui,
    })

    expect(renderTui.mock.calls[0][0].sessionOnlyPermissionMode).toBe("bypassPermissions")
  })

  it("quiets library logs through the console for the TUI and via stderr for the REPL", async () => {
    const builtin = fakeSessionFactory()
    const external = fakeSessionFactory()
    const configureLogging = jest.fn(() => () => undefined)
    const renderTui = jest.fn(async () => 0)
    await chatCommand(parseArgv(["chat", "--verbose"]), {
      loadConfig: () => cfg(),
      out: sink().out,
      createSession: builtin.factory,
      externalCreateSession: external.factory,
      isTty: () => true,
      renderTui,
      configureLogging,
    })
    expect(configureLogging).toHaveBeenCalledWith({ surface: "tui", verbose: true })
    expect(configureLogging.mock.invocationCallOrder[0]).toBeLessThan(
      renderTui.mock.invocationCallOrder[0]
    )

    configureLogging.mockClear()
    await chatCommand(parseArgv(["chat"]), {
      loadConfig: () => cfg(),
      out: sink().out,
      createSession: builtin.factory,
      externalCreateSession: external.factory,
      readLine: async () => null,
      confirm: async () => true,
      configureLogging,
    })
    expect(configureLogging).toHaveBeenCalledWith({ surface: "repl", verbose: false })
  })

  it("/handoff pushes the current session", async () => {
    const s = sink()
    const f = fakeSessionFactory()
    const pushHandoff = jest.fn().mockResolvedValue(true)
    await chatCommand(parseArgv(["chat"]), {
      ...baseDeps(),
      out: s.out,
      createSession: f.factory,
      pushHandoff,
      readLine: scriptedReader(["/handoff", "/exit"]),
    })
    expect(pushHandoff).toHaveBeenCalledWith("s_0", undefined, { out: s.out })
  })

  it("/clear starts a fresh session", async () => {
    const s = sink()
    const f = fakeSessionFactory()
    await chatCommand(parseArgv(["chat"]), {
      ...baseDeps(),
      out: s.out,
      createSession: f.factory,
      readLine: scriptedReader(["/clear", "/exit"]),
    })
    expect(f.factory).toHaveBeenCalledTimes(2) // initial + after /clear
    expect(f.sessions[0].close).toHaveBeenCalled()
    expect(s.stdout()).toMatch(/fresh session/)
  })

  it("/help prints help; unknown command warns", async () => {
    const s = sink()
    const f = fakeSessionFactory()
    await chatCommand(parseArgv(["chat"]), {
      ...baseDeps(),
      out: s.out,
      createSession: f.factory,
      readLine: scriptedReader(["/help", "/frob", "/exit"]),
    })
    expect(s.stdout()).toMatch(/\/handoff/)
    expect(s.stderr()).toMatch(/unknown command \/frob/)
  })

  it("exits cleanly on EOF (null line)", async () => {
    const s = sink()
    const f = fakeSessionFactory()
    const code = await chatCommand(parseArgv(["chat"]), {
      ...baseDeps(),
      out: s.out,
      createSession: f.factory,
      readLine: scriptedReader([]), // immediate EOF
    })
    expect(code).toBe(0)
    expect(f.sessions[0].close).toHaveBeenCalled()
  })

  it("reports a turn failure but keeps the loop alive", async () => {
    const s = sink()
    const factory = jest.fn(() => {
      const send = jest.fn().mockRejectedValue(new Error("model down"))
      return {
        sessionId: "s_x",
        send,
        close: jest.fn(async () => undefined),
      } as unknown as AgentSession
    })
    const code = await chatCommand(parseArgv(["chat"]), {
      ...baseDeps(),
      out: s.out,
      createSession: factory,
      readLine: scriptedReader(["go", "/exit"]),
    })
    expect(code).toBe(0)
    expect(s.stderr()).toMatch(/turn failed: model down/)
    expect(mockCaptureFinish).toHaveBeenCalledWith("failed", true)
    expect(
      jest.mocked(factory.mock.results[0].value.close).mock.invocationCallOrder[0]
    ).toBeLessThan(mockCaptureFinish.mock.invocationCallOrder[0])
  })

  it("returns exit 2 on config error", async () => {
    const s = sink()
    const code = await chatCommand(parseArgv(["chat"]), {
      out: s.out,
      loadConfig: () => {
        throw new Error("bad")
      },
    })
    expect(code).toBe(2)
  })

  it("mounts the Ink TUI on an interactive terminal", async () => {
    const s = sink()
    const f = fakeSessionFactory()
    const renderTui = jest.fn(
      async (_deps: { config: ResolvedConfig; createSession: unknown; pushHandoff: unknown }) => 0
    )
    const code = await chatCommand(parseArgv(["chat"]), {
      loadConfig: () => cfg(),
      out: s.out,
      createSession: f.factory,
      isTty: () => true,
      renderTui,
    })
    expect(code).toBe(0)
    expect(renderTui).toHaveBeenCalledTimes(1)
    const arg = renderTui.mock.calls[0][0]
    expect(arg.config.cwd).toBe("/work")
    expect(arg.createSession).toBe(f.factory)
    expect(typeof arg.pushHandoff).toBe("function")
  })

  it("threads the --continue launch flag to the TUI as /continue", async () => {
    const f = fakeSessionFactory()
    const renderTui = jest.fn(async (_deps: { initialCommand?: string }) => 0)
    await chatCommand(parseArgv(["chat", "--continue"]), {
      loadConfig: () => cfg(),
      out: sink().out,
      createSession: f.factory,
      isTty: () => true,
      renderTui,
    })
    expect(renderTui.mock.calls[0][0].initialCommand).toBe("/continue")
  })

  it("warns that resume flags need a TTY on the readline path", async () => {
    const s = sink()
    const f = fakeSessionFactory()
    await chatCommand(parseArgv(["chat", "-c"]), {
      ...baseDeps(),
      out: s.out,
      createSession: f.factory,
      isTty: () => false,
      readLine: scriptedReader(["/exit"]),
    })
    expect(s.stderr()).toMatch(/interactive terminal/)
  })

  it("falls back to the readline REPL when stdin is not a TTY", async () => {
    const s = sink()
    const f = fakeSessionFactory()
    const renderTui = jest.fn(async () => 0)
    const code = await chatCommand(parseArgv(["chat"]), {
      ...baseDeps(),
      out: s.out,
      createSession: f.factory,
      isTty: () => false,
      renderTui,
      readLine: scriptedReader(["hello", "/exit"]),
    })
    expect(code).toBe(0)
    expect(renderTui).not.toHaveBeenCalled()
    expect(s.stdout()).toMatch(/reply/)
  })
})

describe("selectSessionFactory", () => {
  it("uses builtin by default and external for a preset backend", () => {
    const builtin = fakeSessionFactory().factory
    const external = fakeSessionFactory().factory
    expect(selectSessionFactory(cfg(), builtin, external)).toBe(builtin)
    expect(selectSessionFactory({ ...cfg(), agentBackend: "codex" }, builtin, external)).toBe(
      external
    )
  })
})

describe("createLineReader", () => {
  const sink = () =>
    new Writable({
      write(_chunk, _enc, done) {
        done()
      },
    })

  it("hands back every line of a pipe that arrives in one chunk", async () => {
    const input = new PassThrough()
    const reader = createLineReader(input, sink())
    // A piped script lands as ONE readable chunk. Reading it a line at a time
    // through `question` dropped everything after the first, so a file of
    // commands ran only its opening line.
    input.end("/help\n/clear\n/exit\n")
    expect(await reader.read("› ")).toBe("/help")
    expect(await reader.read("› ")).toBe("/clear")
    expect(await reader.read("› ")).toBe("/exit")
    reader.close()
  })

  it("answers null once the queue is drained and the input has ended", async () => {
    const input = new PassThrough()
    const reader = createLineReader(input, sink())
    input.end("only one\n")
    expect(await reader.read("› ")).toBe("only one")
    expect(await reader.read("› ")).toBeNull()
    reader.close()
  })

  it("waits for a line that has not been typed yet", async () => {
    const input = new PassThrough()
    const reader = createLineReader(input, sink())
    const pending = reader.read("› ")
    input.write("typed later\n")
    expect(await pending).toBe("typed later")
    reader.close()
  })

  it("writes the prompt for each read", async () => {
    const prompts: string[] = []
    const output = new Writable({
      write(chunk, _enc, done) {
        prompts.push(String(chunk))
        done()
      },
    })
    const input = new PassThrough()
    const reader = createLineReader(input, output)
    input.end("a\nb\n")
    await reader.read("› ")
    await reader.read("› ")
    expect(prompts.filter((p) => p === "› ")).toHaveLength(2)
    reader.close()
  })
})
