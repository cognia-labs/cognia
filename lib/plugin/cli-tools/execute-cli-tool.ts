/**
 * Execution pipeline for declarative CLI tools (`manifest.cliTools`).
 *
 * Security gates, in order:
 *   ① injection-proof argv substitution (`buildArgv`) — params land as
 *      discrete argv elements, never through a shell — after the
 *      plugin-root tokens in LITERAL argv tokens and static env values are
 *      bound to the real install dir (`bindCliToolPluginRoot`; never in
 *      param values, refused for `builtin://` plugins), plus cwd policy
 *      resolution (workspace-bounded for `param` cwds), the
 *      `confinedPathParams` containment check, and stdin validation. All
 *      pure validation, run BEFORE consent so a malformed call fails fast
 *      and the prompt can quote the exact rendered command. The workspace is
 *      the invocation's own (`invocation-root.ts`), read once: the cwd, the
 *      containment check, the prompt, the spawn and the audit row all use it.
 *   ② `cli:execute` permission via the guard + consent broker (defense in
 *      depth — `invokePluginTool` gates the plugin's declared permission
 *      set too, but this executor must hold on every path it's reachable
 *      from). The reason string carries the rendered `program argv` — with
 *      plugin-root tokens already expanded, so the user approves the
 *      absolute script path that will run — not a tool name.
 *   ③ binary resolution + trust: `requires` binaries resolve through
 *      `detect_binary` to an absolute path with a minVersion gate;
 *      `plugin-dir` binaries pass the `approvedBinaries` policy (no
 *      hash-matching user approval → consent prompt, which is also where
 *      the user can opt into a durable, hash-pinned approval). Probing the
 *      filesystem stays post-consent.
 *   ④ static manifest env only — params can never set env vars (plugin-root
 *      tokens in env values are bound in ①)
 *   ⑤ `plugin_cli_exec` (no shell, kill_on_drop, output caps)
 *   ⑥ exit-code policy + output parsing
 *   ⑦ an `automationAuditLog` row per invocation
 *
 * Deps are injectable (mirroring `invoke-plugin-tool.ts`) so tests run
 * without Tauri/Dexie.
 */

import type {
  PluginBinaryRequirement,
  PluginCliToolDef,
  PluginPermission,
} from "@cognia/plugin-contract/types/plugin/index"
import { nanoid } from "nanoid"
import { recordSilentFailure } from "@/lib/plugin/contracts/diagnostics-store"
import type { AutomationAuditLogRow } from "@/lib/db/schema"
import type { BinaryDetectionResult } from "@/lib/cli-bridge/detect-cli"
import type { BinaryConsentOutcome } from "@/lib/plugin/security/binary-consent"
import { toBinaryConsentOutcome } from "@/lib/plugin/security/binary-consent"
import type { CliBinaryEvaluation } from "./cli-binary-policy"
import {
  assertConfinedPathParams,
  buildArgv,
  parseOutput,
  resolveCwd,
  CliTemplateError,
} from "./template"
import { bindCliToolPluginRoot } from "./plugin-root-binding"
import { resolveInvocationRoot } from "@/lib/plugin/core/invocation-root"

const CLI_EXECUTE: PluginPermission = "cli:execute"

/** Wire shape of the `plugin_cli_exec` Tauri command result. */
export interface CliExecWireResult {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  truncated: boolean
  stdoutTruncated?: boolean
  stoppedForOutputLimit?: boolean
}

/** What a cliTool returns to the agent. */
export interface CliToolExecutionResult {
  output: string | string[] | unknown
  exitCode: number | null
  truncated: boolean
}

export class CliToolExecutionError extends Error {
  constructor(
    public readonly code:
      | "permission-denied"
      | "binary-missing"
      | "binary-untrusted"
      | "template"
      | "timeout"
      | "output-limit"
      | "exit-code"
      | "execution-failed",
    message: string
  ) {
    super(message)
    this.name = "CliToolExecutionError"
  }
}

export interface ExecuteCliToolContext {
  /** Absolute plugin install directory. */
  pluginPath: string
  /** Manifest `requires.binaries` declarations. */
  requiresBinaries: PluginBinaryRequirement[]
  /** The Host's id for this call, which its working directory is bound to. */
  invocationId?: string
  /** Aborts when the call is cancelled or this attempt timed out. */
  signal?: AbortSignal
  activationSignal?: AbortSignal
}

