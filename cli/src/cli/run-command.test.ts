/**
 * @jest-environment node
 */
import {
  runCommand,
  bypassRequested,
  runFlagsToOverrides,
  resolveOutputFormat,
  mergePrompt,
  MAX_STDIN_BYTES,
} from "./run-command"
import { parseArgv } from "./args"
import type { OutputSink } from "./output"
import { DEFAULT_RESOLVED_CONFIG, type ResolvedConfig } from "../config/schema"
import { DEFAULT_BUILTIN_TOOLS } from "@cognia/agent-config-types"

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

  it("maps --max-turns onto the ai-sdk step budget (floored, ≥1)", () => {
    expect(runFlagsToOverrides(parseArgv(["run", "hi", "--max-turns", "8"]))).toMatchObject({
      aiSdkMaxSteps: 8,
    })
    // Non-numeric / <1 values are ignored rather than producing a bad budget.
    expect(runFlagsToOverrides(parseArgv(["run", "hi", "--max-turns", "0"]))).not.toHaveProperty(
      "aiSdkMaxSteps"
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

  it("routes library logs off stdout for the run and restores them afterwards", async () => {
    const s = sink()
    const restore = jest.fn()
    const configureLogging = jest.fn(() => restore)
    const run = jest.fn(async () => {
      expect(restore).not.toHaveBeenCalled()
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
    expect(restore).toHaveBeenCalledTimes(1)

    // Quiet by default, and restored even when the turn fails.
    const failing = jest.fn().mockRejectedValue(new Error("provider down"))
    await runCommand(parseArgv(["run", "do it"]), {
      out: sink().out,
      loadConfig: () => cfg(),
      run: failing,
      configureLogging,
      ...noStdin,
    })
    expect(configureLogging).toHaveBeenLastCalledWith({ surface: "headless", verbose: false })
    expect(restore).toHaveBeenCalledTimes(2)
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

  it("forwards --max-turns to the headless turn", async () => {
    const s = sink()
    const run = jest.fn().mockResolvedValue({ sessionId: "s1", text: "x" })
    await runCommand(parseArgv(["run", "hi", "--max-turns", "5"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      ...noStdin,
    })
    expect(run.mock.calls[0][0].maxSteps).toBe(5)
  })

  it("pushes a handoff after the turn when --handoff is set", async () => {
    const s = sink()
    const run = jest.fn().mockResolvedValue({ sessionId: "s_run", text: "done" })
    const pushHandoff = jest.fn().mockResolvedValue(true)
    const code = await runCommand(parseArgv(["run", "do it", "--yes", "--handoff"]), {
      out: s.out,
      loadConfig: () => cfg(),
      run,
      pushHandoff,
      ...noStdin,
    })
    expect(code).toBe(0)
    expect(pushHandoff).toHaveBeenCalledWith("s_run", "do it", { out: s.out })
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
