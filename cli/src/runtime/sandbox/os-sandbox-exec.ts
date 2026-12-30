/**
 * The CLI's OS-tier sandbox executor (ADR-0028 / T1).
 *
 * On the desktop the OS tier is `transport.call("sandbox_exec")`, a Tauri
 * `invoke`. The CLI's transport is stdio to the sidecar and answers
 * `unsupported command "sandbox_exec"`, so the tier had no implementation here
 * at all. This runs the same confinement through `cognia-sandbox-exec`, the
 * helper built from `crates/cognia-exec-sandbox`, which calls the very
 * `run_confined` the Tauri command calls. Confinement is therefore identical
 * rather than reimplemented: policy resolution, path canonicalization, the
 * forbidden-root floor, env scrubbing, seccomp / rlimits and output capping all
 * live on the Rust side and are not duplicated here.
 *
 * This module is transport only. It serialises the payload, spawns, and maps
 * the envelope back. It makes no policy decisions.
 *
 * An executor is registered even when the binary is missing. Registering
 * nothing would leave the caller with the stdio transport's
 * `unsupported command` error, which tells an operator nothing. Refusing here
 * with the reason and the remedy is the same fail-closed outcome, said out loud.
 */

import { spawn } from "node:child_process"
import type { Socket } from "node:net"
import { StringDecoder } from "node:string_decoder"
import { resolveWorkspacePortEnv } from "../workspace-port-env"

import type { OsSandboxExecutor } from "@/lib/sandbox/os-exec-bridge"
import type { CodeSandboxStatus } from "@/lib/ai/code-mode/sandbox-status"
import type { MicrovmExecPayload, MicrovmResult } from "@cognia/plugin-sdk/api/sandbox"
import { normalizeSandboxNetworkAllowlistProbe } from "@cognia/plugin-sdk/api/sandbox"

import {
  defaultNativeCandidates,
  findNativeBinary,
  isDevCheckout as isRepoCheckout,
} from "../native-binary"
import { sandboxedToolGuidance } from "./platform-guidance"

export const SANDBOX_EXEC_BASE_NAME = "cognia-sandbox-exec"
export const SANDBOX_EXEC_ENV = "COGNIA_SANDBOX_EXEC"

/**
 * Grace added to the policy's own timeout before the wrapper gives up.
 *
 * The Rust side already kills the confined process tree on its deadline and
 * returns a result with `timed_out: true`, which is the answer we want. The
 * wrapper deadline only exists for a supervisor that itself wedged, so it has
 * to be strictly later or it would race the useful answer away.
 */
export const SUPERVISOR_GRACE_MS = 30_000

/** Rust runs an independent network probe and two filesystem probes in sequence,
 * each capped at ten seconds. Cleanup and report serialization need the same
 * additional grace as execution, beyond those combined probe deadlines. */
const ACTIVE_PROBE_TIMEOUT_MS = 3 * 10_000

/** Ceiling on the envelope we will buffer. Each output stream is already capped
 * at one million bytes on the Rust side, so anything past this is a protocol
 * fault rather than a large-but-legitimate result. */
export const MAX_ENVELOPE_BYTES = 8 * 1024 * 1024

interface RawSandboxError {
  kind?: string
  reason?: string
  seconds?: number
}

const WORKER_IDLE_MS = 5000
const BURST_WINDOW_MS = 1000
const MAX_STANDBY = 4
const REFILL_DELAY_MS = 8
const REFILL_BUDGET_MS = 16
const SLOW_DISPATCH_MS = 100

// A new client can speak to a helper installed separately. Only pay for
// negotiation on bulk writes, and never replay a command to discover support.
const TEXT_STDIN_THRESHOLD = 4096
const FIRST_OUTPUT = '{"event":"first_output"}\n'

interface RawEnvelope {
  textStdin?: boolean
  ok?: boolean
  result?: MicrovmResult
  error?: RawSandboxError
  probe?: { backend?: string; confined?: boolean; detail?: string; network_allowlist?: unknown }
}

/**
 * Render a `SandboxError` exactly as the Rust `#[error]` strings do.
 *
 * The desktop surfaces `err.to_string()` verbatim to the model through the
 * plugin's ToolResult. Reproducing the same text means a refusal reads the same
 * on both rails instead of the CLI inventing its own phrasing for the same
 * condition.
 */