export interface CliToolDeps {
  isDatabaseActive: () => boolean
  checkPermission: (pluginId: string, reason: string) => Promise<boolean>
  canDispatch: (pluginId: string) => boolean
  /**
   * Prompt the user to approve one plugin-shipped binary.
   *
   * Returns `{ granted, remember }` so the user's durability choice survives
   * the call; a bare `boolean` is still accepted and reads as "granted,
   * session-scoped" (see `toBinaryConsentOutcome`). The default implementation
   * routes through `confirmBinarySpawn`, which is what persists the ledger row
   * when — and only when — `remember` is true.
   */
  requestBinaryConsent: (
    pluginId: string,
    reason: string,
    binary: { path: string; relPath: string }
  ) => Promise<boolean | BinaryConsentOutcome>
  detect: (name: string, versionArg?: string) => Promise<BinaryDetectionResult>
  satisfiesMin: (version: string | null, minVersion?: string) => boolean
  evaluatePluginDirBinary: (input: {
    pluginId: string
    binaryPath: string
    pluginPath: string
  }) => Promise<CliBinaryEvaluation>
  invokeExec: (
    request: Record<string, unknown> & { pluginId: string }
  ) => Promise<CliExecWireResult>
  appendAudit: (row: AutomationAuditLogRow) => Promise<void>
  getWorkspaceRoot: (invocationId: string | undefined) => Promise<string | undefined>
  now: () => number
}

let depsOverride: CliToolDeps | null = null

/** Test-only deps injection (pass null to restore defaults). */
export function __setCliToolDepsForTesting(deps: CliToolDeps | null): void {
  depsOverride = deps
}

async function defaultDeps(signal?: AbortSignal): Promise<CliToolDeps> {
  const [
    { getPermissionGuard },
    { getPluginConsentBroker },
    { confirmBinarySpawn },
    { detectCli, satisfiesMinVersion },
    { evaluateCliBinary },
    { invoke },
    { getDb, captureDatabaseScope },
  ] = await Promise.all([
    import("@/lib/plugin/security/permission-guard"),
    import("@/lib/plugin/security/consent-broker"),
    import("@/lib/plugin/security/binary-consent"),
    import("@/lib/cli-bridge/detect-cli"),
    import("./cli-binary-policy"),
    import("@tauri-apps/api/core"),
    import("@/lib/db/schema"),
  ])
  const scope = captureDatabaseScope()
  const guard = getPermissionGuard()
  let confirmed = false
  return {
    isDatabaseActive: scope.isActive,
    checkPermission: async (pluginId, reason) => {
      if (guard.isRevoked(pluginId, CLI_EXECUTE)) return false
      const tier = guard.getTier(pluginId, CLI_EXECUTE)
      const allowed = await guard.checkWithConsent(
        pluginId,
        CLI_EXECUTE,
        getPluginConsentBroker(),
        {
          reason,
          context: "executeCliTool",
          signal,
        }
      )
      confirmed = allowed && tier === "confirm"
      return allowed
    },
    canDispatch: (pluginId) => {
      const tier = guard.getTier(pluginId, CLI_EXECUTE)
      if (tier === "forbid" || guard.isRevoked(pluginId, CLI_EXECUTE)) return false
      if (tier === "confirm") return confirmed
      return guard.getPluginPermissions(pluginId).includes(CLI_EXECUTE)
    },
    requestBinaryConsent: (pluginId, reason, binary) =>
      confirmBinarySpawn({
        pluginId,
        permission: CLI_EXECUTE,
        binaryPath: binary.path,
        relPath: binary.relPath,
        reason,
        signal,
      }),
    detect: detectCli,
    satisfiesMin: satisfiesMinVersion,
    evaluatePluginDirBinary: evaluateCliBinary,
    invokeExec: async (request) => {
      const { pluginId } = request
      const callId = nanoid()
      const cancel = () => {
        void invoke("plugin_cli_exec", { request: { cancel: { pluginId, callId } } }).catch(
          (error) =>
            recordSilentFailure(
              pluginId,
              {
                site: "cli.cancel",
                message: "The Host could not acknowledge CLI cancellation",
                expected: false,
              },
              error
            )
        )
      }
      signal?.addEventListener("abort", cancel, { once: true })
      try {
        return await invoke<CliExecWireResult>("plugin_cli_exec", {
          request: { ...request, callId },
        })
      } finally {
        signal?.removeEventListener("abort", cancel)
      }
    },
    appendAudit: async (row) => {
      if (scope.isActive()) await getDb().automationAuditLog.add(row)
    },
    getWorkspaceRoot: resolveInvocationRoot,
    now: () => Date.now(),
  }
}

function joinPluginPath(pluginPath: string, relPath: string): string {
  const base = pluginPath.replace(/[\\/]+$/, "")
  return `${base}/${relPath.replace(/\\/g, "/").replace(/^\/+/, "")}`
}

/**
 * Resolve the program to execute. `requires` binaries prefer the
 * detect_binary absolute path (PATH-shadowing defense); `plugin-dir`
 * binaries pass the trust policy first.
 */
