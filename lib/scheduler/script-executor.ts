/**
 * Host neutrality: two runners share one contract ({@link ScriptRunner}).
 *
 *   - Tauri desktop → the cancellable project environment runner on local IPC.
 *   - Every other host with the `shell` capability (the headless Node backend today)
 *     → the jobs supervisor (`background_job_spawn_scheduled` +
 *     `background_job_read`), which cognia-server implements natively; the
 *     runner polls the job to completion and assembles the same result shape.
 *   - Hosts without `shell` are refused up-front by the caller through
 *     `lib/scheduler/host-support.ts`; the runner itself throws if reached.
 */

import { clipToBytes } from "@cognia/companion-client/clip-to-bytes"
import { withTimeout } from "@cognia/primitives/with-timeout"
import type { BackgroundJobOutput, BackgroundJobRecord } from "@/lib/jobs/background-jobs"
import { isTauri } from "@/lib/platform/detect"
import { sleep } from "@/lib/sync/scheduling"
import { unlessAborted } from "@/lib/utils/abort"
import { captureDatabaseScope } from "@/lib/db/schema"
import { hasCapability } from "@/lib/platform/capabilities"
import { bytesToBase64, encodeBase64Utf8 } from "@/lib/utils/base64"
import { shellQuote } from "@/lib/utils/command-arguments"
import { scriptInterpreterForPlatform } from "@/lib/platform/os"
import { detectSystemSchedulerPlatform } from "./promote-to-system"
import {
  inlineScriptLanguages,
  normalizeInlineScriptPayload,
  type InlineScriptPayload,
} from "./task-wire"
import type { NativeEnvironmentResult } from "@/lib/project-environment/executor"
import type { ExecuteScriptAction, TaskRunResult } from "@/types/scheduler"

export interface ScriptRunRequest {
  command: string
  args?: string[]
  env?: Record<string, string>
  useSandbox?: boolean
  cwd: string
  timeoutSecs: number
  signal?: AbortSignal
  /** Owning scheduled task id (the jobs supervisor scopes jobs by owner). */
  taskId?: string
}

/** Runs one shell command to completion and returns the captured result. */
export type ScriptRunner = (request: ScriptRunRequest) => Promise<
  NativeEnvironmentResult & {
    exit_unknown?: boolean
    supervisionError?: string
    /** The job that was told to stop and may still run: nothing confirmed its end. */
    unconfirmedJobId?: string
  }
>

/** What a run answers beyond the shared contract. */
export type ScriptRunResult = TaskRunResult & {
  supervision_failed?: true
  /** See `unconfirmedJobId` of {@link ScriptRunner}. Kept to look the job up later. */
  job_id?: string
}

export interface ExecuteScriptOptions {
  signal?: AbortSignal
  taskId?: string
  /** Test seam / host override; defaults to {@link resolveDefaultScriptRunner}. */
  runner?: ScriptRunner
}

export const shellExecScriptRunner: ScriptRunner = async ({
  command,
  cwd,
  timeoutSecs,
  env,
  useSandbox,
  signal,
}) => {
  const scope = captureDatabaseScope()
  const [{ invokeHostExecute }, { localTransport }] = await Promise.all([
    import("@/lib/project-environment/executor"),
    import("@/lib/tauri/transport-instance"),
  ])
  return invokeHostExecute(
    { transport: localTransport, assertCurrent: scope.assertActive },
    {
      script: { default: command },
      cwd,
      variables: env ?? {},
      keyringReferences: [],
      policy: { requireSandbox: useSandbox === true },
      timeoutSecs,
    },
    signal,
    undefined,
    "scheduled"
  )
}

/** Poll cadence for the jobs-supervisor runner. */
const JOB_POLL_INTERVAL_MS = 500
const JOB_READ_CHUNK_BYTES = 64 * 1024
const JOB_STOP_REPLY_MS = 4_000
/** How long a script that was told to stop may take to be confirmed as ended. */
const JOB_STOP_CONFIRM_MS = 30_000
const JOB_FINAL_READ_MS = 2_000