export function formatSandboxError(error: RawSandboxError | undefined): string {
  const reason = error?.reason ?? ""
  switch (error?.kind) {
    case "unavailable":
      return `sandbox unavailable: ${reason}`
    case "setup_required":
      return `sandbox setup required: ${reason}`
    case "invalid_policy":
      return `invalid policy: ${reason}`
    case "backend_failed":
      return `backend failed: ${reason}`
    case "timeout":
      return `timeout after ${error?.seconds ?? 0}s`
    default:
      return reason || "the sandbox refused the call without a reason"
  }
}

export function sandboxExecUnavailableMessage(devCheckout: boolean): string {
  const base =
    `The OS sandbox is unavailable: the "${SANDBOX_EXEC_BASE_NAME}" helper was not found. ` +
    `Cognia does not run a sandboxed tool call outside the sandbox, so this call was refused. ` +
    `Reinstall cognia-agent, or point ${SANDBOX_EXEC_ENV} at a built helper.`
  return devCheckout ? `${base} (repo checkout: run \`pnpm cli:sandbox-exec:build\`)` : base
}

/** Locate the helper, or `undefined` when this install does not carry one. */
export function findSandboxExecBinary(
  candidates: readonly string[] = defaultNativeCandidates({
    base: SANDBOX_EXEC_BASE_NAME,
    envVar: SANDBOX_EXEC_ENV,
    moduleUrl: import.meta.url,
  }),
  executable?: (candidate: string) => boolean
): string | undefined {
  return findNativeBinary(candidates, executable)
}

/** Minimal spawned-process surface, so the executor unit-tests without a binary. */
export interface SandboxExecChild {
  stdin: { write(chunk: string): void; end(): void } | null
  stdout: { on(event: "data", cb: (chunk: Buffer | string) => void): void } | null
  stderr: { on(event: "data", cb: (chunk: Buffer | string) => void): void } | null
  on(event: "close", cb: (code: number | null) => void): void
  on(event: "error", cb: (err: Error) => void): void
  kill(signal?: NodeJS.Signals): void
}

export type SandboxExecSpawn = (binary: string, args: readonly string[]) => SandboxExecChild

export interface NodeOsSandboxExecutorDeps {
  /** Resolved helper path, or undefined when this install has none. */
  binary?: string | undefined
  spawn?: SandboxExecSpawn
  devCheckout?: boolean
  /** Injected in tests so a wrapper deadline is reachable without waiting. */
  supervisorGraceMs?: number
  /** Injected in tests; decides whether a refusal explains the Windows setup. */
  platform?: NodeJS.Platform
}

const realSpawn: SandboxExecSpawn = (binary, args) =>
  spawn(binary, [...args], { stdio: ["pipe", "pipe", "pipe"] }) as unknown as SandboxExecChild

/**
 * Run the helper once and return its parsed envelope.
 *
 * Every failure mode collapses onto a thrown Error with an operator-readable
 * message. A silently-resolved value would be read as a successful, unconfined
 * run by the tool that called it, which is the one outcome ADR-0028 forbids.
 */
