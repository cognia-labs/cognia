/** @jest-environment node */
import type { AgentFileHost, AgentProcessHost } from "@cognia/agent-contracts/host"
import type {
  ExternalAgentConfig,
  ExternalAgentEvent,
} from "@cognia/agent-contracts/external-agent"
import { ContinueAdapter } from "./client"

function setup(autoExit = true) {
  let raw: Parameters<AgentProcessHost["onStdoutRaw"]>[0] = () => {},
    exit: Parameters<AgentProcessHost["onExit"]>[0] = () => {}
  const off = jest.fn(),
    disk = new Map<string, string>()
  const fileHost = {
    available: true,
    isWithinRoot: (p: string, r: string) => p.startsWith(r + "/"),
    readText: jest.fn(async (p: string) => {
      const value = disk.get(p)
      if (value === undefined) throw new Error("missing")
      return value
    }),
    writeText: jest.fn(async (p: string, v: string) => {
      disk.set(p, v)
    }),
    delete: jest.fn(async (p: string) => {
      disk.delete(p)
    }),
  } as unknown as AgentFileHost
  const processHost: AgentProcessHost = {
    available: true,
    commandExists: async () => true,
    onStdoutLine: async () => off,
    onStdoutRaw: async (cb) => {
      raw = cb
      return off
    },
    onStderr: async () => off,
    onExit: async (cb) => {
      exit = cb
      return off
    },
    send: async () => {},
    kill: jest.fn(async () => {}),
    spawn: jest.fn(async (spec) => {
      if (autoExit) {
        raw({
          processId: spec.id,
          data: btoa(
            JSON.stringify({ response: "answer", status: "success", toolCalls: ["model-data"] })
          ),
        })
        exit({ processId: spec.id, code: 0 })
      }
      return spec.id
    }),
  }
  const gate = jest.fn(() => true)
  const adapter = new ContinueAdapter({
    processHost,
    fileHost,
    outboundGate: gate,
    redactDiagnostic: (s) => s,
  })
  const config = {
    id: "cn",
    protocol: "continue-cli",
    transport: "stdio",
    process: { command: "cn", cwd: "/workspace" },
  } as ExternalAgentConfig
  return { adapter, processHost, fileHost, disk, off, gate, config }
}
async function collect(source: AsyncIterable<ExternalAgentEvent>) {
  const events: ExternalAgentEvent[] = []
  for await (const e of source) events.push(e)
  return events
}
const message = {
  id: "user",
  timestamp: new Date(),
  role: "user" as const,
  content: [{ type: "text" as const, text: "hello" }],
}

