/**
 * @jest-environment node
 */
import {
  runCommand,
  bypassRequested,
  runFlagsToOverrides,
  resolveOutputFormat,
  mergePrompt,
  runTimeoutMs,
  MAX_STDIN_BYTES,
} from "./run-command"
import { parseArgv } from "./args"
import type { OutputSink } from "./output"
import { DEFAULT_RESOLVED_CONFIG, type ResolvedConfig } from "../config/schema"
import { DEFAULT_BUILTIN_TOOLS } from "@cognia/agent-config-types"
import {
  HEADLESS_SANDBOX_NOTICE,
  processSandboxPlatformReason,
} from "../runtime/sandbox/platform-guidance"

function sink() {
  const stdout: string[] = []
  const stderr: string[] = []
  const jsonl: unknown[] = []
  const out: OutputSink = {
    write: (t) => stdout.push(t),
    error: (t) => stderr.push(t),
    json: (o) => jsonl.push(o),
  }
  return { out, stdout, stderr, jsonl, text: () => stdout.join("") }
}

function cfg(): ResolvedConfig {
  return {
    ...DEFAULT_RESOLVED_CONFIG,
    builtinTools: { ...DEFAULT_BUILTIN_TOOLS },
    providers: {},
    cwd: "/work",
  }
}

/** Base deps with stdin neutralized so the real `process.stdin` is never drained
 * (a non-TTY jest stdin would otherwise block the `for await` in defaultReadStdin). */
const noStdin = { readStdin: async () => "" }