async function runHelper(
  binary: string,
  args: readonly string[],
  stdinPayload: string | null,
  spawnFn: SandboxExecSpawn,
  deadlineMs: number | null,
  onFirstOutput?: () => void
): Promise<RawEnvelope> {
  return new Promise<RawEnvelope>((resolve, reject) => {
    let child: SandboxExecChild
    try {
      child = spawnFn(binary, args)
    } catch (err) {
      reject(new Error(`failed to start ${SANDBOX_EXEC_BASE_NAME}: ${describe(err)}`))
      return
    }

    const decoder = new StringDecoder("utf8")
    let stdoutBytes = 0
    let stdout = ""
    let stderr = ""
    let overflowed = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn()
    }

    child.stdout?.on("data", (chunk) => {
      if (overflowed || settled) return
      stdoutBytes += Buffer.byteLength(chunk)
      if (stdoutBytes > MAX_ENVELOPE_BYTES) {
        overflowed = true
        stdout = ""
        child.kill("SIGKILL")
        return
      }
      stdout += typeof chunk === "string" ? chunk : decoder.write(chunk)
      if (onFirstOutput && stdout.length >= FIRST_OUTPUT.length) {
        const notify = onFirstOutput
        onFirstOutput = undefined
        if (stdout.startsWith(FIRST_OUTPUT)) {
          stdout = stdout.slice(FIRST_OUTPUT.length)
          try {
            notify()
          } catch {
            // Observers cannot interrupt draining or change the final result.
          }
        }
      }
    })
    child.stderr?.on("data", (chunk) => {
      // Bounded by the same ceiling: a helper spewing to stderr must not grow
      // the supervisor's heap without limit.
      if (stderr.length <= MAX_ENVELOPE_BYTES) stderr += String(chunk)
    })

    child.on("error", (err) => {
      finish(() => reject(new Error(`failed to start ${SANDBOX_EXEC_BASE_NAME}: ${describe(err)}`)))
    })

    child.on("close", (code) => {
      finish(() => {
        if (overflowed) {
          reject(
            new Error(
              `${SANDBOX_EXEC_BASE_NAME} produced more than ${MAX_ENVELOPE_BYTES} bytes of output`
            )
          )
          return
        }
        const trimmed = (stdout + decoder.end()).trim()
        if (!trimmed) {
          const detail = stderr.trim() || `exit code ${code ?? "unknown"}`
          reject(new Error(`${SANDBOX_EXEC_BASE_NAME} returned no response: ${detail}`))
          return
        }
        try {
          resolve(JSON.parse(trimmed) as RawEnvelope)
        } catch (err) {
          reject(
            new Error(
              `${SANDBOX_EXEC_BASE_NAME} returned an unparseable response: ${describe(err)}`
            )
          )
        }
      })
    })

    if (deadlineMs !== null) {
      timer = setTimeout(() => {
        child.kill("SIGKILL")
        finish(() =>
          reject(
            new Error(
              `${SANDBOX_EXEC_BASE_NAME} did not answer within ${deadlineMs}ms and was killed`
            )
          )
        )
      }, deadlineMs)
      // A supervisor deadline must not by itself keep the process alive.
      timer.unref?.()
    }

    if (stdinPayload !== null) {
      try {
        child.stdin?.write(stdinPayload)
        child.stdin?.end()
      } catch (err) {
        child.kill("SIGKILL")
        finish(() => reject(new Error(`failed to send the sandbox request: ${describe(err)}`)))
      }
    } else {
      child.stdin?.end()
    }
  })
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Serialized v1 transport. Bind at most one idle helper to a runtime and cwd.
 * Commands never wait behind each other. A busy helper, or an older helper
 * rejecting the mode *before* a write, leaves the normal --exec path available.
 */
class ShellWorker {
  private readonly child
  private timer?: ReturnType<typeof setTimeout>
  private sequence = 0
  private ready = false
  private retiring = false
  private buffer = ""
  private bytes = 0
  private pending?: {
    frame: string
    notify?: () => void
    resolve: (reply: RawEnvelope | undefined) => void
    reject: (error: Error) => void
  }