async function resolveBinary(
  deps: CliToolDeps,
  pluginId: string,
  def: PluginCliToolDef,
  ctx: ExecuteCliToolContext
): Promise<string> {
  const binary = def.binary
  if (binary.kind === "requires") {
    const requirement = ctx.requiresBinaries.find((b) => b.name === binary.name)
    const probe = await deps.detect(binary.name, def.versionArg)
    if (!probe.available) {
      const hint = requirement?.documentation ? ` Install help: ${requirement.documentation}` : ""
      throw new CliToolExecutionError(
        "binary-missing",
        `Required binary "${binary.name}" was not found on this machine.${hint}`
      )
    }
    if (!deps.satisfiesMin(probe.version, requirement?.minVersion)) {
      throw new CliToolExecutionError(
        "binary-missing",
        `Binary "${binary.name}" version ${probe.version ?? "unknown"} is below the required minimum ${requirement?.minVersion}.`
      )
    }
    return probe.path ?? binary.name
  }

  // plugin-dir
  const binaryPath = joinPluginPath(ctx.pluginPath, binary.relPath)
  const decision = await deps.evaluatePluginDirBinary({
    pluginId,
    binaryPath,
    pluginPath: ctx.pluginPath,
  })
  if (decision.allowed) {
    return binaryPath
  }
  if (decision.requiresPrompt) {
    // The prompt owns the durability decision (and the ledger write it implies)
    // — this path only needs to know whether to spawn.
    const outcome = toBinaryConsentOutcome(
      await deps.requestBinaryConsent(
        pluginId,
        `Run plugin binary ${binary.relPath}: ${decision.reason}`,
        {
          path: binaryPath,
          relPath: binary.relPath,
        }
      )
    )
    if (outcome.granted) {
      return binaryPath
    }
  }
  throw new CliToolExecutionError("binary-untrusted", decision.reason)
}

