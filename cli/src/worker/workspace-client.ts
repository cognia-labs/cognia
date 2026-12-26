/**
 * Client for the local workspace-helper subprocess managing worker workspace bindings and turn captures.
 */

import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type {
  ApplyOutcome,
  BeginTaskWorkspaceTurn,
  PatchSet,
  ResourceChange,
  TaskRun,
  TaskWorkspace,
} from "@/lib/task-workspace/types"
import type {
  AgentWorkspaceCaptureReceipt,
  AgentWorkspaceCaptureUnavailableReason,
} from "@cognia/agent-config-types/agent-run-result"

import { defaultNativeCandidates, findNativeBinary } from "../runtime/native-binary"

export interface WorkerWorkspaceBinding {
  bindingRef: string
  sourceRoot: string
  gitCommonDir: string
  repositoryFingerprint: string
  createdAt: number
  updatedAt: number
}

interface WorkerWorkspaceClientOptions {
  dataDir: string
  helperPath?: string
  /** How long the helper may take over one request, or over one command it is started for. */
  requestTimeoutMs?: number
  spawn?: (
    command: string,
    args: readonly string[],
    options: { stdio: ["pipe", "pipe", "pipe"] }
  ) => ChildProcessWithoutNullStreams
}

export interface WorkerWorkspaceCapture {
  assertExecutionAllowed(workspaceRoot: string): Promise<void>
  begin(input: BeginTaskWorkspaceTurn, repositoryRef?: string): Promise<TaskRun>
  settle(
    runId: string,
    finalState?: "ready" | "failed" | "cancelled",
    executorStopped?: true
  ): Promise<ResourceChange[]>
  markExecutorUnconfirmed(runId: string): Promise<void>
  getPatch(runId: string): Promise<PatchSet | null>
  readDiff(runId: string, path: string, allowSensitive?: boolean): Promise<string>
  getTask(taskId: string): Promise<TaskWorkspace | null>
  listTasks(sessionId?: string): Promise<TaskWorkspace[]>
  listRuns(taskId: string): Promise<TaskRun[]>
  undo(runId: string): Promise<ApplyOutcome>
  close(): Promise<void>
}

export interface WorkerWorkspaceCaptureLease {
  sessionId: string
  taskId: string
  runId: string
  workspaceRoot: string
  executionRoot: string
  settle(finalState: "ready" | "failed" | "cancelled"): Promise<void>
  markExecutorUnconfirmed(): Promise<void>
  close(): Promise<void>
}

export interface WorkerTurnCapture {
  finish(
    finalState: "ready" | "failed" | "cancelled",
    executorStopped?: boolean
  ): Promise<AgentWorkspaceCaptureReceipt>
}

function sameWorkspaceDirectory(expected: string, actual: unknown): actual is string {
  if (typeof actual !== "string" || !path.isAbsolute(actual)) return false
  if (actual === path.resolve(expected)) return true
  try {
    return fs.realpathSync(actual) === fs.realpathSync(expected)
  } catch {
    return false
  }
}