/**
 * Host-neutral runner over the jobs supervisor. Spawns the command as a
 * scheduled background job, streams its output until the job settles, and
 * kills it when the timeout or the abort signal fires.
 */
export const jobsSupervisorScriptRunner: ScriptRunner = async ({
  command,
  env,
  useSandbox,
  cwd,
  timeoutSecs,
  signal,
  taskId,
}) => {
  if (useSandbox || (env && Object.keys(env).length)) {
    throw new Error("The jobs supervisor does not support script env or use_sandbox")
  }
  const scope = captureDatabaseScope()
  const jobs = await import("@/lib/jobs/background-jobs")
  scope.assertActive()
  signal?.throwIfAborted()
  const deadline = Date.now() + timeoutSecs * 1000
  const job = await jobs.spawnScheduledBackgroundJob({
    taskId: taskId ?? "scheduler:script",
    command,
    cwd,
    label: "scheduled script",
    // For a script this runner can no longer reach. Later than its own stop, so
    // that one decides whether the run timed out.
    maxRuntimeMs: timeoutSecs * 1000 + JOB_STOP_CONFIRM_MS,
  })
  let offset = 0
  let output = ""
  let room = JOB_READ_CHUNK_BYTES
  let status = job.status
  let exitCode = job.exitCode
  let truncated = job.droppedOutputBytes > 0
  let needsTail = true
  let supervisionError: string | undefined
  const read = async () => jobs.readBackgroundJobOutput(job.id, offset, JOB_READ_CHUNK_BYTES)
  const capture = (chunk: BackgroundJobOutput) => {
    const bytes = chunk.nextOffset - chunk.fromOffset
    truncated ||= bytes > room || chunk.fromOffset > offset
    if (room > 0) output += bytes > room ? clipToBytes(chunk.data, room).text : chunk.data
    room = Math.max(0, room - bytes)
    offset = chunk.nextOffset
    if (status === "running") status = chunk.status
    exitCode = chunk.exitCode ?? exitCode
    needsTail = status === "running" || chunk.hasMore
  }

  let pendingRead: Promise<BackgroundJobOutput> | undefined
  const readWhileRunning = async () => {
    const chunk = await read()
    if (status === "running") {
      capture(chunk)
      pendingRead = undefined
    }
    return chunk
  }
  const cancellation = new AbortController()
  const interrupt = () => cancellation.abort()
  const timer = setTimeout(interrupt, Math.max(0, deadline - Date.now()))
  signal?.addEventListener("abort", interrupt, { once: true })
  try {
    while (status === "running" && !signal?.aborted && Date.now() < deadline) {
      pendingRead = Promise.resolve().then(readWhileRunning)
      const chunk = await unlessAborted(pendingRead, cancellation.signal)
      if (!chunk.hasMore && status === "running" && Date.now() < deadline)
        await sleep(JOB_POLL_INTERVAL_MS, cancellation.signal)
    }
  } catch (error) {
    if (!cancellation.signal.aborted)
      supervisionError = error instanceof Error ? error.message : String(error)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", interrupt)
  }

  const deadlineReached = status === "running" && !signal?.aborted && supervisionError === undefined
  let stopInitiated = false
  const inspect = async () => {
    const records = await withTimeout(
      jobs.listBackgroundJobs(job.owner),
      JOB_FINAL_READ_MS,
      "Job status"
    ).catch(() => [])
    return records.find((record) => record.id === job.id)
  }
  const observe = (record: BackgroundJobRecord) => {
    if (status === "running") status = record.status
    exitCode = record.exitCode ?? exitCode
    truncated ||= record.droppedOutputBytes > 0
  }
  if (status === "running") {
    const giveUpAt = Date.now() + JOB_STOP_CONFIRM_MS
    while (status === "running" && Date.now() < giveUpAt) {
      const stopped = await withTimeout(
        jobs.killBackgroundJob(job.id),
        JOB_STOP_REPLY_MS,
        "Stop job"
      ).catch(() => undefined)
      if (stopped) {
        observe(stopped)
        stopInitiated ||= stopped.stopInitiated === true
      }
      if (status !== "running") break
      const current = await inspect()
      if (current) observe(current)
      if (status === "running") await sleep(JOB_POLL_INTERVAL_MS)
    }
    if (status === "running") {
      return {
        stdout: output,
        stderr: "",
        exit_code: null,
        exit_unknown: true,
        supervisionError,
        unconfirmedJobId: job.id,
        cancelled: false,
        timed_out: false,
        stdout_truncated: true,
        stderr_truncated: false,
      }
    }
  } else {
    const record = await inspect()
    if (record) observe(record)
  }

  // Reads are non-consuming. A reply in flight can outlive the supervisor's output log.
  const drainUntil = Date.now() + JOB_FINAL_READ_MS
  while (needsTail && room > 0 && Date.now() < drainUntil) {
    const resumed = read()
    const chunk = await withTimeout(
      pendingRead ? Promise.any([resumed, pendingRead]) : resumed,
      Math.max(1, drainUntil - Date.now()),
      "Final job output"
    ).catch(() => undefined)
    if (!chunk) break
    capture(chunk)
    if (pendingRead && chunk.status === "running") needsTail = true
    pendingRead = undefined
  }
  truncated ||= needsTail
  const timedOut = deadlineReached && stopInitiated && status === "killed"
  return {
    stdout: output,
    stderr: "",
    exit_code: exitCode ?? null,
    exit_unknown: status !== "exited" && status !== "killed",
    supervisionError: status === "exited" ? undefined : supervisionError,
    cancelled: !timedOut && supervisionError === undefined && status === "killed",
    timed_out: timedOut,
    stdout_truncated: truncated,
    stderr_truncated: false,
  }
}

