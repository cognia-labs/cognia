/**
 * `cognia-agent run "<prompt>"` (or `cognia-agent -p "<prompt>"`) — headless
 * one-shot turn.
 *
 * Flags: --model --provider --protocol --cwd --system --allow a,b --yes --timeout
 *        --max-turns --output-format text|json|stream-json (--json ⇒ stream-json)
 *        --plugin-tools --dev-plugins [--dev-plugins-dir <dir>] --no-session.
 *
 * Prompt sources merge like pi/Claude Code: the positional prompt and piped
 * stdin are both honored (stdin appended as context, or used alone when no
 * positional is given). Output formats:
 *   - text         final assistant text streamed to stdout (default).
 *   - stream-json  every capture event as JSONL + a final `{type:"result"}` line.
 *   - json         a single buffered `{type:"result"}` object (no event lines).
 */

import { statSync } from "node:fs"

import { cliEngineSelection, type CliConfigOverrides } from "../config/schema"
import { isTrusted } from "../config/trusted-folders"
import type { AgentWorkspaceCaptureReceipt } from "@cognia/agent-config-types/agent-run-result"
import { loadConfig as defaultLoadConfig } from "../config/load"
import { configureCliLogging as defaultConfigureLogging } from "../config/cli-logging"
import { createPermissionGate } from "../agent/permission-gate"
import {
  HEADLESS_SANDBOX_NOTICE,
  isSandboxPlatformRefusal,
} from "../runtime/sandbox/platform-guidance"
import { formatAttachmentNotice } from "../tui/runtime/attachment-notice"
import type { AttachmentSummary } from "../agent/session-context"
import type { runHeadlessTurn as defaultRun } from "../agent/run"
import { createAnswerWriter } from "./answer-writer"
import type { pushSessionHandoff as defaultPushHandoff, HandoffOutcome } from "./handoff-cmd"
import { boolFlag, flagsMissingValues, limitFlag, stringFlag, type ParsedArgs } from "./args"
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "./errors"
import { parseDuration } from "./format"
import { realOutput, type OutputSink } from "./output"

/** The delivery half of a `run --handoff` result, apart from the turn's own outcome. */
type RunHandoffReceipt =
  | Extract<HandoffOutcome, { ok: true }>
  | (Extract<HandoffOutcome, { ok: false }> & { retry: string })

/** Machine-readable output modes (Claude-Code-aligned triad). */
export type OutputFormat = "text" | "json" | "stream-json"

/** Reject a piped prompt larger than this (Claude Code uses the same 10 MB cap). */
export const MAX_STDIN_BYTES = 10 * 1024 * 1024

function reportWorkspaceCapture(out: OutputSink, receipt?: AgentWorkspaceCaptureReceipt): void {
  if (!receipt) return
  out.error(
    receipt.available
      ? `Workspace changes retained at ${receipt.workspaceRoot}; review with cognia-agent worker diff --run-id '${receipt.runId.replace(/'/g, "'\\''")}'`
      : `Workspace change capture unavailable (${receipt.reason}).`
  )
  if (
    !receipt.available &&
    receipt.reason === "capture-failed" &&
    receipt.runId &&
    receipt.workspaceRoot
  ) {
    out.error(
      `Unconfirmed capture at ${receipt.workspaceRoot}; stop the original executor, then run cognia-agent worker settle --run-id '${receipt.runId.replace(/'/g, "'\\''")}' --executor-stopped.`
    )
  }
}

export interface RunDeps {
  loadConfig?: (flags?: CliConfigOverrides) => ReturnType<typeof defaultLoadConfig>
  run?: typeof defaultRun
  pushHandoff?: typeof defaultPushHandoff
  out?: OutputSink
  /** Prompt supplied by the caller (the `-p`/bare shorthand reconstructs it from
   * the command + positionals). When set, it replaces the positional join. */
  promptOverride?: string
  /** Read the piped (non-TTY) stdin as the merged prompt source. Defaults to
   * draining `process.stdin` when it is not a TTY, else "". Injected in tests. */
  readStdin?: () => Promise<string>
  /** Route library console logs off stdout for the run (see `cli-logging.ts`). */
  configureLogging?: typeof defaultConfigureLogging
}