describe("Continue headless lifecycle", () => {
  it("uses readonly default, subscribes before spawn, and replays only its bound history", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    const events = await collect(s.adapter.prompt(session.id, message))
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
    expect(events.some((e) => e.type === "tool_use_start")).toBe(false)
    const spawn = jest.mocked(s.processHost.spawn)
    const writeText = jest.mocked(s.fileHost.writeText)
    const promptWrites = writeText.mock.calls.filter(([p]) => p.endsWith(".prompt.md"))
    expect(promptWrites).toHaveLength(1)
    expect(promptWrites[0][1]).toContain("hello")
    expect(spawn.mock.calls[0][0].args).toEqual(
      expect.arrayContaining([
        "-p",
        "--format",
        "json",
        "--readonly",
        "--prompt",
        promptWrites[0][0],
      ])
    )
    expect(spawn.mock.calls[0][0].args?.join(" ")).not.toContain("hello")
    expect(s.disk.has(promptWrites[0][0])).toBe(false)
    expect(s.off).toHaveBeenCalledTimes(3)
    await s.adapter.closeSession(session.id)
    await s.adapter.resumeSession(session.id)
    await collect(s.adapter.prompt(session.id, message))
    const allPromptWrites = writeText.mock.calls.filter(([p]) => p.endsWith(".prompt.md"))
    expect(allPromptWrites).toHaveLength(2)
    expect(allPromptWrites[1][1]).toContain("Prior conversation")
    expect(spawn.mock.calls[1][0].args?.join(" ")).not.toContain("Prior conversation")
    expect(spawn.mock.calls[1][0].args).not.toContain("--resume")
    await s.adapter.disconnect()
  })

  it("keeps argv bounded and free of user/file contents even for multi-MiB prompts (#3, #4)", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    const secretPayload = `SYNTHETIC_SECRET_${"x".repeat(2 * 1024 * 1024)}`
    const largeMessage = {
      id: "large",
      timestamp: new Date(),
      role: "user" as const,
      content: [{ type: "text" as const, text: secretPayload }],
    }
    const events = await collect(s.adapter.prompt(session.id, largeMessage))
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
    const args = jest.mocked(s.processHost.spawn).mock.calls[0][0].args ?? []
    expect(args.join(" ").length).toBeLessThan(512)
    expect(args.join(" ")).not.toContain("SYNTHETIC_SECRET_")
    const promptWrite = jest
      .mocked(s.fileHost.writeText)
      .mock.calls.find(([p]) => p.endsWith(".prompt.md"))
    expect(promptWrite?.[1]).toContain("SYNTHETIC_SECRET_")
    expect(s.disk.has(promptWrite![0])).toBe(false)
    await s.adapter.disconnect()
  })
  it("cancels even when a killed host process never emits exit", async () => {
    const s = setup(false)
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    const turn = s.adapter.prompt(session.id, message)[Symbol.asyncIterator]()
    expect((await turn.next()).value).toMatchObject({ type: "message_start" })
    const pending = turn.next()
    await s.adapter.cancel(session.id)
    expect((await pending).value).toMatchObject({
      type: "done",
      success: false,
      stopReason: "cancelled",
    })
    await turn.return?.()
    expect(s.processHost.kill).toHaveBeenCalled()
    await s.adapter.disconnect()
  })
  it("blocks PII and unsupported authority before spawn", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    s.gate.mockReturnValue(false)
    await expect(collect(s.adapter.prompt(session.id, message))).rejects.toThrow(/PII/)
    expect(s.processHost.spawn).not.toHaveBeenCalled()
    s.gate.mockReturnValue(true)
    await expect(
      collect(s.adapter.prompt(session.id, message, { allowedTools: ["shell"] }))
    ).rejects.toThrow(/allowlists/)
    await s.adapter.disconnect()
  })

  it("honors a new per-turn workingDirectory on a reused session (A10)", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession({ cwd: "/worktree-a" })
    await collect(s.adapter.prompt(session.id, message))
    await collect(s.adapter.prompt(session.id, message, { workingDirectory: "/worktree-b" }))
    const spawn = s.processHost.spawn as jest.Mock
    expect(spawn.mock.calls[0][0].cwd).toBe("/worktree-a")
    expect(spawn.mock.calls[1][0].cwd).toBe("/worktree-b")
    await s.adapter.disconnect()
  })
})

describe("Continue file context", () => {
  it("reads a file by its Windows path, and a relative one below the workspace", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession({ cwd: "C:\\work" })
    s.disk.set("C:\\work/src\\a.ts", "absolute text")
    s.disk.set("C:\\work/b.ts", "relative text")
    const events = await collect(
      s.adapter.prompt(session.id, message, {
        files: [{ path: "C:\\work/src\\a.ts" }, { path: "b.ts" }],
      })
    )
    expect(events.at(-1)).toMatchObject({ type: "done", success: true })
    const prompt = jest
      .mocked(s.fileHost.writeText)
      .mock.calls.find(([path]) => path.endsWith(".prompt.md"))![1]
    expect(prompt).toContain("absolute text")
    expect(prompt).toContain("relative text")
    await s.adapter.disconnect()
  })
})