/** Pick the runner for the local host. */
export function resolveDefaultScriptRunner(): ScriptRunner {
  if (isTauri()) return shellExecScriptRunner
  if (hasCapability("shell")) return jobsSupervisorScriptRunner
  return async () => {
    throw new Error("Script execution requires a host with the shell capability")
  }
}

/**
 * Wrap inline script source into a shell command that pipes the body to the
 * appropriate interpreter via stdin. Avoids touching the filesystem so we
 * don't have to garbage-collect temp files; tradeoff is interpreters that
 * can't read from stdin won't work (none of the supported languages here
 * have that limitation).
 */
function buildScriptCommand(action: InlineScriptPayload): string {
  const { language, code } = action

  // base64-encode the script body so we can pass arbitrary content (newlines,
  // quotes, special chars) through the cmd.exe / sh -c layer without
  // hand-rolling per-shell escaping. The decode side is a one-liner in each
  // interpreter.
  const b64 = encodeBase64Utf8(code)
  const args = action.args ?? []
  const argv = encodeBase64Utf8(JSON.stringify(args))
  const nodeArgs = args.length
    ? `process.argv.splice(1,Infinity,...JSON.parse(Buffer.from('${argv}','base64').toString('utf8')));`
    : ""

  switch (language) {
    case "python":
    case "python3":
      return `${scriptInterpreterForPlatform(language, detectSystemSchedulerPlatform())} -c "import base64,json,sys; sys.argv[1:]=json.loads(base64.b64decode('${argv}')); exec(base64.b64decode('${b64}').decode('utf-8'))"`

    case "javascript":
    case "js":
    case "node":
      return `node -e "${nodeArgs}eval(Buffer.from('${b64}', 'base64').toString('utf-8'))"`

    case "typescript":
    case "ts":
      // tsx reads TypeScript on stdin, including on cmd.exe.
      return `node -e "process.stdout.write(Buffer.from('${encodeBase64Utf8(nodeArgs + code)}','base64'))" | tsx`

    case "bash":
    case "sh":
    case "shell": {
      const source = args.length
        ? `set -- ${args.map((arg) => shellQuote(arg)).join(" ")}\n${code}`
        : code
      return `echo ${encodeBase64Utf8(source)} | base64 -d | ${language === "sh" ? "sh" : "bash"}`
    }

    case "powershell":
    case "pwsh": {
      // PowerShell has its own -EncodedCommand flag; expects UTF-16LE base64.
      const source = args.length
        ? `$argv = @([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${argv}')) | ConvertFrom-Json)\n& {\n${code}\n} @argv`
        : code
      const utf16 = new DataView(new ArrayBuffer(source.length * 2))
      for (let i = 0; i < source.length; i++) utf16.setUint16(i * 2, source.charCodeAt(i), true)
      return `${scriptInterpreterForPlatform(language, detectSystemSchedulerPlatform())} -EncodedCommand ${bytesToBase64(new Uint8Array(utf16.buffer))}`
    }

    case "ruby":
      return `ruby -rjson -e "ARGV.replace(JSON.parse('${argv}'.unpack1('m0')));eval('${b64}'.unpack1('m0').force_encoding('UTF-8'))"`
  }
}

