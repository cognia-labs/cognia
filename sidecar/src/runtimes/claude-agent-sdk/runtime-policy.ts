import type { SendOptions } from "../../shared/wire/inbound.ts"
import type { Emit, RuntimeQuery } from "./runtime-types.ts"
import type { PendingApproval } from "../../policy/permission/approval.ts"
import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import type { Options } from "@anthropic-ai/claude-agent-sdk"
import { trackChildProcessGroup, type ProcessGroup } from "../../tools/state/process-group.ts"
import { awaitApproval } from "../../policy/permission/approval.ts"
import { readPermissionProfile } from "../../policy/permission/permission-classes.ts"
import {
  CLAUDE_CODE_RETRY_MIN_MS,
  CLAUDE_CODE_RETRY_MAX_MS,
} from "@cognia/agent-config-types/claude-agent-sdk-options"

// These policies govern process admission and invocation lifetime, rather than
// the SDK option overlay: neither consent nor a deadline is an SDK setting.

/** Seal CLI admission and require group ESRCH; SDK close alone is a request. */
export function createClaudeProcessTracker() {
  const exits: Promise<void>[] = []
  const groups: ProcessGroup[] = []
  let sealed = false
  let disposal: Promise<void> | undefined
  return {
    options(options: Options): Options {
      return {
        ...options,
        spawnClaudeCodeProcess(params) {
          if (sealed) throw new Error("Claude runtime is already disposed")
          const child = spawn(params.command, params.args, {
            cwd: params.cwd,
            env: params.env,
            signal: params.signal,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            detached: process.platform !== "win32",
          })
          groups.push(trackChildProcessGroup(child))
          child.stderr.on("data", (chunk: Buffer) => options.stderr?.(chunk.toString()))
          exits.push(new Promise<void>((resolve) => child.once("close", () => resolve())))
          return child
        },
      }
    },
    /**
     * Leader lifecycle: every spawned CLI child has closed. Unlike
     * `waitForExit`, this never depends on stop proof (ADR-0244), so a turn
     * settles where the group cannot be proven empty (Windows, survivors).
     */
    waitForLeaderExit(): Promise<void> {
      return Promise.all(exits).then(() => {})
    },
    waitForExit() {
      // A delayed protected-query admission cannot spawn after proof was issued.
      sealed = true
      disposal ??= (async () => {
        await Promise.all(exits)
        const confirmed = groups.map((group) => group.retire()).every(Boolean)
        groups.length = 0
        if (!confirmed) throw new Error("Claude CLI process group stop unconfirmed")
      })()
      return disposal
    },
  }
}

export function unattendedRetryPolicy(sendOptions: SendOptions | undefined) {
  const retry = sendOptions?.claudeAgentSdk?.unattendedRetry
  if (retry === undefined) return undefined
  for (const key of ["maxWaitMs", "usageLimitRecheckMs"] as const) {
    const value = retry?.[key]
    if (key === "usageLimitRecheckMs" && value === undefined) continue
    if (
      !Number.isSafeInteger(value) ||
      value! < CLAUDE_CODE_RETRY_MIN_MS ||
      value! > CLAUDE_CODE_RETRY_MAX_MS
    )
      throw new Error(
        `unattendedRetry.${key} must be an integer from ${CLAUDE_CODE_RETRY_MIN_MS} to ${CLAUDE_CODE_RETRY_MAX_MS}`
      )
  }
  return { maxWaitMs: retry.maxWaitMs, usageLimitRecheckMs: retry.usageLimitRecheckMs }
}

export function nestedNamespaceRequested(sendOptions: SendOptions, platform = process.platform) {
  const sandbox = sendOptions.claudeAgentSdk?.sandbox
  if (sandbox?.allowNestedUserNamespaces !== true) return false
  if (readPermissionProfile(sendOptions.permissionProfile)?.hostConfig === "deny")
    throw new Error("nested user namespace hostConfig permission is denied by the run profile")
  if (platform !== "linux")
    throw new Error("nested user namespaces require a Linux or WSL2 runtime")
  if (
    sandbox.enabled !== true ||
    sandbox.failIfUnavailable === false ||
    sandbox.allowUnsandboxedCommands === true
  )
    throw new Error("nested user namespaces require an enabled, fail-closed sandbox")
  return true
}

/**
 * True when the SDK will run a Claude Code executable that was not pinned with
 * it (a compiled host's `COGNIA_CLAUDE_EXECUTABLE`, adjacent or PATH `claude`)
 * and the options rely on what an older one silently skips: external MCP
 * servers sent over stdin (2.1.326+) or `PreSkillShellCommand` guard hooks
 * (2.1.332+). Without `pathToClaudeCodeExecutable` the SDK runs its own
 * platform binary at its `claudeCodeVersion`, which is above the floor
 * (`executable.test.ts` pins that), so such a session needs no probe and keeps
 * its prewarm.
 */
export function requiresClaudeCliVersionFloor(options: Options) {
  if (!options.pathToClaudeCodeExecutable) return false
  if ((options.hooks?.PreSkillShellCommand?.length ?? 0) > 0) return true
  if (
    options.settingsDelivery === "initialize" &&
    (options.sandbox !== undefined || options.settings !== undefined)
  ) {
    return true
  }
  if (options.mcpServersDelivery !== "argv") {
    return Object.values(options.mcpServers ?? {}).some(
      (server) =>
        server != null && server.type !== "sdk" && !("instance" in server && server.instance)
    )
  }
  return false
}