describe("CLI engine flags", () => {
  it("fails before starting a run when workspace trust is missing", async () => {
    const s = sink()
    const run = jest.fn()
    const code = await runCommand(parseArgv(["run", "hi", "--require-trusted-workspace"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      ...noStdin,
    })
    expect(run).not.toHaveBeenCalled()
    expect(code).toBe(2)
    expect(s.stderr.join(" ")).toMatch(/trusted workspace/)
  })

  it("stops strict endpoint runs when minimal was disabled", async () => {
    const s = sink()
    const run = jest.fn()
    const code = await runCommand(
      parseArgv([
        "run",
        "hi",
        "--engine",
        "ai-sdk",
        "--engine-mode",
        "minimal",
        "--expect-endpoint",
        "provider-default",
      ]),
      {
        out: s.out,
        loadConfig: () => ({
          ...cfg(),
          engine: "ai-sdk",
          engineMode: "minimal",
          aiSdkRuntime: { minimalDisabled: true },
        }),
        run,
        ...noStdin,
      }
    )
    expect(run).not.toHaveBeenCalled()
    expect(code).toBe(2)
    expect(s.stderr.join(" ")).toMatch(/--engine-mode/)
  })

  it("maps engine and runtime controls", () => {
    expect(
      runFlagsToOverrides(
        parseArgv([
          "run",
          "hi",
          "--engine",
          "ai-sdk",
          "--engine-mode",
          "minimal",
          "--runtime-meter",
          "off",
          "--bash-max-timeout-ms",
          "4000",
        ])
      )
    ).toEqual({
      engine: "ai-sdk",
      engineMode: "minimal",
      aiSdkRuntime: { runtimeMeterEnabled: false, bashMaxTimeoutMs: 4000 },
    })
  })
  it.each([
    ["--engine", "other"],
    ["--engine-mode", "other"],
    ["--engine-mode"],
    ["--runtime-meter", "sometimes"],
    ["--bash-max-timeout-ms", "0"],
  ])("rejects invalid option %s", (...args) => {
    expect(() => runFlagsToOverrides(parseArgv(["run", "hi", ...args]))).toThrow()
  })
})

describe("runFlagsToOverrides", () => {
  it("maps run flags into config overrides", () => {
    const a = parseArgv([
      "run",
      "hi",
      "--model",
      "m",
      "--provider",
      "openai",
      "--allow",
      "write, bash",
      "--backend",
      "claude-code",
    ])
    expect(runFlagsToOverrides(a)).toEqual({
      model: "m",
      provider: "openai",
      allowedTools: ["write", "bash"],
      agentBackend: "claude-code",
    })
  })

  it("carries --provider-account, the stored account this run uses", () => {
    const args = parseArgv(["run", "hi", "--provider", "openai", "--provider-account", "work"])
    expect(runFlagsToOverrides(args)).toMatchObject({ provider: "openai", providerAccount: "work" })
  })

  it("carries --protocol so a custom endpoint's wire dialect is selectable", () => {
    // Base URL and key were already overridable per run; the dialect they are
    // spoken in was not, so an Anthropic-format gateway needed a config-file
    // edit. `resolveConfig` binds this onto the active provider and rejects an
    // unknown value.
    const args = parseArgv(["run", "hi", "--provider", "openrouter", "--protocol", "anthropic"])
    expect(runFlagsToOverrides(args)).toEqual({
      provider: "openrouter",
      protocol: "anthropic",
    })
  })

  it("maps --bypass (and its Claude Code alias) onto the bypassPermissions mode", () => {
    for (const flag of ["--bypass", "--dangerously-skip-permissions"]) {
      expect(runFlagsToOverrides(parseArgv(["chat", flag]))).toEqual({
        permissionMode: "bypassPermissions",
      })
      expect(bypassRequested(parseArgv(["chat", flag]))).toBe(true)
    }
    // Absent by default — the override layer must not arm the mode on its own.
    expect(runFlagsToOverrides(parseArgv(["chat"]))).not.toHaveProperty("permissionMode")
    expect(bypassRequested(parseArgv(["chat"]))).toBe(false)
  })

  it("keeps --bypass a boolean, so it never swallows the next token", () => {
    const a = parseArgv(["run", "hi", "--bypass", "--model", "m"])
    expect(runFlagsToOverrides(a)).toMatchObject({
      permissionMode: "bypassPermissions",
      model: "m",
    })
  })

  it("maps --plugin-tools to pluginTools:true (the in-tree plugin tool gate)", () => {
    expect(runFlagsToOverrides(parseArgv(["chat", "--plugin-tools"]))).toEqual({
      pluginTools: true,
    })
  })

  it("carries --max-turns as the launch's one turn limit, not as a stored step cap", () => {
    expect(runFlagsToOverrides(parseArgv(["run", "hi", "--max-turns", "8"]))).toEqual({
      maxTurns: 8,
    })
    expect(runFlagsToOverrides(parseArgv(["run", "hi"]))).toEqual({})
  })

  it.each(["0", "-1", "2.5", "abc", "", undefined])("refuses --max-turns %j", (value) => {
    const argv = ["run", "hi", value === undefined ? "--max-turns" : `--max-turns=${value}`]
    expect(() => runFlagsToOverrides(parseArgv(argv))).toThrow(/--max-turns needs/)
  })

  it("refuses a flag without its value instead of running on a default", () => {
    expect(() => runFlagsToOverrides(parseArgv(["run", "hi", "--cwd", "--model"]))).toThrow(
      "--model, --cwd needs a value"
    )
  })

  it("maps --dev-plugins to devPlugins + pluginTools (dev implies the runtime)", () => {
    expect(runFlagsToOverrides(parseArgv(["chat", "--dev-plugins"]))).toEqual({
      devPlugins: true,
      pluginTools: true,
    })
  })

  it("maps --dev-plugins-dir to a dir + enables dev plugins", () => {
    expect(runFlagsToOverrides(parseArgv(["chat", "--dev-plugins-dir", "./plugins"]))).toEqual({
      devPluginsDir: "./plugins",
      devPlugins: true,
      pluginTools: true,
    })
  })
})

describe("runTimeoutMs", () => {
  it.each([
    ["400", 400],
    ["4s", 4000],
    ["500ms", 500],
    ["2m", 120_000],
  ])("reads %s, a bare number being milliseconds", (value, expected) => {
    expect(runTimeoutMs(parseArgv(["run", "hi", "--timeout", value]))).toBe(expected)
  })
  it("is unset without the flag", () => {
    expect(runTimeoutMs(parseArgv(["run", "hi"]))).toBeUndefined()
  })
  it.each(["0", "0.2", "-5", "soon", "4 days", "", "600h", undefined])(
    "refuses %j instead of running without a limit",
    (value) => {
      const argv = ["run", "hi", value === undefined ? "--timeout" : `--timeout=${value}`]
      expect(() => runTimeoutMs(parseArgv(argv))).toThrow(/--timeout/)
    }
  )
})

describe("resolveOutputFormat", () => {
  it("defaults to text", () => {
    expect(resolveOutputFormat(parseArgv(["run", "hi"]))).toBe("text")
  })
  it("maps --json to stream-json (back-compat)", () => {
    expect(resolveOutputFormat(parseArgv(["run", "hi", "--json"]))).toBe("stream-json")
  })
  it("honors --output-format", () => {
    expect(resolveOutputFormat(parseArgv(["run", "hi", "--output-format", "json"]))).toBe("json")
    expect(resolveOutputFormat(parseArgv(["run", "hi", "--output-format", "stream-json"]))).toBe(
      "stream-json"
    )
  })
  it("throws on an invalid format", () => {
    expect(() => resolveOutputFormat(parseArgv(["run", "hi", "--output-format", "yaml"]))).toThrow(
      /invalid --output-format/
    )
  })
})

describe("mergePrompt", () => {
  it("uses the arg prompt alone when no stdin", () => {
    expect(mergePrompt("fix bug", "")).toBe("fix bug")
  })
  it("uses stdin alone when no arg prompt", () => {
    expect(mergePrompt("", "piped context")).toBe("piped context")
  })
  it("appends stdin to the arg prompt as context", () => {
    expect(mergePrompt("summarize", "long text")).toBe("summarize\n\nlong text")
  })
})

describe("runCommand", () => {
  it("preserves capture receipts in JSON and the real no-session flag at dispatch", async () => {
    const output = sink()
    const workspaceCapture = { available: false as const, reason: "persistence-disabled" as const }
    const run = jest.fn(async () => ({ sessionId: "s1", text: "done", workspaceCapture }))
    expect(
      await runCommand(parseArgv(["run", "hello", "--no-session", "--output-format", "json"]), {
        ...noStdin,
        out: output.out,
        loadConfig: () => cfg(),
        run,
      })
    ).toBe(0)
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ prompt: "hello", persist: false }))
    expect(output.jsonl).toEqual([expect.objectContaining({ workspaceCapture })])
  })

  it("keeps failed-turn captures reviewable and prints a bounded text review command", async () => {
    const workspaceCapture = {
      available: true as const,
      taskId: "task",
      runId: "retained-run",
      workspaceRoot: "/repo",
    }
    const failed = sink()
    const error = Object.assign(new Error("provider stopped"), { workspaceCapture })
    expect(
      await runCommand(parseArgv(["run", "hello", "--output-format", "json"]), {
        ...noStdin,
        out: failed.out,
        loadConfig: () => cfg(),
        run: async () => {
          throw error
        },
      })
    ).toBe(1)
    expect(failed.jsonl).toEqual([expect.objectContaining({ is_error: true, workspaceCapture })])
    const successful = sink()
    expect(
      await runCommand(parseArgv(["run", "hello"]), {
        ...noStdin,
        out: successful.out,
        loadConfig: () => cfg(),
        run: async () => ({ sessionId: "s1", text: "done", workspaceCapture }),
      })
    ).toBe(0)
    expect(successful.text()).toBe("done\n")
    expect(successful.stderr.join("")).toContain("worker diff --run-id 'retained-run'")
  })
  it("exposes an unconfirmed capture recovery command without advertising diff or undo", async () => {
    const output = sink()
    const workspaceCapture = {
      available: false as const,
      reason: "capture-failed" as const,
      taskId: "task",
      runId: "quarantined-run",
      workspaceRoot: "/repo",
    }
    await runCommand(parseArgv(["run", "hello"]), {
      ...noStdin,
      out: output.out,
      loadConfig: () => cfg(),
      run: async () => ({ sessionId: "s1", text: "done", workspaceCapture }),
    })
    expect(output.stderr.join("")).toContain("stop the original executor")
    expect(output.stderr.join("")).toContain(
      "worker settle --run-id 'quarantined-run' --executor-stopped"
    )
    expect(output.stderr.join("")).toContain("/repo")
    expect(output.stderr.join("")).not.toContain("worker diff")
    expect(output.stderr.join("")).not.toContain("worker undo")
  })
  it("errors with exit 2 when no prompt is given", async () => {
    const s = sink()
    const code = await runCommand(parseArgv(["run"]), {
      out: s.out,
      loadConfig: () => cfg(),
      ...noStdin,
    })
    expect(code).toBe(2)
    expect(s.stderr.join("")).toMatch(/prompt is required/)
  })

  it("routes library logs off stdout, and keeps them off after the result", async () => {
    const s = sink()
    const restore = jest.fn()
    const configureLogging = jest.fn(() => restore)
    const run = jest.fn(async () => {
      expect(configureLogging).toHaveBeenCalledTimes(1)
      return { sessionId: "s1", text: "done" }
    })
    const code = await runCommand(parseArgv(["run", "do it", "--yes", "--verbose"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      configureLogging,
      ...noStdin,
    })
    expect(code).toBe(0)
    expect(configureLogging).toHaveBeenCalledWith({ surface: "headless", verbose: true })

    // Quiet by default.
    const failing = jest.fn().mockRejectedValue(new Error("provider down"))
    await runCommand(parseArgv(["run", "do it"]), {
      out: sink().out,
      loadConfig: () => cfg(),
      run: failing,
      configureLogging,
      ...noStdin,
    })
    expect(configureLogging).toHaveBeenLastCalledWith({ surface: "headless", verbose: false })
    // A plugin that finishes activating after the result would log on stdout.
    expect(restore).not.toHaveBeenCalled()
  })

  it("runs a turn and prints the reply text (non-json)", async () => {
    const s = sink()
    const run = jest.fn().mockResolvedValue({ sessionId: "s1", text: "done" })
    const code = await runCommand(parseArgv(["run", "do it", "--yes"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      ...noStdin,
    })
    expect(code).toBe(0)
    expect(s.text()).toBe("done\n")
    // gate passed to run approves everything (yes flag)
    const passed = run.mock.calls[0][0]
    expect(typeof passed.gate).toBe("function")
  })

  it("streams text-delta events and skips the final reprint", async () => {
    const s = sink()
    const run = jest.fn().mockImplementation(async (p) => {
      p.onEvent({ type: "text-delta", delta: "hel" })
      p.onEvent({ type: "text-delta", delta: "lo" })
      return { sessionId: "s1", text: "hello" }
    })
    await runCommand(parseArgv(["run", "hi"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      ...noStdin,
    })
    expect(s.text()).toBe("hello\n") // streamed "hel"+"lo" then newline, no double print
  })

  it("emits only actual resolved engine and endpoint facts for the benchmark", async () => {
    const s = sink()
    const observed = {
      engine: "ai-sdk",
      engineMode: "minimal",
      provider: "openai",
      model: "actual",
      endpoint: "provider-default",
      pruneCount: 2,
      costUsd: null,
    }
    const run = jest.fn().mockImplementation(async (p) => {
      await p.gate({ toolName: "read", input: {} })
      return { sessionId: "s", text: "ok", observed }
    })
    const code = await runCommand(
      parseArgv(["run", "hi", "--expect-endpoint", "provider-default", "--output-format", "json"]),
      { out: s.out, loadConfig: () => cfg(), run, ...noStdin }
    )
    expect(code).toBe(0)
    expect(run.mock.calls[0][0].expectedEndpoint).toBe("provider-default")
    expect(s.jsonl[0]).toMatchObject({ ...observed, permissionRequests: 1, interventions: 0 })
  })

  it("emits JSONL events + a final result with --json", async () => {
    const s = sink()
    const run = jest.fn().mockImplementation(async (p) => {
      p.onEvent({ type: "text-delta", delta: "x" })
      return { sessionId: "s1", text: "x", usage: { totalTokens: 1 }, sdkSessionId: "k" }
    })
    const code = await runCommand(parseArgv(["run", "hi", "--json"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      ...noStdin,
    })
    expect(code).toBe(0)
    expect(s.jsonl[0]).toEqual({ type: "text-delta", delta: "x" })
    expect(s.jsonl[1]).toMatchObject({ type: "result", sessionId: "s1", text: "x" })
    expect(s.stdout).toHaveLength(0) // no raw text writes in json mode
  })

  it("emits ONLY the final result object with --output-format json (no event lines)", async () => {
    const s = sink()
    const run = jest.fn().mockImplementation(async (p) => {
      p.onEvent({ type: "text-delta", delta: "x" })
      return { sessionId: "s1", text: "buffered", usage: { totalTokens: 2 } }
    })
    const code = await runCommand(parseArgv(["run", "hi", "--output-format", "json"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      ...noStdin,
    })
    expect(code).toBe(0)
    expect(s.jsonl).toHaveLength(1)
    expect(s.jsonl[0]).toMatchObject({ type: "result", text: "buffered" })
    expect(s.stdout).toHaveLength(0)
  })

  it("returns exit 2 on an invalid --output-format", async () => {
    const s = sink()
    const code = await runCommand(parseArgv(["run", "hi", "--output-format", "xml"]), {
      out: s.out,
      loadConfig: () => cfg(),
      ...noStdin,
    })
    expect(code).toBe(2)
    expect(s.stderr.join("")).toMatch(/invalid --output-format/)
  })

  it("reads a piped prompt from stdin when no positional prompt is given", async () => {
    const s = sink()
    const run = jest.fn().mockResolvedValue({ sessionId: "s1", text: "ok" })
    const code = await runCommand(parseArgv(["run"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      readStdin: async () => "do the thing",
    })
    expect(code).toBe(0)
    expect(run.mock.calls[0][0].prompt).toBe("do the thing")
  })

  it("merges the positional prompt with piped stdin context", async () => {
    const s = sink()
    const run = jest.fn().mockResolvedValue({ sessionId: "s1", text: "ok" })
    await runCommand(parseArgv(["run", "summarize"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      readStdin: async () => "FILE BODY",
    })
    expect(run.mock.calls[0][0].prompt).toBe("summarize\n\nFILE BODY")
  })

  it("honors a promptOverride from the -p shorthand", async () => {
    const s = sink()
    const run = jest.fn().mockResolvedValue({ sessionId: "s1", text: "ok" })
    await runCommand(parseArgv(["-p"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      promptOverride: "shorthand prompt",
      readStdin: async () => "",
    })
    expect(run.mock.calls[0][0].prompt).toBe("shorthand prompt")
  })

  it("returns exit 2 when stdin reading fails (oversized input)", async () => {
    const s = sink()
    const code = await runCommand(parseArgv(["run"]), {
      out: s.out,
      loadConfig: () => cfg(),
      readStdin: async () => {
        throw new Error(`piped input exceeds ${MAX_STDIN_BYTES} bytes`)
      },
    })
    expect(code).toBe(2)
    expect(s.stderr.join("")).toMatch(/exceeds/)
  })

  it("keeps words after -- as they were typed", async () => {
    const s = sink()
    const run = jest.fn().mockResolvedValue({ sessionId: "s1", text: "x" })
    const deps = { out: s.out, loadConfig: () => cfg(), run, ...noStdin }
    await runCommand(parseArgv(["run", "--", "--hello  there", "-x"]), deps)
    await runCommand(parseArgv(["run", "say", "--", "--hello"]), deps)
    // `-p -- config`: how to ask about a word that is also a command.
    await runCommand(parseArgv(["-p", "--", "config"]), { ...deps, promptOverride: "" })
    expect(run.mock.calls.map(([params]) => params.prompt)).toEqual([
      "--hello  there -x",
      "say --hello",
      "config",
    ])
  })

  describe("--handoff", () => {
    const turn = () => jest.fn().mockResolvedValue({ sessionId: "s_run", text: "done" })

    it("delivers after the answer, and says so beside it", async () => {
      const s = sink()
      const pushHandoff = jest.fn().mockResolvedValue({ ok: true, sessionId: "desk" })
      const code = await runCommand(parseArgv(["run", "do it", "--yes", "--handoff"]), {
        out: s.out,
        loadConfig: () => cfg(),
        run: turn(),
        pushHandoff,
        ...noStdin,
      })
      expect(code).toBe(0)
      expect(pushHandoff).toHaveBeenCalledWith("s_run", "do it")
      expect(s.text()).toBe("done\n")
      expect(s.stderr.join("")).toContain("Handed off session desk")
    })

    it.each(["json", "stream-json"])("puts the receipt in the one %s result", async (format) => {
      const s = sink()
      const code = await runCommand(
        parseArgv(["run", "do it", "--handoff", "--output-format", format]),
        {
          out: s.out,
          loadConfig: () => cfg(),
          run: turn(),
          pushHandoff: async () => ({ ok: true, sessionId: "desk" }),
          ...noStdin,
        }
      )
      expect(code).toBe(0)
      expect(s.stdout).toEqual([])
      expect(s.jsonl).toEqual([
        expect.objectContaining({
          type: "result",
          is_error: false,
          text: "done",
          handoff: { ok: true, sessionId: "desk" },
        }),
      ])
    })

    it("tells a failed delivery apart from a failed turn, with the way to repeat it", async () => {
      const s = sink()
      const code = await runCommand(
        parseArgv(["run", "do it", "--handoff", "--output-format", "json"]),
        {
          out: s.out,
          loadConfig: () => cfg(),
          run: turn(),
          pushHandoff: async () => ({ ok: false, error: "no running Cognia desktop found" }),
          ...noStdin,
        }
      )
      expect(code).toBe(3)
      expect(s.jsonl).toEqual([
        expect.objectContaining({
          is_error: false,
          text: "done",
          handoff: {
            ok: false,
            error: "no running Cognia desktop found",
            retry: "cognia-agent handoff s_run",
          },
        }),
      ])
    })

    it("refuses --no-session before the model runs", async () => {
      const s = sink()
      const run = turn()
      const code = await runCommand(parseArgv(["run", "do it", "--handoff", "--no-session"]), {
        out: s.out,
        loadConfig: () => cfg(),
        run,
        ...noStdin,
      })
      expect(code).toBe(2)
      expect(run).not.toHaveBeenCalled()
      expect(s.stderr.join("")).toContain("--no-session")
    })
  })

  describe.each(["json", "stream-json"])("failures before the turn with %s", (format) => {
    const machine = ["--output-format", format]
    it.each([
      ["no prompt", ["run", ...machine]],
      ["a bad engine", ["run", "hi", "--engine", "nope", ...machine]],
      ["a bad timeout", ["run", "hi", "--timeout", "never", ...machine]],
      ["exclusive flags", ["run", "hi", "--handoff", "--no-session", ...machine]],
    ])("ends the stream with one usage_error result: %s", async (_name, argv) => {
      const s = sink()
      const run = jest.fn()
      const readStdin = jest.fn(async () => "")
      expect(
        await runCommand(parseArgv(argv), { out: s.out, loadConfig: () => cfg(), run, readStdin })
      ).toBe(2)
      expect(run).not.toHaveBeenCalled()
      expect(s.stdout).toEqual([])
      expect(s.jsonl).toEqual([
        { type: "result", is_error: true, subtype: "usage_error", error: expect.any(String) },
      ])
    })

    it("does not wait for stdin when a flag is already wrong", async () => {
      const readStdin = jest.fn(async () => "")
      await runCommand(parseArgv(["run", "--engine", "nope", ...machine]), {
        out: sink().out,
        loadConfig: () => cfg(),
        run: jest.fn(),
        readStdin,
      })
      expect(readStdin).not.toHaveBeenCalled()
    })
  })

  it.each([
    ["usage_error", 2],
    ["cancelled", 130],
    ["interrupted", 143],
    ["timeout", 1],
    ["provider_error", 1],
  ])("exits for a turn that ended as %s with %i", async (code, exit) => {
    const run = jest.fn().mockRejectedValue(Object.assign(new Error("x"), { name: code }))
    expect(
      await runCommand(parseArgv(["run", "hi"]), {
        out: sink().out,
        loadConfig: () => cfg(),
        run,
        ...noStdin,
      })
    ).toBe(exit)
    expect(run.mock.calls[0][0].handleSignals).toBe(true)
  })

  it("does not push a handoff without --handoff", async () => {
    const s = sink()
    const pushHandoff = jest.fn()
    await runCommand(parseArgv(["run", "do it"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run: jest.fn().mockResolvedValue({ sessionId: "s1", text: "x" }),
      pushHandoff,
      ...noStdin,
    })
    expect(pushHandoff).not.toHaveBeenCalled()
  })

  it("returns exit 1 and reports when the turn throws", async () => {
    const s = sink()
    const run = jest.fn().mockRejectedValue(new Error("boom"))
    const code = await runCommand(parseArgv(["run", "hi"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      ...noStdin,
    })
    expect(code).toBe(1)
    expect(s.stderr.join("")).toMatch(/run failed: boom/)
    expect(s.jsonl).toHaveLength(0) // text mode keeps stdout for the reply only
  })

  it("reports skipped and failed attachments in text stderr and json output (F03)", async () => {
    const skippedSummary = {
      imageCount: 0,
      documentCount: 0,
      injectedFiles: [],
      ocr: [],
      failed: [],
      skipped: ["clip.mp4", "voice.mp3"],
    }
    const textSink = sink()
    const run = jest.fn(async (opts) => {
      opts.onAttachments?.(skippedSummary)
      return { sessionId: "s1", text: "ok" }
    })
    expect(
      await runCommand(parseArgv(["run", "analyze @clip.mp4 @voice.mp3"]), {
        out: textSink.out,
        loadConfig: () => cfg(),
        run,
        ...noStdin,
      })
    ).toBe(0)
    expect(textSink.stderr.join("")).toContain("clip.mp4")
    expect(textSink.stderr.join("")).toContain("voice.mp3")

    const jsonSink = sink()
    expect(
      await runCommand(parseArgv(["run", "analyze @clip.mp4", "--output-format", "json"]), {
        out: jsonSink.out,
        loadConfig: () => cfg(),
        run,
        ...noStdin,
      })
    ).toBe(0)
    expect(jsonSink.jsonl[0]).toMatchObject({
      type: "result",
      attachments: { skipped: ["clip.mp4", "voice.mp3"] },
    })

    // OCR-only degradation surfaces in JSON output; error path preserves attachment notices too.
    const ocrSink = sink()
    const runOcr = jest.fn(async (opts) => {
      opts.onAttachments?.({
        imageCount: 0,
        documentCount: 0,
        injectedFiles: ["scan.pdf"],
        ocr: ["scan.pdf"],
        failed: [],
        skipped: [],
      })
      return { sessionId: "s2", text: "ok" }
    })
    expect(
      await runCommand(parseArgv(["run", "read @scan.pdf", "--output-format", "json"]), {
        out: ocrSink.out,
        loadConfig: () => cfg(),
        run: runOcr,
        ...noStdin,
      })
    ).toBe(0)
    expect(ocrSink.jsonl[0]).toMatchObject({
      type: "result",
      attachments: { ocr: ["scan.pdf"] },
    })

    const errSink = sink()
    const runFail = jest.fn(async (opts) => {
      opts.onAttachments?.(skippedSummary)
      throw new Error("boom")
    })
    expect(
      await runCommand(parseArgv(["run", "analyze @clip.mp4", "--output-format", "json"]), {
        out: errSink.out,
        loadConfig: () => cfg(),
        run: runFail,
        ...noStdin,
      })
    ).toBe(1)
    expect(errSink.jsonl[0]).toMatchObject({
      type: "result",
      is_error: true,
      attachments: { skipped: ["clip.mp4", "voice.mp3"] },
    })
  })

  describe("a tool refused because the platform has no sandbox", () => {
    const refusal = {
      type: "tool-result",
      toolName: "git_status",
      isError: true,
      result: [{ type: "text", text: processSandboxPlatformReason("win32") }],
    }
    const runWith = async (argv: string[], events: unknown[], fails = false) => {
      const s = sink()
      await runCommand(parseArgv(["run", "status", ...argv]), {
        out: s.out,
        loadConfig: () => cfg(),
        run: jest.fn(async (opts) => {
          for (const event of events) opts.onEvent?.(event as never)
          if (fails) throw new Error("boom")
          return { sessionId: "s1", text: "ok" }
        }),
        ...noStdin,
      })
      return s
    }
    const line = `sandbox: ${HEADLESS_SANDBOX_NOTICE}`

    it("tells the user once on stderr, after the answer or the failure", async () => {
      const s = await runWith([], [refusal, refusal])
      expect(s.stderr.filter((text) => text === line)).toHaveLength(1)
      expect(s.text()).toBe("ok\n")
      expect((await runWith([], [refusal], true)).stderr).toContain(line)
    })

    it("says nothing for another failure, a successful tool, or a machine-readable run", async () => {
      const other = { ...refusal, result: "fatal: not a git repository" }
      expect((await runWith([], [other, { ...refusal, isError: false }])).stderr).not.toContain(
        line
      )
      expect((await runWith(["--json"], [refusal])).stderr).not.toContain(line)
    })
  })

  it("terminates the JSONL stream with an error result when the turn throws", async () => {
    // A failing run used to write NOTHING to stdout in json/stream-json mode —
    // the reason went to stderr as prose — so a consumer could not tell a
    // provider 404 from a turn that produced no reply.
    const s = sink()
    const failure = Object.assign(new Error("HTTP 404: model not found"), {
      name: "session_error",
    })
    const code = await runCommand(parseArgv(["run", "hi", "--output-format", "stream-json"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run: jest.fn().mockRejectedValue(failure),
      ...noStdin,
    })
    expect(code).toBe(1)
    expect(s.jsonl).toEqual([
      {
        type: "result",
        is_error: true,
        subtype: "session_error",
        error: "HTTP 404: model not found",
      },
    ])
    expect(s.stderr.join("")).toMatch(/run failed: HTTP 404: model not found/)
  })

  it("falls back to error_during_execution when the failure carries no code", async () => {
    const s = sink()
    const code = await runCommand(parseArgv(["run", "hi", "--output-format", "json"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run: jest.fn().mockRejectedValue(new Error("boom")),
      ...noStdin,
    })
    expect(code).toBe(1)
    expect(s.jsonl[0]).toMatchObject({ is_error: true, subtype: "error_during_execution" })
  })

  it("refuses a --cwd that is not a directory before anything starts", async () => {
    const run = jest.fn().mockResolvedValue({ sessionId: "s1", text: "done" })
    const at = async (cwd: string) => {
      const s = sink()
      const code = await runCommand(
        parseArgv(["run", "hi", "--cwd", cwd, "--output-format", "json"]),
        { out: s.out, loadConfig: (flags) => ({ ...cfg(), cwd: flags!.cwd! }), run, ...noStdin }
      )
      return { code, last: s.jsonl.at(-1) }
    }
    const refused = {
      code: 2,
      last: expect.objectContaining({
        is_error: true,
        subtype: "usage_error",
        error: expect.stringContaining("--cwd is not a directory"),
      }),
    }
    expect(await at(`${__dirname}/no-such-dir`)).toEqual(refused)
    expect(await at(__filename)).toEqual(refused)
    expect(run).not.toHaveBeenCalled()
    expect((await at(__dirname)).code).toBe(0)
  })

  it("returns exit 2 on a config load error", async () => {
    const s = sink()
    const code = await runCommand(parseArgv(["run", "hi"]), {
      out: s.out,
      loadConfig: () => {
        throw new Error("bad config")
      },
      ...noStdin,
    })
    expect(code).toBe(2)
    expect(s.stderr.join("")).toMatch(/config error: bad config/)
  })
})