/** Shared per-turn owner for unified runs and direct terminal session sends. */
export async function openWorkerTurnCapture(
  request: {
    input: BeginTaskWorkspaceTurn
    persist: boolean
    unavailableReason?: AgentWorkspaceCaptureUnavailableReason
    inherited?: WorkerWorkspaceCaptureLease
  },
  options: WorkerWorkspaceClientOptions & { openCapture?: () => WorkerWorkspaceCapture }
): Promise<WorkerTurnCapture> {
  const { input, inherited } = request
  const unavailableReason = !request.persist ? "persistence-disabled" : request.unavailableReason
  let receipt: AgentWorkspaceCaptureReceipt = {
    available: false,
    reason: unavailableReason ?? "not-started",
  }
  let run: { taskId: string; runId: string; workspaceRoot: string } | undefined
  let owner:
    Pick<WorkerWorkspaceCapture, "settle" | "markExecutorUnconfirmed" | "close"> | undefined
  if (inherited) {
    if (
      inherited.sessionId === input.sessionId &&
      sameWorkspaceDirectory(input.workspaceRoot, inherited.executionRoot)
    ) {
      run = {
        taskId: inherited.taskId,
        runId: inherited.runId,
        workspaceRoot: inherited.workspaceRoot,
      }
      owner = {
        settle: async (_runId, state = "ready") => {
          await inherited.settle(state)
          return []
        },
        close: () => inherited.close(),
        markExecutorUnconfirmed: () => inherited.markExecutorUnconfirmed(),
      }
    } else {
      // A mismatched lease is not proof that its executor has stopped.
      await inherited.markExecutorUnconfirmed().catch(() => undefined)
      await inherited.close().catch(() => undefined)
      throw new WorkerWorkspaceError(
        "capture_refused",
        "Workspace capture lease does not match this session and execution root"
      )
    }
  } else if (!request.persist && !request.unavailableReason) {
    let admission: WorkerWorkspaceCapture | undefined
    try {
      admission = options.openCapture?.() ?? createWorkerWorkspaceClient(options).openCapture()
      await admission.assertExecutionAllowed(input.workspaceRoot)
    } catch (error) {
      if (isWorkspaceCaptureRefusal(error)) throw error
      // Untracked mode needs no helper, but must honor an authoritative fence
      // when the local ledger can answer. This probe creates no run or snapshot.
    } finally {
      await admission?.close().catch(() => undefined)
    }
  } else if (!unavailableReason) {
    let began = false
    try {
      const capture = options.openCapture?.() ?? createWorkerWorkspaceClient(options).openCapture()
      owner = capture
      const observed = await capture.begin({ ...input, observeInPlace: true })
      began = true
      if (
        observed.runId !== input.runId ||
        observed.taskId !== input.taskId ||
        observed.isolationKind !== "observed" ||
        observed.workspaceId !== null ||
        // Older helpers must be retired before execution: their EOF handler
        // cannot preserve an unconfirmed executor's capture fence.
        observed.executorStopUnconfirmed !== false ||
        !sameWorkspaceDirectory(input.workspaceRoot, observed.executionRoot)
      )
        throw new Error("Task Workspace helper did not observe the requested local run")
      run = { taskId: input.taskId, runId: input.runId, workspaceRoot: observed.executionRoot }
    } catch (error) {
      receipt = { available: false, reason: began ? "capture-failed" : "helper-unavailable" }
      if (owner) {
        if (began) await owner.settle(input.runId, "cancelled").catch(() => undefined)
        await owner.close().catch(() => undefined)
        owner = undefined
      }
      if (isWorkspaceCaptureRefusal(error)) throw error
    }
  }
  let finishing: Promise<AgentWorkspaceCaptureReceipt> | undefined
  return {
    finish(finalState, executorStopped = true) {
      return (finishing ??= (async () => {
        if (!owner || !run) return receipt
        try {
          if (!executorStopped) {
            // This is a native ledger state, not just a downgraded receipt.
            // It suppresses patch publication through EOF and later recovery.
            await owner.markExecutorUnconfirmed(run.runId)
          } else {
            await owner.settle(run.runId, finalState)
          }
          receipt = unavailableReason
            ? { available: false, reason: unavailableReason, ...run }
            : executorStopped
              ? { available: true, ...run }
              : { available: false, reason: "capture-failed", ...run }
        } catch {
          receipt = { available: false, reason: "capture-failed", ...run }
        } finally {
          // The Begin capability handshake also guarantees EOF/SIGKILL keeps
          // an unfinished run quarantined. Close even if mark delivery is
          // unknown so the explicit stop-recovery command can reacquire it.
          await owner.close().catch(() => undefined)
        }
        return receipt
      })())
    },
  }
}