function makeAuditId(now: number): string {
  return `cli_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * The base `confinedPathParams` values resolve against: the plugin dir for
 * `cwd: { kind: "plugin-dir" }`, the workspace root otherwise. Undefined when
 * neither is available — `assertConfinedPathParams` fails closed on it.
 */
function confinementBase(
  def: PluginCliToolDef,
  ctx: ExecuteCliToolContext,
  workspaceRoot: string | undefined
): string | undefined {
  return def.cwd?.kind === "plugin-dir" ? ctx.pluginPath : workspaceRoot
}

/**
 * The command line the consent prompt shows: declared program (the
 * `requires` name or plugin-relative path — the form the user recognises,
 * not the post-detection absolute path) plus the rendered argv and cwd.
 * `argv` is post-binding, so a `${COGNIA_PLUGIN_ROOT}/…` literal appears as
 * the absolute path inside the plugin's install dir — the user approves the
 * file that will actually run, not a placeholder.
 * Whitespace/quote-bearing elements are JSON-quoted so the string stays
 * unambiguous; the whole reason is capped at 500 chars.
 */
function describeCliInvocation(
  def: PluginCliToolDef,
  argv: string[],
  cwd: string | undefined
): string {
  const program = def.binary.kind === "requires" ? def.binary.name : def.binary.relPath
  const rendered = argv.map((arg) => (/[\s"']/.test(arg) ? JSON.stringify(arg) : arg)).join(" ")
  const suffix = cwd ? ` (cwd: ${cwd})` : ""
  return `${program} ${rendered}${suffix}`.slice(0, 500)
}

function permissionDenied(pluginId: string): CliToolExecutionError {
  return new CliToolExecutionError("permission-denied", `cli:execute denied for plugin ${pluginId}`)
}

function requireActiveAttempt(name: string, deps: CliToolDeps, signal?: AbortSignal): void {
  if (signal?.aborted || !deps.isDatabaseActive())
    throw new CliToolExecutionError("execution-failed", `CLI tool ${name} was cancelled`)
}

/** Execute one declarative CLI tool invocation. */
export async function executeCliTool(
  pluginId: string,
  def: PluginCliToolDef,
  args: Record<string, unknown>,
  ctx: ExecuteCliToolContext
): Promise<CliToolExecutionResult> {
  const signal =
    ctx.signal && ctx.activationSignal
      ? AbortSignal.any([ctx.signal, ctx.activationSignal])
      : (ctx.signal ?? ctx.activationSignal)
  const deps = depsOverride ?? (await defaultDeps(signal))

  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new CliToolExecutionError("template", "tool arguments must be an object")
  }

  // ① template substitution + cwd + confinement + stdin — all pure
  // validation, ahead of any prompting or filesystem probing.
  let argv: string[]
  let env: Record<string, string>
  let cwd: string | undefined
  let stdinValue: string | undefined
  requireActiveAttempt(def.name, deps, signal)
  const workspaceRoot = await deps.getWorkspaceRoot(ctx.invocationId)
  try {
    const bound = bindCliToolPluginRoot(def, ctx.pluginPath)
    env = bound.env
    argv = buildArgv(bound.argv, args)
    cwd = resolveCwd(def.cwd, args, {
      pluginPath: ctx.pluginPath,
      workspaceRoot,
    })
    assertConfinedPathParams(args, def.confinedPathParams, confinementBase(def, ctx, workspaceRoot))
    if (def.stdin) {
      const value = args[def.stdin.param]
      if (typeof value !== "string") {
        throw new CliTemplateError(`stdin param "${def.stdin.param}" must be a string`)
      }
      stdinValue = value
    }
  } catch (error) {
    if (error instanceof CliTemplateError) {
      throw new CliToolExecutionError("template", error.message)
    }
    throw error
  }

  // ② permission gate (silent tier passes through; confirm prompts; forbid
  // denies). The prompt quotes the exact command line.
  requireActiveAttempt(def.name, deps, signal)
  const allowed = await deps.checkPermission(
    pluginId,
    `Run CLI tool ${def.name}: ${describeCliInvocation(def, argv, cwd)}`
  )
  requireActiveAttempt(def.name, deps, signal)
  if (!allowed || !deps.canDispatch(pluginId)) throw permissionDenied(pluginId)

  // ③ binary resolution + trust (filesystem probing stays post-consent)
  const program = await resolveBinary(deps, pluginId, def, ctx)

  requireActiveAttempt(def.name, deps, signal)
  if (!deps.canDispatch(pluginId)) throw permissionDenied(pluginId)

  // ⑤ spawn
  const started = deps.now()
  const successCodes = def.successExitCodes ?? [0]
  let wire: CliExecWireResult
  let deliverySignal = signal
  try {
    wire = await deps.invokeExec({
      pluginId,
      toolName: def.name,
      program,
      args: argv,
      cwd: cwd ?? null,
      env,
      stdin: stdinValue ?? null,
      timeoutMs: def.timeoutMs ?? null,
      maxOutputBytes: def.maxOutputBytes ?? null,
    })
    if (
      def.access === "write" &&
      !wire.timedOut &&
      !wire.stoppedForOutputLimit &&
      wire.exitCode !== null &&
      successCodes.includes(wire.exitCode)
    ) {
      deliverySignal = ctx.activationSignal
    }
    requireActiveAttempt(def.name, deps, deliverySignal)
  } catch (error) {
    await audit(deps, pluginId, program, argv, cwd, started, String(error))
    requireActiveAttempt(def.name, deps, deliverySignal)
    if (error instanceof CliToolExecutionError) throw error
    throw new CliToolExecutionError("execution-failed", String(error))
  }

  // ⑦ audit (best-effort)
  await audit(deps, pluginId, program, argv, cwd, started, null)
  requireActiveAttempt(def.name, deps, deliverySignal)

  // ⑥ exit-code policy + parsing
  if (wire.timedOut) {
    throw new CliToolExecutionError(
      "timeout",
      `CLI tool ${def.name} timed out: ${wire.stderr || "no output"}`
    )
  }
  const stdoutCut = wire.stdoutTruncated ?? wire.truncated
  const stopped = wire.stoppedForOutputLimit === true
  if (
    (stopped && def.access !== "read") ||
    ((stdoutCut || stopped) && def.outputParse === "json")
  ) {
    throw new CliToolExecutionError(
      "output-limit",
      `CLI tool ${def.name} exceeded the output budget`
    )
  }
  if (wire.exitCode === null ? !stopped : !successCodes.includes(wire.exitCode)) {
    const stderrTail = wire.stderr.slice(-2000)
    throw new CliToolExecutionError(
      "exit-code",
      `CLI tool ${def.name} exited with code ${wire.exitCode}: ${stderrTail || "no stderr"}`
    )
  }

  const stdout =
    def.outputParse === "lines" && (stdoutCut || stopped)
      ? wire.stdout.slice(0, wire.stdout.lastIndexOf("\n") + 1)
      : wire.stdout
  return {
    output: parseOutput(stdout, def.outputParse),
    exitCode: wire.exitCode,
    truncated: wire.truncated,
  }
}

async function audit(
  deps: CliToolDeps,
  pluginId: string,
  program: string,
  argv: string[],
  cwd: string | undefined,
  started: number,
  error: string | null
): Promise<void> {
  const now = deps.now()
  await deps
    .appendAudit({
      id: makeAuditId(now),
      ts: now,
      surface: "plugin",
      pluginId,
      command: [program, ...argv].join(" ").slice(0, 2000),
      processName: program.split(/[\\/]/).pop() ?? null,
      windowTitle: null,
      decision: "allow",
      reason: cwd ? `cliTools invocation (cwd: ${cwd})` : "cliTools invocation",
      durationMs: Math.max(0, now - started),
      error,
    })
    .catch(() => {
      // Audit is best-effort; never block the result.
    })
}