/** Drain piped stdin (non-TTY) to a string; "" on a TTY or when empty. */
async function defaultReadStdin(): Promise<string> {
  const stdin = process.stdin
  if (stdin.isTTY) return ""
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stdin) {
    const buf = chunk as Buffer
    total += buf.length
    if (total > MAX_STDIN_BYTES) {
      throw new Error(`piped input exceeds ${MAX_STDIN_BYTES} bytes`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString("utf8")
}

/** Resolve the output format from `--output-format`, falling back to `--json`. */
export function resolveOutputFormat(args: ParsedArgs): OutputFormat {
  if (args.flags["output-format"] === true) throw new Error("--output-format needs a value")
  const raw = stringFlag(args, "output-format")
  if (raw === "text" || raw === "json" || raw === "stream-json") return raw
  if (raw !== undefined) {
    throw new Error(`invalid --output-format "${raw}" (expected text|json|stream-json)`)
  }
  // Back-compat: the original `--json` boolean maps to the streaming form.
  return boolFlag(args, "json") ? "stream-json" : "text"
}

/** Combine the positional/override prompt with piped stdin (pi/Claude merge). */
export function mergePrompt(argPrompt: string, stdin: string): string {
  const a = argPrompt.trim()
  const s = stdin.trim()
  if (a && s) return `${a}\n\n${s}`
  return a || s
}

/** `a, b,c` as a list; undefined when the flag is absent. */
function commaList(raw: string | undefined): string[] | undefined {
  return raw
    ? raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
    : undefined
}

/**
 * Was the session launched with permissions disarmed?
 *
 * `--bypass` and Claude Code's `--dangerously-skip-permissions` are the same
 * switch. Read through one predicate so the config override, the headless gate,
 * and any future call site can never disagree about which spellings count.
 */
export function bypassRequested(args: ParsedArgs): boolean {
  return boolFlag(args, "bypass") || boolFlag(args, "dangerously-skip-permissions")
}

const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * `run --timeout`: a bare number is milliseconds, as published. The units of
 * `api --timeout` (`500ms`, `30s`, `2m`, `1h`) are read too.
 */
export function runTimeoutMs(args: ParsedArgs): number | undefined {
  if (!("timeout" in args.flags)) return undefined
  const raw = stringFlag(args, "timeout")?.trim() ?? ""
  const timeoutMs = parseDuration(/^[\d.]+$/.test(raw) ? `${raw}ms` : raw)
  // Rounded to nothing (`0.2`) it would be no timeout at all, and past the
  // longest timer Node can set it would fire at once.
  if (timeoutMs && timeoutMs <= MAX_TIMER_MS) return timeoutMs
  throw new Error(
    raw
      ? `unusable --timeout "${raw}" (milliseconds, or a duration such as 500ms, 30s, 2m; at most 596h)`
      : "--timeout needs a value"
  )
}

/** Without its value, each of these would leave the turn on a default nobody chose. */
const OVERRIDE_VALUE_FLAGS = [
  "model",
  "provider",
  "protocol",
  "provider-account",
  "backend",
  "cwd",
  "system",
  "allow",
  "dev-plugins-dir",
] as const

/** Map run flags onto the config loader's override layer. */
export function runFlagsToOverrides(args: ParsedArgs): CliConfigOverrides {
  const missing = flagsMissingValues(args, OVERRIDE_VALUE_FLAGS)
  if (missing.length > 0) {
    throw new Error(`${missing.map((name) => `--${name}`).join(", ")} needs a value`)
  }
  const flags: CliConfigOverrides = {}
  const engine = stringFlag(args, "engine")
  if ("engine" in args.flags) {
    if (engine !== "ai-sdk" && engine !== "claude-agent-sdk")
      throw new Error("expected --engine ai-sdk|claude-agent-sdk")
    flags.engine = engine
  }
  const mode = stringFlag(args, "engine-mode")
  if ("engine-mode" in args.flags) {
    if (mode !== "enhanced" && mode !== "pure" && mode !== "minimal")
      throw new Error("expected --engine-mode enhanced|pure|minimal")
    flags.engineMode = mode
  }
  if ("runtime-meter" in args.flags) {
    const meter = stringFlag(args, "runtime-meter")
    if (meter !== "on" && meter !== "off") throw new Error("expected --runtime-meter on|off")
    flags.aiSdkRuntime = { runtimeMeterEnabled: meter === "on" }
  }
  if ("bash-max-timeout-ms" in args.flags) {
    const limit = Number(stringFlag(args, "bash-max-timeout-ms"))
    if (!Number.isInteger(limit) || limit < 1000 || limit > 86_400_000)
      throw new Error("--bash-max-timeout-ms must be an integer in [1000, 86400000]")
    flags.aiSdkRuntime = { ...flags.aiSdkRuntime, bashMaxTimeoutMs: limit }
  }
  // Overlay-only, never written back: a `--bypass` run must not leave the mode
  // armed in `config.json` for the next, flagless session. In the TUI it still
  // has to be acknowledged before the composer accepts anything (App's startup
  // gate); headless has no one to ask, so the flag IS the consent.
  if (bypassRequested(args)) flags.permissionMode = "bypassPermissions"
  const model = stringFlag(args, "model")
  if (model) flags.model = model
  const provider = stringFlag(args, "provider")
  if (provider) flags.provider = provider
  // Wire dialect for the active provider. `--base-url`-style endpoint
  // redirection is already reachable through COGNIA_BASE_URL, but the dialect
  // that endpoint speaks was not: an Anthropic-format deployment could only be
  // reached by picking a provider id that already happened to speak Anthropic.
  // Validated in `resolveConfig` so a typo fails loudly instead of silently
  // sending the turn in the wrong shape.
  const protocol = stringFlag(args, "protocol")
  if (protocol) flags.protocol = protocol as NonNullable<CliConfigOverrides["protocol"]>
  // Which stored account of the active provider this run uses (`auth login --name`).
  const providerAccount = stringFlag(args, "provider-account")
  if (providerAccount) flags.providerAccount = providerAccount
  const backend = stringFlag(args, "backend")
  if (backend) flags.agentBackend = backend
  const cwd = stringFlag(args, "cwd")
  if (cwd) flags.cwd = cwd
  const system = stringFlag(args, "system")
  if (system) flags.systemPrompt = system
  const allow = commaList(stringFlag(args, "allow"))
  if (allow) flags.allowedTools = allow
  // One limit for the launch. The session hands it to whichever engine runs.
  const maxTurns = limitFlag(args, "max-turns", { integer: true })
  if (maxTurns !== undefined) flags.maxTurns = maxTurns
  // Opt-in gate for in-tree plugin tool execution (off by default). Reaches the
  // session through `config.pluginTools`, which `session-runner` reads to
  // bootstrap the plugin runtime + subscribe the `plugin_tool_exec` round-trip.
  if (boolFlag(args, "plugin-tools")) flags.pluginTools = true
  // Dev mode: load the repo's in-tree `plugins/<id>` as live disk plugins. Implies
  // plugin tools (the runtime + round-trip must be active for them to be callable).
  if (boolFlag(args, "dev-plugins")) {
    flags.devPlugins = true
    flags.pluginTools = true
  }
  const devDir = stringFlag(args, "dev-plugins-dir")
  if (devDir) {
    flags.devPluginsDir = devDir
    flags.devPlugins = true
    flags.pluginTools = true
  }
  return flags
}

export async function runCommand(args: ParsedArgs, deps: RunDeps = {}): Promise<number> {
  const out = deps.out ?? realOutput
  const loadConfig = deps.loadConfig ?? defaultLoadConfig
  // stdout carries the answer (text or JSONL), so every library log line moves
  // to stderr and, unless `--verbose`, only warnings and errors survive. Done
  // before config/plugin loading, which is where the noise starts. It stays that
  // way until the process ends: a plugin still activating when the turn ran out
  // of time logs after the result was printed.
  ;(deps.configureLogging ?? defaultConfigureLogging)({
    surface: "headless",
    verbose: boolFlag(args, "verbose") || boolFlag(args, "debug"),
  })
  return runCommandInner(args, deps, { out, loadConfig })
}

/** The agent takes most of a second to load, so only a sound request loads it. */
async function loadAgent(): Promise<typeof defaultRun> {
  await (await import("./host-runtime")).startHostRuntime()
  return (await import("../agent/run")).runHeadlessTurn
}

/** A run that cannot start because of how it was asked for: exit 2, nothing sent. */
class RunUsageError extends Error {}

/** `run` exit codes beyond 0, 1 (the turn failed) and 2 (usage). */
const EXIT_HANDOFF_FAILED = 3
const EXIT_SIGINT = 130
const EXIT_SIGTERM = 143

/** What the error's structured code (`AgentStructuredError.code`) says about the exit. */
function exitCodeFor(error: Error): number {
  if (error instanceof RunUsageError || error.name === "usage_error") return EXIT_USAGE
  if (error.name === "cancelled") return EXIT_SIGINT
  if (error.name === "interrupted") return EXIT_SIGTERM
  return EXIT_FAILURE
}

/** Everything the command line decides, read before stdin, config or the engine. */
function readRunRequest(args: ParsedArgs) {
  const handoff = boolFlag(args, "handoff")
  const persist = !boolFlag(args, "no-session")
  if (handoff && !persist) {
    throw new RunUsageError(
      "--handoff needs the session that --no-session does not keep; use one of them"
    )
  }
  const expectedEndpoint = stringFlag(args, "expect-endpoint")?.trim()
  if ("expect-endpoint" in args.flags && !expectedEndpoint) {
    throw new RunUsageError("--expect-endpoint needs a URL or provider-default")
  }
  try {
    return {
      handoff,
      persist,
      expectedEndpoint,
      requireTrustedWorkspace: boolFlag(args, "require-trusted-workspace"),
      overrides: runFlagsToOverrides(args),
      timeoutMs: runTimeoutMs(args),
      allow: commaList(stringFlag(args, "allow")),
    }
  } catch (err) {
    throw new RunUsageError((err as Error).message)
  }
}

/** The positional prompt, words after `--` included, merged with piped stdin. */
async function readRunPrompt(args: ParsedArgs, deps: RunDeps): Promise<string> {
  const words = [deps.promptOverride ?? args.positionals.join(" "), ...args.rest]
  let stdin: string
  try {
    stdin = await (deps.readStdin ?? defaultReadStdin)()
  } catch (err) {
    throw new RunUsageError((err as Error).message)
  }
  const prompt = mergePrompt(words.filter(Boolean).join(" "), stdin)
  if (!prompt) {
    throw new RunUsageError(
      'a prompt is required — e.g. cognia-agent run "fix the bug" (or pipe via stdin)'
    )
  }
  return prompt
}

function loadRunConfig(
  request: ReturnType<typeof readRunRequest>,
  loadConfig: NonNullable<RunDeps["loadConfig"]>
): ReturnType<typeof defaultLoadConfig> {
  try {
    const config = loadConfig(request.overrides)
    // Every child process starts there. A missing directory would otherwise
    // read as a sidecar that keeps dying.
    if (request.overrides.cwd && !statSync(config.cwd, { throwIfNoEntry: false })?.isDirectory())
      throw new Error(`--cwd is not a directory: ${config.cwd}`)
    if (
      request.requireTrustedWorkspace &&
      (!config.cliHome || !isTrusted(config.cliHome, config.cwd))
    )
      throw new Error("--require-trusted-workspace requires a trusted workspace")
    if (request.expectedEndpoint) {
      const selected = cliEngineSelection(config)
      if (!selected) throw new Error("--expect-endpoint requires --backend builtin")
      if (config.engineMode && selected.mode !== config.engineMode)
        throw new Error("resolved engine mode does not match --engine-mode")
    }
    return config
  } catch (err) {
    throw new RunUsageError(`config error: ${(err as Error).message}`)
  }
}

async function runCommandInner(
  args: ParsedArgs,
  deps: RunDeps,
  io: {
    out: OutputSink
    loadConfig: NonNullable<RunDeps["loadConfig"]>
  }
): Promise<number> {
  const { out, loadConfig } = io

  // Decided first: every later failure is reported the way this one asks for.
  let format: OutputFormat
  try {
    format = resolveOutputFormat(args)
  } catch (err) {
    out.error((err as Error).message)
    return EXIT_USAGE
  }

  let sandboxRefused = false
  let attachmentSummary: AttachmentSummary | undefined
  const attachmentReport = () => {
    if (!attachmentSummary) return { warning: null, json: {} }
    const { skipped, failed, ocr } = attachmentSummary
    const incomplete = skipped.length > 0 || failed.length > 0
    return {
      warning: incomplete ? formatAttachmentNotice(attachmentSummary) : null,
      json: incomplete || ocr.length > 0 ? { attachments: attachmentSummary } : {},
    }
  }

  try {
    const request = readRunRequest(args)
    const prompt = await readRunPrompt(args, deps)
    const config = loadRunConfig(request, loadConfig)
    // `--bypass` implies `--yes`: without it the mode would disarm the sidecar's
    // gate while this CLI-side gate still denied anything that did reach it —
    // "bypass" that refuses tools is worse than no flag at all.
    const gate = createPermissionGate({
      yes: boolFlag(args, "yes") || bypassRequested(args),
      allow: request.allow,
    })

    const answer = createAnswerWriter(out)
    let permissionRequests = 0
    const run = deps.run ?? (await loadAgent())
    const result = await run({
      config,
      prompt,
      ...(request.requireTrustedWorkspace ? { requireTrustedWorkspace: true } : {}),
      ...(request.expectedEndpoint ? { expectedEndpoint: request.expectedEndpoint } : {}),
      gate: (permission, signal) => {
        permissionRequests++
        return gate(permission, signal)
      },
      ...(request.persist ? {} : { persist: false }),
      timeoutMs: request.timeoutMs,
      handleSignals: true,
      onAttachments: (summary) => {
        attachmentSummary = summary
      },
      onEvent: (event) => {
        if (format === "stream-json") out.json(event)
        else if (format === "text") answer.onEvent(event)
        if (event.type === "tool-result" && event.isError)
          sandboxRefused ||= isSandboxPlatformRefusal(event.result)
      },
    })

    if (format === "text") {
      answer.finish(result.text)
      const { warning } = attachmentReport()
      if (warning) out.error(`attachments: ${warning}`)
      if (sandboxRefused) out.error(`sandbox: ${HEADLESS_SANDBOX_NOTICE}`)
      reportWorkspaceCapture(out, result.workspaceCapture)
    }

    // --handoff: push this session to a running desktop to continue there. The
    // answer above stands whatever becomes of the delivery, which can be
    // repeated on its own.
    let handoff: RunHandoffReceipt | undefined
    if (request.handoff) {
      const push = deps.pushHandoff ?? (await import("./handoff-cmd")).pushSessionHandoff
      const outcome = await push(result.sessionId, prompt)
      const retry = `cognia-agent handoff ${result.sessionId}`
      handoff = outcome.ok ? outcome : { ...outcome, retry }
      out.error(
        outcome.ok
          ? `Handed off session ${outcome.sessionId} to the desktop app.`
          : `handoff failed: ${outcome.error}\nThe answer is saved. Hand it off again with: ${retry}`
      )
    }

    if (format !== "text") {
      // Both `json` and `stream-json` end with the authoritative result object;
      // `json` emits ONLY this line, `stream-json` appends it after the events.
      out.json({
        type: "result",
        is_error: false,
        sessionId: result.sessionId,
        text: result.text,
        usage: result.usage,
        ...(result.observed ? { ...result.observed, permissionRequests, interventions: 0 } : {}),
        sdkSessionId: result.sdkSessionId,
        ...(result.workspaceCapture ? { workspaceCapture: result.workspaceCapture } : {}),
        ...attachmentReport().json,
        ...(handoff ? { handoff } : {}),
      })
    }
    return handoff && !handoff.ok ? EXIT_HANDOFF_FAILED : EXIT_OK
  } catch (err) {
    const error = err as Error & { workspaceCapture?: AgentWorkspaceCaptureReceipt }
    const usage = error instanceof RunUsageError
    // A failed run must still TERMINATE the machine-readable stream, whichever
    // step failed. Without this, `--output-format json|stream-json` wrote
    // nothing at all to stdout on failure, so a consumer saw an empty stream
    // plus a bare exit code and could not tell a provider 404 from a turn that
    // genuinely produced no reply. Mirrors the success branch's terminal
    // `result` line, and carries the structured code `runHeadlessTurn` stamps
    // onto `error.name` (`AgentStructuredError.code`).
    const { warning, json } = attachmentReport()
    if (format !== "text") {
      out.json({
        type: "result",
        is_error: true,
        subtype: usage
          ? "usage_error"
          : error.name && error.name !== "Error"
            ? error.name
            : "error_during_execution",
        error: error.message,
        ...(error.workspaceCapture ? { workspaceCapture: error.workspaceCapture } : {}),
        ...json,
      })
    }
    if (format === "text" && warning) out.error(`attachments: ${warning}`)
    if (format === "text" && sandboxRefused) out.error(`sandbox: ${HEADLESS_SANDBOX_NOTICE}`)
    out.error(usage ? `run: ${error.message}` : `run failed: ${error.message}`)
    if (format === "text") reportWorkspaceCapture(out, error.workspaceCapture)
    return exitCodeFor(error)
  }
}