describe("Continue turn ownership", () => {
  const terminals = (events: ExternalAgentEvent[]) =>
    events.filter((event) => event.type === "done" || event.type === "session_end")
  const promptWrites = (s: ReturnType<typeof setup>) =>
    jest
      .mocked(s.fileHost.writeText)
      .mock.calls.filter(([path]) => path.endsWith(".prompt.md"))
      .map(([, text]) => text)
  const withFile = {
    ...message,
    content: [...message.content, { type: "file" as const, path: "notes.md" }],
  }

  it.each([
    ["reads a file", "readText"],
    ["writes the prompt file", "writeText"],
    ["resolves the launch environment", "environment"],
  ])("starts no process for a turn cancelled while it %s", async (_name, step) => {
    const s = setup()
    let reached!: () => void, release!: () => void
    const atStep = new Promise<void>((resolve) => (reached = resolve))
    const held = new Promise<void>((resolve) => (release = resolve))
    const wait = async () => {
      reached()
      await held
    }
    const adapter = new ContinueAdapter({
      processHost: s.processHost,
      fileHost: s.fileHost,
      outboundGate: () => true,
      redactDiagnostic: (text) => text,
      resolveLaunchEnvironment: async (_config, env) => {
        if (step === "environment") await wait()
        return env
      },
    })
    await adapter.connect(s.config)
    const session = await adapter.createSession()
    s.disk.set("/workspace/notes.md", "notes")
    const { readText, writeText } = s.fileHost
    if (step === "readText")
      s.fileHost.readText = async (...args) => {
        await wait()
        return readText(...args)
      }
    if (step === "writeText")
      s.fileHost.writeText = async (...args) => {
        await wait()
        return writeText(...args)
      }

    const events = collect(adapter.prompt(session.id, withFile))
    await atStep
    await adapter.cancel(session.id)
    release()
    expect(terminals(await events)).toEqual([
      expect.objectContaining({ success: false, stopReason: "cancelled" }),
    ])
    expect(s.processHost.spawn).not.toHaveBeenCalled()
    expect([...s.disk.keys()].filter((path) => path.endsWith(".prompt.md"))).toEqual([])

    // The session is free again.
    s.fileHost.readText = readText
    s.fileHost.writeText = writeText
    expect(terminals(await collect(adapter.prompt(session.id, message)))).toEqual([
      expect.objectContaining({ success: true }),
    ])
    await adapter.disconnect()
  })

  it("starts no process for a turn whose signal was already aborted", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    expect(
      await collect(s.adapter.prompt(session.id, message, { signal: AbortSignal.abort() }))
    ).toEqual([expect.objectContaining({ type: "done", stopReason: "cancelled" })])
    expect(s.processHost.spawn).not.toHaveBeenCalled()
  })

  it("refuses a second turn while the first still reads its files", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const session = await s.adapter.createSession()
    s.disk.set("/workspace/notes.md", "notes")
    const first = collect(s.adapter.prompt(session.id, withFile))
    await expect(collect(s.adapter.prompt(session.id, message))).rejects.toThrow(/in flight/)
    expect(terminals(await first)).toEqual([expect.objectContaining({ success: true })])
    // A turn refused before it started leaves the session usable.
    s.disk.delete("/workspace/notes.md")
    await expect(collect(s.adapter.prompt(session.id, withFile))).rejects.toThrow(/missing/)
    expect(terminals(await collect(s.adapter.prompt(session.id, message)))).toHaveLength(1)
  })

  it("accepts an empty MCP list and refuses one it would have to inject", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const none = {
      mcpServers: [],
      context: { custom: { mcpServers: [], additionalDirectories: [] } },
    }
    const session = await s.adapter.createSession(none)
    expect(terminals(await collect(s.adapter.prompt(session.id, message, none)))).toEqual([
      expect.objectContaining({ success: true }),
    ])
    // Host routing data is not part of the task.
    expect(promptWrites(s)).toEqual(["Current request:\nhello"])
    const servers = [{ name: "x", command: "x", args: [], env: [] }]
    await expect(s.adapter.createSession({ mcpServers: servers })).rejects.toThrow(/MCP/)
    const one = { context: { custom: { mcpServers: servers } } }
    await expect(s.adapter.createSession(one)).rejects.toThrow(/MCP/)
    await expect(collect(s.adapter.prompt(session.id, message, one))).rejects.toThrow(/MCP/)
  })

  it("replays its instructions once per prompt and keeps the context it was created with", async () => {
    const s = setup()
    await s.adapter.connect(s.config)
    const named = (text: string, history?: string) => ({
      systemPrompt: text,
      instructionEnvelope: { hash: text, developerInstructions: text },
      ...(history ? { context: { custom: { conversationHistory: history } } } : {}),
    })
    const session = await s.adapter.createSession(named("RULES", "EARLIER"))
    await collect(s.adapter.prompt(session.id, message, named("RULES", "EARLIER")))
    await collect(s.adapter.prompt(session.id, message, named("CHANGED")))
    await s.adapter.closeSession(session.id)
    await s.adapter.resumeSession(session.id)
    await collect(s.adapter.prompt(session.id, message))
    const count = (text: string, part: string) => text.split(part).length - 1
    expect(
      promptWrites(s).map((text) =>
        ["RULES", "CHANGED", "EARLIER"].map((part) => count(text, part))
      )
    ).toEqual([
      [1, 0, 1],
      [0, 1, 1],
      [0, 1, 1],
    ])
  })
})