  constructor(
    binary: string,
    readonly context: string,
    env: NodeJS.ProcessEnv,
    private readonly retire: (unsupported: boolean) => void
  ) {
    const child = spawn(binary, ["--worker"], { stdio: ["pipe", "pipe", "ignore"], env })
    this.child = child
    child.on("error", (error) => this.fail(error.message))
    child.stdin.on("error", (error) => this.fail(error.message))
    child.stdout.on("error", (error) => this.fail(error.message))
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => this.receive(chunk))
    child.once("close", (code) => {
      if (!this.ready && code === 2 && !this.buffer) {
        const pending = this.pending
        this.pending = undefined
        clearTimeout(this.timer)
        this.retire(true)
        pending?.resolve(undefined)
      } else {
        this.fail("closed without a reply")
      }
    })
  }

  park(idle = WORKER_IDLE_MS) {
    if (this.retiring) return this.close()
    this.timer = setTimeout(() => this.close(), idle)
    this.timer.unref?.()
    this.reference(false)
  }

  release() {
    this.retiring = true
    if (!this.busy) this.close()
  }

  get busy() {
    return this.pending !== undefined
  }

  run(json: string, deadline: number, notify?: () => void): Promise<RawEnvelope | undefined> {
    clearTimeout(this.timer)
    this.reference(true)
    const frame = '{"id":' + ++this.sequence + ',"request":' + json + "}\n"
    return new Promise((resolve, reject) => {
      this.pending = { frame, notify, resolve, reject }
      this.timer = setTimeout(() => this.fail("deadline exceeded"), deadline)
      if (this.ready) this.send()
    })
  }

  private reference(active: boolean) {
    // Pipe handles have independent event-loop references in Node.
    const method = active ? "ref" : "unref"
    this.child[method]()
    const pipes = [this.child.stdin, this.child.stdout] as Socket[]
    for (const pipe of pipes) pipe[method]?.()
  }

  private send() {
    try {
      this.child.stdin.write(this.pending!.frame)
    } catch (error) {
      this.fail(describe(error))
    }
  }

  private receive(chunk: string) {
    const pending = this.pending
    // A speculative worker can acknowledge the protocol before any command exists.
    if (this.ready && !pending) return this.fail("unsolicited output")
    this.bytes += Buffer.byteLength(chunk)
    if (this.bytes > MAX_ENVELOPE_BYTES) return this.fail("oversized reply")
    this.buffer += chunk
    if (!chunk.includes("\n")) return
    if (!this.ready) {
      if (this.buffer !== "cognia-worker-v1\n") return this.fail("invalid handshake")
      this.ready = true
      this.buffer = ""
      this.bytes = 0
      if (pending) this.send()
      return
    }
    if (!pending) return this.fail("unsolicited output")
    if (pending.notify && this.buffer.startsWith(FIRST_OUTPUT)) {
      const notify = pending.notify
      pending.notify = undefined
      this.buffer = this.buffer.slice(FIRST_OUTPUT.length)
      try {
        notify()
      } catch {
        // Progress observers cannot change the result.
      }
    }
    if (!this.buffer.includes("\n")) return
    try {
      const { id, reply } = JSON.parse(this.buffer)
      if (id !== this.sequence || typeof reply?.ok !== "boolean") {
        return this.fail("unexpected reply")
      }
      this.pending = undefined
      this.bytes = 0
      this.buffer = ""
      clearTimeout(this.timer)
      this.park()
      pending.resolve(reply)
    } catch {
      this.fail("invalid reply")
    }
  }

  private fail(detail: string) {
    const pending = this.pending
    this.pending = undefined
    this.close()
    pending?.reject(new Error(SANDBOX_EXEC_BASE_NAME + " worker: " + detail))
  }

  close() {
    clearTimeout(this.timer)
    this.retire(false)
    this.child.kill("SIGKILL")
  }
}

function workerContext() {
  // Offline helpers only need discovery paths and the protected-root and
  // scratch locations. Never clone provider credentials into the reserve.
  const env: NodeJS.ProcessEnv = { NODE_ENV: "production" }
  for (const name of [
    "PATH",
    "HOME",
    "XDG_DATA_HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SystemRoot",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramData",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "ComSpec",
    "PATHEXT",
    "WINDIR",
  ]) {
    env[name] = process.env[name]
  }
  return { env, key: JSON.stringify([process.cwd(), env]) }
}

function hasProxyPolicyFile() {
  // Even an empty variable is an explicit path the native helper must
  // consume or reject. A reserve helper never receives that policy.
  return process.env.COGNIA_SANDBOX_UPSTREAM_PROXY_FILE !== undefined
}