export async function executeScript(
  action: ExecuteScriptAction,
  options: ExecuteScriptOptions = {}
): Promise<ScriptRunResult> {
  const parsed = normalizeInlineScriptPayload(action)
  if (!parsed.ok) return { success: false, error: parsed.error }
  return executeInlineScript(parsed.payload, options)
}

function unconfirmedStop(jobId: string, cause?: string): string {
  const text = `The script was told to stop, but nothing confirmed that it did: job ${jobId} may still run`
  return cause ? `${text} (${cause})` : text
}

export async function executeInlineScript(
  script: InlineScriptPayload,
  options: ExecuteScriptOptions
): Promise<ScriptRunResult> {
  if (!isTauri() && !hasCapability("shell")) {
    return {
      success: false,
      error: "Script execution requires a host with the shell capability (desktop or cloud host)",
    }
  }

  if (options.signal?.aborted)
    return { success: false, cancelled: true, error: "Script execution was cancelled" }
  const command = buildScriptCommand(script)

  const cwd =
    script.working_dir || (typeof process !== "undefined" ? (process.cwd?.() ?? ".") : ".")
  const timeout_secs = Math.max(1, Math.min(script.timeout_secs ?? 300, 300))
  const runner = options.runner ?? resolveDefaultScriptRunner()

  const start = Date.now()
  try {
    const result = await runner({
      command,
      args: script.args,
      env: script.env,
      useSandbox: script.use_sandbox,
      cwd,
      timeoutSecs: timeout_secs,
      signal: options.signal,
      taskId: options.taskId,
    })

    const duration = Date.now() - start
    const supervisionFailed = result.supervisionError !== undefined
    const jobId = result.unconfirmedJobId
    const cancelled =
      jobId === undefined && (options.signal?.aborted === true || result.cancelled === true)
    const unknown =
      !cancelled && !result.timed_out && (result.exit_unknown === true || result.exit_code == null)
    const success =
      !cancelled && !result.timed_out && !unknown && !supervisionFailed && result.exit_code === 0

    return {
      success,
      cancelled,
      ...(supervisionFailed && { supervision_failed: true as const }),
      exit_unknown: unknown,
      ...(jobId !== undefined && { job_id: jobId }),
      timed_out: result.timed_out,
      stdout_truncated: result.stdout_truncated,
      stderr_truncated: result.stderr_truncated,
      exit_code: result.exit_code ?? undefined,
      stdout: result.stdout || undefined,
      stderr: result.stderr || undefined,
      error:
        (jobId && unconfirmedStop(jobId, result.supervisionError)) ??
        result.supervisionError ??
        (cancelled
          ? "Script execution was cancelled"
          : unknown
            ? "The script ended without a confirmed exit status"
            : result.timed_out
              ? `Script timed out after ${timeout_secs}s`
              : success
                ? undefined
                : `Script exited with code ${result.exit_code}`),
      duration_ms: duration,
    }
  } catch (error) {
    return {
      success: false,
      cancelled: options.signal?.aborted === true,
      exit_unknown: !options.signal?.aborted,
      error: error instanceof Error ? error.message : String(error),
      duration_ms: Date.now() - start,
    }
  }
}