export async function requestNestedNamespaceConsent({
  pendingApprovals,
  sessionId,
  emit,
  signal,
  ttlMs,
  remoteExecutionContext,
}: {
  pendingApprovals: Map<string, PendingApproval>
  sessionId: string
  emit: Emit
  signal: AbortSignal
  ttlMs?: number
  remoteExecutionContext?: SendOptions["remoteExecutionContext"]
}) {
  const requestId = randomUUID()
  const input = Object.freeze({
    allowNestedUserNamespaces: true,
    warning:
      "Nested user namespaces allow sandboxed code to escape file protections and execute outside the sandbox. Authorize only this invocation.",
  })
  const answer = awaitApproval({
    pendingApprovals,
    requestId,
    signal,
    ttlMs,
    entry: { input, requiresExplicitConsent: true, suppressAlwaysAllowRule: true },
    onAbort: () =>
      emit({ type: "permission_interrupted", sessionId, requestId, reason: "interrupted" }),
    onTimeout: () =>
      emit({ type: "permission_interrupted", sessionId, requestId, reason: "approval timed out" }),
  })
  if (!signal.aborted)
    emit({
      type: "permission_request",
      sessionId,
      requestId,
      toolName: "Runtime:Sandbox:NestedUserNamespaces",
      input,
      requiresPerCallApproval: true,
      suppressAlwaysAllowRule: true,
      defaultToNo: true,
      permissionClass: "hostConfig",
      ...(remoteExecutionContext ? { remoteExecutionContext } : {}),
    })
  if ((await answer).behavior !== "allow" || signal.aborted)
    throw new Error("nested user namespace authorization was denied, cancelled, or expired")
}

/** Return synchronously so the host can register approval waiters before start. */
export function createProtectedClaudeQuery({
  create,
  beforeStart,
  maxWaitMs,
  onAbort,
  abortOnInterrupt = true,
}: {
  create(controller: AbortController): RuntimeQuery | Promise<RuntimeQuery>
  beforeStart?(signal: AbortSignal): Promise<void>
  maxWaitMs?: number
  onAbort?(reason: string, code?: "deadline_exceeded"): void
  abortOnInterrupt?: boolean
}) {
  const controller = new AbortController()
  let raw: RuntimeQuery | undefined
  let ready: Promise<RuntimeQuery> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let finished = false
  let closedQuery: RuntimeQuery | undefined
  const closeRaw = (source = raw) => {
    if (!source || source === closedQuery) return
    closedQuery = source
    try {
      source.close?.()
    } catch {
      /* a broken transport cannot block local teardown */
    }
  }
  let rejectAbort!: (error: Error) => void
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject
  })
  // A close can precede iterator consumption; keep its rejection observed.
  void aborted.catch(() => {})
  const stop = (reason: string, code?: "deadline_exceeded") => {
    if (controller.signal.aborted || finished) return
    const error = new Error(reason)
    controller.abort(error)
    if (timer) clearTimeout(timer)
    timer = undefined
    try {
      onAbort?.(reason, code)
    } catch {
      /* renderer cleanup cannot block local cancellation */
    }
    closeRaw()
    rejectAbort(error)
  }
  const start = () =>
    (ready ??= Promise.resolve().then(async () => {
      if (controller.signal.aborted) throw controller.signal.reason
      await beforeStart?.(controller.signal)
      if (controller.signal.aborted) throw controller.signal.reason
      if (maxWaitMs !== undefined) {
        timer = setTimeout(
          () =>
            stop(
              `unattended retry total invocation deadline exceeded (${maxWaitMs} ms)`,
              "deadline_exceeded"
            ),
          maxWaitMs
        )
        timer.unref?.()
      }
      const created = await create(controller)
      raw = created
      if (controller.signal.aborted) {
        closeRaw(created)
        throw controller.signal.reason
      }
      return created
    }))
  const target: RuntimeQuery = {
    interrupt() {
      if (raw && !abortOnInterrupt) return raw.interrupt()
      stop("Claude invocation cancelled")
      // Local abort and close happen before any control RPC, whose promise may
      // never settle while Claude Code waits for a subscription usage reset.
      void Promise.resolve()
        .then(() => raw?.interrupt())
        .catch(() => {})
      return Promise.resolve()
    },
    close() {
      stop("Claude invocation closed")
    },
    async *[Symbol.asyncIterator]() {
      const source = await Promise.race([start(), aborted])
      const iterator = source[Symbol.asyncIterator]()
      try {
        for (;;) {
          const result = await Promise.race([iterator.next(), aborted])
          if (result.done) break
          yield result.value
        }
      } finally {
        // Iterator.return() can itself hang on a wedged subprocess.
        void Promise.resolve()
          .then(() => iterator.return?.())
          .catch(() => {})
      }
    },
  }
  const q = new Proxy(target, {
    get(object, key, receiver) {
      if (key in object || typeof key === "symbol") return Reflect.get(object, key, receiver)
      if (key === "then") return undefined
      if (raw) {
        const value = Reflect.get(raw, key)
        return typeof value === "function" ? value.bind(raw) : value
      }
      return async (...args: unknown[]) => {
        const live = await Promise.race([start(), aborted])
        const method = Reflect.get(live, key)
        if (typeof method !== "function")
          throw new Error(`Claude SDK control unavailable: ${String(key)}`)
        return method.apply(live, args)
      }
    },
  })
  return {
    q,
    finish() {
      finished = true
      if (timer) clearTimeout(timer)
      timer = undefined
      closeRaw()
    },
  }
}