/** Structured error raised by worker workspace binding or capture helper operations. */
export class WorkerWorkspaceError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = "WorkerWorkspaceError"
  }
}

/**
 * End a run that was provisioned for an executor nobody started, because its
 * lease never reached the caller. Without this the helper's EOF would quarantine
 * the run until an operator confirmed the stop of an executor that never was.
 */
export async function cancelUndeliveredRun(
  capture: WorkerWorkspaceCapture,
  runId: string,
  openCapture: () => WorkerWorkspaceCapture
): Promise<void> {
  try {
    await capture.settle(runId, "cancelled")
    return
  } catch {
    // The helper that began the run is gone or could not settle it.
  } finally {
    await capture.close().catch(() => undefined)
  }
  let recovery: WorkerWorkspaceCapture | undefined
  try {
    recovery = openCapture()
    await recovery.settle(runId, "cancelled", true)
  } catch {
    // The run was never stored, or this failure too leaves it quarantined.
  } finally {
    await recovery?.close().catch(() => undefined)
  }
}

/** Whether a `begin` that failed may still have stored its run. */
export function isRunBeginIndeterminate(error: unknown): boolean {
  return !(
    error instanceof WorkerWorkspaceError &&
    ["capture_refused", "request_failed", "invalid_request", "request_limit"].includes(error.code)
  )
}

/** An authoritative ownership refusal must stop execution, unlike missing capture support. */
export function isWorkspaceCaptureRefusal(error: unknown): error is WorkerWorkspaceError {
  return error instanceof WorkerWorkspaceError && error.code === "capture_refused"
}

export interface WorkerWorkspaceClient {
  bind(repositoryRef: string, sourcePath: string): Promise<WorkerWorkspaceBinding>
  list(): Promise<WorkerWorkspaceBinding[]>
  remove(repositoryRef: string): Promise<{ removed: boolean }>
  resolve(repositoryRef: string): Promise<WorkerWorkspaceBinding>
  /** Reclaim what retention allows and report what was kept and why. */
  maintain(): Promise<Record<string, unknown>>
  /** @deprecated Provision execution through openCapture().begin so its owner stays alive. */
  begin(repositoryRef: string, request: unknown): Promise<Record<string, unknown>>
  /** Present on the native client; older injected administrative clients may omit it. */
  openCapture?(): WorkerWorkspaceCapture
}

/** Create a client that communicates with the local workspace helper subprocess. */
export function createWorkerWorkspaceClient(
  options: WorkerWorkspaceClientOptions
): WorkerWorkspaceClient & { openCapture(): WorkerWorkspaceCapture } {
  const spawn = options.spawn ?? nodeSpawn
  // Looked up when first needed: stopping or inspecting a worker takes no helper.
  let resolved = options.helperPath
  const helperPath = () =>
    (resolved ??= resolveWorkerWorkspaceHelper(process.env, import.meta.url, process.execPath))

  function call<T>(
    command: string,
    args: string[],
    input = "",
    timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const child = spawn(helperPath(), [command, "--data-dir", options.dataDir, ...args], {
        stdio: ["pipe", "pipe", "pipe"],
      })
      const timer = setTimeout(() => {
        reject(helperTimedOut())
        child.kill()
      }, timeoutMs)
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8")
      child.stderr.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => (stdout += chunk))
      child.stderr.on("data", (chunk: string) => (stderr += chunk))
      // A helper that exits before it reads its input is reported by its exit.
      child.stdin.on("error", () => {})
      child.once("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.once("close", (code) => {
        clearTimeout(timer)
        if (code !== 0) {
          reject(new Error(stderr.trim() || `Task Workspace helper exited with code ${code}`))
          return
        }
        try {
          resolve(JSON.parse(stdout) as T)
        } catch (error) {
          reject(new Error(`invalid Task Workspace helper response: ${(error as Error).message}`))
        }
      })
      child.stdin.end(input)
    })
  }

  return {
    openCapture() {
      return createCaptureSession(helperPath(), options, spawn)
    },
    bind(repositoryRef, sourcePath) {
      return call("bind", ["--repository-ref", repositoryRef, "--path", sourcePath])
    },
    list() {
      return call("list", [])
    },
    remove(repositoryRef) {
      return call("remove", ["--repository-ref", repositoryRef])
    },
    resolve(repositoryRef) {
      return call("resolve", ["--repository-ref", repositoryRef])
    },
    maintain() {
      return call("maintain", [], "", MAINTENANCE_TIMEOUT_MS)
    },
    begin(repositoryRef, request) {
      return call("begin", ["--repository-ref", repositoryRef], JSON.stringify(request))
    },
  }
}