/**
 * Validate script before execution. Mirrors Cognia's heuristics so the form
 * UI shows the same warnings — these are guardrails, not security controls.
 */
export function validateScript(
  language: string,
  code: string
): { valid: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []

  if (!code.trim()) errors.push("Script code cannot be empty")
  if (!language) errors.push("Script language must be specified")

  for (const pattern of getDangerousPatterns(language)) {
    if (pattern.regex.test(code)) {
      ;(pattern.severity === "error" ? errors : warnings).push(pattern.message)
    }
  }

  if (code.length > 1024 * 1024) errors.push("Script exceeds maximum size (1MB)")

  return { valid: errors.length === 0, errors, warnings }
}

interface DangerousPattern {
  regex: RegExp
  message: string
  severity: "error" | "warning"
}

function getDangerousPatterns(language: string): DangerousPattern[] {
  const common: DangerousPattern[] = [
    {
      regex: /rm\s+-rf\s+[\/\\]/i,
      message: "检测到危险的文件删除命令 / Dangerous file deletion command detected",
      severity: "error",
    },
    {
      regex: /format\s+[a-z]:/i,
      message: "检测到格式化磁盘命令 / Disk format command detected",
      severity: "error",
    },
  ]

  const pythonPatterns: DangerousPattern[] = [
    { regex: /os\.system\s*\(/, message: "使用 os.system 可能存在安全风险", severity: "warning" },
    {
      regex: /subprocess\.(call|run|Popen)\s*\(/,
      message: "使用 subprocess 需谨慎",
      severity: "warning",
    },
    { regex: /eval\s*\(/, message: "避免使用 eval", severity: "warning" },
    { regex: /exec\s*\(/, message: "避免使用 exec", severity: "warning" },
  ]

  const jsPatterns: DangerousPattern[] = [
    { regex: /eval\s*\(/, message: "避免使用 eval", severity: "warning" },
    { regex: /new\s+Function\s*\(/, message: "避免使用 Function 构造器", severity: "warning" },
  ]

  const shellPatterns: DangerousPattern[] = [
    { regex: /:\s*\(\)\s*{\s*:\s*\|/, message: "检测到 Fork 炸弹", severity: "error" },
    { regex: />\s*\/dev\/sd[a-z]/, message: "检测到直接写入磁盘", severity: "error" },
  ]

  switch (language.toLowerCase()) {
    case "python":
    case "python3":
      return [...common, ...pythonPatterns]
    case "javascript":
    case "typescript":
    case "js":
    case "ts":
      return [...common, ...jsPatterns]
    case "bash":
    case "shell":
    case "sh":
    case "powershell":
    case "pwsh":
      return [...common, ...shellPatterns]
    default:
      return common
  }
}

export function getScriptTemplate(language: string): string {
  switch (language.toLowerCase()) {
    case "python":
    case "python3":
      return `# Scheduled task script\nprint("Hello from scheduled task!")\n`
    case "javascript":
    case "js":
      return `// Scheduled task script\nconsole.log("Hello from scheduled task!")\n`
    case "typescript":
    case "ts":
      return `// Scheduled task script\nconsole.log("Hello from scheduled task!")\n`
    case "bash":
    case "sh":
    case "shell":
      return `#!/bin/${language.toLowerCase() === "sh" ? "sh" : "bash"}\nset -e\necho "Hello from scheduled task!"\n`
    case "powershell":
    case "pwsh":
      return `Write-Host "Hello from scheduled task!"\n`
    case "ruby":
      return `puts "Hello from scheduled task!"\n`
    default:
      return ""
  }
}

export function getSupportedLanguages(): string[] {
  return [...inlineScriptLanguages]
}