export function createNodeOsSandboxExecutor(
  deps: NodeOsSandboxExecutorDeps = {}
): OsSandboxExecutor {
  const binary = "binary" in deps ? deps.binary : findSandboxExecBinary()
  const spawnFn = deps.spawn ?? realSpawn
  const devCheckout = deps.devCheckout ?? isRepoCheckout()
  const guidance = sandboxedToolGuidance(deps.platform)
  // Where setup is what is missing, the refusal also says which setup.
  const refuse = (message: string) => new Error(guidance ? `${message}\n${guidance}` : message)
  const grace = deps.supervisorGraceMs ?? SUPERVISOR_GRACE_MS

  let textStdin: Promise<boolean> | undefined
  let worker: { runtimeRef: string; cwd: string; transport: ShellWorker } | undefined
  const standby = new Map<ShellWorker, number>()
  const hints = new Set<string>()
  let hotUntil = 0
  let pausedUntil = 0
  let refill: NodeJS.Timeout | undefined
  let requested = 0
  let disabled = false
  let planned: { runtimeRef: string; handle: NodeJS.Immediate } | undefined

  function cancelWarmup() {
    if (planned) clearImmediate(planned.handle)
    planned = undefined
  }

  function disable() {
    disabled = true
    cancelWarmup()
    if (refill) clearTimeout(refill)
    hints.clear()
    for (const spare of standby.keys()) spare.close()
    worker?.transport.release()
  }

  function createWorker(binary: string, { env, key }: ReturnType<typeof workerContext>) {
    const current: ShellWorker = new ShellWorker(binary, key, env, (unsupported) => {
      const owned = standby.delete(current) || worker?.transport === current
      if (worker?.transport === current) worker = undefined
      if (owned && unsupported) disable()
    })
    return current
  }

  // Replenish only after another newly bound session recently succeeded.
  // Count observed demand, coalesce simultaneous requests and never refill
  // on expiry. The event loop and foreground dispatch never wait for stock.
  function requestStandby(binary: string) {
    const until = hotUntil
    if (performance.now() >= until || requested + standby.size >= MAX_STANDBY) return
    requested++
    // Give the foreground command a head start before spawning a helper.
    refill ??= setTimeout(() => {
      refill = undefined
      const count = requested
      requested = 0
      if (disabled || hasProxyPolicyFile()) return
      try {
        // Process creation can stall the event loop under memory pressure.
        // Drop outstanding demand instead of trying to catch up after a stall.
        const stop = Math.min(until, hotUntil, performance.now() + REFILL_BUDGET_MS)
        const context = workerContext()
        for (let i = 0; i < count && performance.now() < stop; i++) {
          const spare = createWorker(binary, context)
          standby.set(spare, performance.now() + BURST_WINDOW_MS)
          spare.park(BURST_WINDOW_MS)
        }
      } catch {
        // Speculation cannot prevent a foreground launch.
      }
    }, REFILL_DELAY_MS).unref()
  }

  function takeStandby(key: string) {
    for (const [spare, expires] of standby) {
      standby.delete(spare)
      if (spare.context === key && performance.now() < expires) return spare
      spare.close()
    }
  }

  return {
    acceptsTextStdin: true,
    prewarm(runtimeRef, cwd) {
      if (!binary || !runtimeRef || !cwd || disabled || deps.spawn || hasProxyPolicyFile()) return
      hints.add(runtimeRef)
      // A session can stay bound forever without executing a command.
      if (hints.size > MAX_STANDBY) hints.delete(hints.values().next().value!)
      if (worker || planned || standby.size) return
      // Do not delay the bind or evict another session on speculation. An
      // immediate dispatch takes the regular foreground path and cancels this.
      const handle = setImmediate(() => {
        planned = undefined
        if (hasProxyPolicyFile()) return
        try {
          worker = { runtimeRef, cwd, transport: createWorker(binary, workerContext()) }
          worker.transport.park()
          // A binding with lead time already got a dedicated helper.
          // Only immediate demand should grow the unbound reserve.
          hints.delete(runtimeRef)
        } catch {
          // No command has been sent. Execution still requires real confinement.
        }
      })
      planned = { runtimeRef, handle }
    },
    release(runtimeRef) {
      hints.delete(runtimeRef)
      if (planned?.runtimeRef === runtimeRef) cancelWarmup()
      if (worker?.runtimeRef === runtimeRef) worker.transport.release()
    },
    dispose: disable,
    async execute(
      payload: MicrovmExecPayload,
      onFirstOutput?: () => void,
      runtimeRef?: string
    ): Promise<MicrovmResult> {
      if (!binary) throw refuse(sandboxExecUnavailableMessage(devCheckout))
      const started = performance.now()
      const workspaceEnv = await resolveWorkspacePortEnv(payload.command.cwd)
      let stdin: string | number[] | null = payload.command.stdin ?? null
      if (typeof stdin === "string") {
        if (stdin.length >= TEXT_STDIN_THRESHOLD) {
          textStdin ??= runHelper(binary, ["--health"], null, spawnFn, 2000)
            .then((reply) => reply.ok === true && reply.textStdin === true)
            .catch(() => false)
        }
        // Preserve TextEncoder's replacement of unpaired UTF-16 surrogates.
        stdin =
          textStdin && (await textStdin) ? stdin.toWellFormed() : Array.from(Buffer.from(stdin))
      }
      // `timeout` is seconds and 0 means "no deadline", which the Rust side
      // honours deliberately. Mirroring it keeps a long build from being killed
      // by the supervisor when the policy said not to kill it.
      const policyTimeout = payload.command?.timeout ?? 0
      const deadline = policyTimeout > 0 ? policyTimeout * 1000 + grace : null
      const json = JSON.stringify({
        ...payload,
        reportFirstOutput: onFirstOutput ? true : undefined,
        command: {
          ...payload.command,
          stdin,
          // run_confined clears the environment. Keep executable discovery
          // without importing login profiles or provider credentials.
          env: {
            ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
            ...payload.command.env,
            ...workspaceEnv,
          },
        },
      })
      let envelope: RawEnvelope | undefined
      let fresh = false
      if (
        runtimeRef &&
        deadline !== null &&
        !disabled &&
        !deps.spawn &&
        !hasProxyPolicyFile() &&
        (payload.tool === "sandbox_bash" || payload.tool === "bash") &&
        payload.request.network === "off" &&
        stdin === null &&
        Buffer.byteLength(json) + 64 <= 128 * 1024
      ) {
        cancelWarmup()
        const context = workerContext()
        const cwd = payload.command.cwd
        let transport: ShellWorker | undefined
        if (worker?.transport.busy) {
          // A concurrent call may claim a blank spare once. Never hand it
          // back, queue behind a busy worker or displace its binding.
          transport = takeStandby(context.key)
        } else {
          if (
            worker?.runtimeRef !== runtimeRef ||
            worker.cwd !== cwd ||
            worker.transport.context !== context.key
          ) {
            worker?.transport.close()
            worker = {
              runtimeRef,
              cwd,
              transport: takeStandby(context.key) ?? createWorker(binary, context),
            }
          }
          transport = worker.transport
        }
        fresh = hints.delete(runtimeRef)
        if (fresh && performance.now() - started < SLOW_DISPATCH_MS) requestStandby(binary)
        if (transport) {
          const reply = transport.run(json, deadline, onFirstOutput)
          if (transport !== worker?.transport) transport.release()
          envelope = await reply
        }
      }
      envelope ??= await runHelper(binary, ["--exec"], json, spawnFn, deadline, onFirstOutput)
      if (envelope.ok !== true || !envelope.result) {
        const message = formatSandboxError(envelope.error)
        const kind = envelope.error?.kind
        throw kind === "setup_required" || kind === "unavailable"
          ? refuse(message)
          : new Error(message)
      }
      // An eligible overflow request served through --exec counts too.
      if (fresh) {
        const now = performance.now()
        if (now - started >= SLOW_DISPATCH_MS) {
          // A single fast reply in a slow batch must not restart speculation.
          hotUntil = 0
          pausedUntil = now + BURST_WINDOW_MS
        } else if (now >= pausedUntil) {
          hotUntil = Math.max(hotUntil, started + BURST_WINDOW_MS)
        }
      }
      return envelope.result
    },

    async probe(): Promise<CodeSandboxStatus> {
      if (!binary) {
        return {
          confined: false,
          backend: "",
          detail: sandboxExecUnavailableMessage(devCheckout),
          networkAllowlist: normalizeSandboxNetworkAllowlistProbe(undefined),
        }
      }
      try {
        const envelope = await runHelper(
          binary,
          ["--probe"],
          null,
          spawnFn,
          ACTIVE_PROBE_TIMEOUT_MS + grace
        )
        return {
          confined: envelope.probe?.confined === true,
          backend: envelope.probe?.backend ?? "",
          detail: envelope.probe?.detail ?? "",
          networkAllowlist: normalizeSandboxNetworkAllowlistProbe(
            envelope.probe?.network_allowlist
          ),
        }
      } catch (err) {
        // A probe that could not run is not evidence of confinement. It is the
        // fail-closed answer, carrying the reason so the operator can act.
        return {
          confined: false,
          backend: "",
          detail: describe(err),
          networkAllowlist: normalizeSandboxNetworkAllowlistProbe(undefined),
        }
      }
    },
  }
}