const REQUEST_TIMEOUT_MS = 60_000
/** Maintenance deletes every workspace that has expired, however large each one is. */
const MAINTENANCE_TIMEOUT_MS = 30 * 60_000
const helperTimedOut = () =>
  new WorkerWorkspaceError("helper_timeout", "Task Workspace helper request timed out")

const REQUEST_LIMIT = 256 * 1024
const RESPONSE_LIMIT = 16 * 1024 * 1024
const PENDING_LIMIT = 64

/** One long-lived helper owns the live-run locks until capture has settled. */
function createCaptureSession(
  helperPath: string,
  options: WorkerWorkspaceClientOptions,
  spawn: NonNullable<WorkerWorkspaceClientOptions["spawn"]>
): WorkerWorkspaceCapture {
  const child = spawn(helperPath, ["serve", "--data-dir", options.dataDir], {
    stdio: ["pipe", "pipe", "pipe"],
  })
  const pending = new Map<
    string,
    {
      resolve(value: unknown): void
      reject(error: Error): void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  /** The pieces of a line that is still arriving, and their size in bytes. */
  let partial: string[] = []
  let partialBytes = 0
  let sequence = 0
  let failure: Error | undefined
  let closing = false
  let exited = false
  let closePromise: Promise<void> | undefined
  let didExit!: () => void
  const exit = new Promise<void>((resolve) => {
    didExit = resolve
  })

  const fail = (error: Error) => {
    failure ??= error
    for (const item of pending.values()) {
      clearTimeout(item.timer)
      item.reject(failure)
    }
    pending.clear()
    child.stdin.end()
  }
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  // Consume diagnostics without retaining unbounded or potentially sensitive text.
  child.stderr.on("data", () => {})
  child.once("error", (error) => {
    fail(error)
    exited = true
    didExit()
  })
  child.stdin.on("error", (error) => fail(error))
  child.once("close", (code) => {
    exited = true
    if (pending.size > 0 || (!closing && code !== 0)) {
      fail(
        new WorkerWorkspaceError("helper_exited", `Task Workspace helper exited with code ${code}`)
      )
    }
    didExit()
  })
  const receive = (line: string) => {
    try {
      const response: unknown = JSON.parse(line)
      if (
        !response ||
        typeof response !== "object" ||
        !("id" in response) ||
        typeof response.id !== "string"
      )
        throw new Error("response id is missing")
      const item = pending.get(response.id)
      if (!item) throw new Error("response id is unknown")
      pending.delete(response.id)
      clearTimeout(item.timer)
      if ("error" in response) {
        const error = response.error as { code?: unknown; message?: unknown } | null
        if (!error || typeof error.code !== "string" || typeof error.message !== "string") {
          item.reject(
            new WorkerWorkspaceError("invalid_response", "invalid Task Workspace helper response")
          )
          throw new Error("response error is invalid")
        }
        item.reject(new WorkerWorkspaceError(error.code, error.message))
      } else if ("result" in response) item.resolve(response.result)
      else {
        item.reject(
          new WorkerWorkspaceError("invalid_response", "invalid Task Workspace helper response")
        )
        throw new Error("response result is missing")
      }
    } catch {
      fail(new WorkerWorkspaceError("invalid_response", "invalid Task Workspace helper response"))
    }
  }
  // Each chunk is searched and measured once: a diff arrives in thousands of
  // them, and looking through what came before would cost its size squared.
  child.stdout.on("data", (chunk: string) => {
    let start = 0
    while (!failure) {
      const newline = chunk.indexOf("\n", start)
      const piece = chunk.slice(start, newline < 0 ? undefined : newline)
      partialBytes += Buffer.byteLength(piece)
      if (partialBytes > RESPONSE_LIMIT) {
        partial = []
        fail(
          new WorkerWorkspaceError(
            "response_limit",
            "Task Workspace helper response limit exceeded"
          )
        )
        return
      }
      partial.push(piece)
      if (newline < 0) return
      const line = partial.join("")
      partial = []
      partialBytes = 0
      start = newline + 1
      receive(line)
    }
  })

  function request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (failure || closing || exited)
      return Promise.reject(
        failure ?? new WorkerWorkspaceError("closed", "Task Workspace helper is closed")
      )
    if (pending.size >= PENDING_LIMIT)
      return Promise.reject(
        new WorkerWorkspaceError("request_limit", "Task Workspace helper request limit exceeded")
      )
    const id = `workspace-${++sequence}`
    const line = JSON.stringify({ id, method, params }) + "\n"
    if (Buffer.byteLength(line) > REQUEST_LIMIT)
      return Promise.reject(
        new WorkerWorkspaceError("request_limit", "Task Workspace helper request limit exceeded")
      )
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        fail(helperTimedOut())
        child.kill()
      }, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)
      timer.unref?.()
      pending.set(id, { resolve: (value) => resolve(value as T), reject, timer })
      child.stdin.write(line, (error) => {
        if (error) fail(error)
      })
    })
  }

  return {
    assertExecutionAllowed: (workspaceRoot) => request("assertExecutionAllowed", { workspaceRoot }),
    begin: (input, repositoryRef) =>
      request("begin", { input, ...(repositoryRef ? { repositoryRef } : {}) }),
    settle: (runId, finalState = "ready", executorStopped) =>
      request("settle", { runId, finalState, ...(executorStopped ? { executorStopped } : {}) }),
    markExecutorUnconfirmed: (runId) => request("markExecutorUnconfirmed", { runId }),
    getPatch: (runId) => request("getPatch", { runId }),
    readDiff: (runId, path, allowSensitive = false) =>
      request("readDiff", { runId, path, allowSensitive }),
    getTask: (taskId) => request("getTask", { taskId }),
    listTasks: (sessionId) => request("listTasks", sessionId ? { sessionId } : {}),
    listRuns: (taskId) => request("listRuns", { taskId }),
    undo: (runId) => request("undo", { runId }),
    close() {
      return (closePromise ??= (async () => {
        closing = true
        child.stdin.end()
        const timer = setTimeout(() => child.kill(), 5_000)
        timer.unref?.()
        try {
          await exit
        } finally {
          clearTimeout(timer)
        }
      })())
    },
  }
}

/** Locate the executable path for the local workspace helper binary. */
export function resolveWorkerWorkspaceHelper(
  env: Record<string, string | undefined>,
  moduleUrl: string,
  executablePath: string
): string {
  const override = env.COGNIA_TASK_WORKSPACE_HELPER?.trim()
  if (override) return override
  const found = findNativeBinary(
    defaultNativeCandidates({
      base: "cognia-task-workspace-worker",
      envVar: "COGNIA_TASK_WORKSPACE_HELPER",
      moduleUrl,
      env: env as NodeJS.ProcessEnv,
      execPath: executablePath,
    })
  )
  if (found) return found
  throw new Error(
    `this installation has no Task Workspace helper for ${process.platform}-${process.arch}; ` +
      "set COGNIA_TASK_WORKSPACE_HELPER to one built for this machine"
  )
}
