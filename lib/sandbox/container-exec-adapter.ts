/**
 * The `container` shell tier's adapter (ADR-0224).
 *
 * On an always-on Host a built-in turn's `sandbox_bash`, `edit`, `write` and
 * `text_editor` must not run on the Host. This adapter sends each command to
 * the Host's sandbox pool through the service-only `environment_task_shell_exec`
 * command, which runs it in a retained container of the session's runtime
 * environment, as that environment's user, in the session's workspace under
 * the same path. When the session's generation retires, the runtimes it used
 * are released with `environment_task_shell_release`.
 *
 * It implements the microVM adapter seam (`preflight` / `execute` / `release`)
 * so `SandboxSessionRuntime` treats both tiers alike: a preflight claims the
 * placement before the bind succeeds, and a ref the adapter does not know
 * refuses rather than running anywhere else.
 *
 * Only a headless Host registers one ({@link getContainerExec}). The service
 * commands exist on its local companion; the desktop has neither the pool nor
 * a service token, so there the tier's bind refuses.
 */

import {
  MicrovmAdapterError,
  SandboxRuntimeError,
  type MicrovmExecAdapter,
  type MicrovmExecPayload,
  type MicrovmResult,
  type SandboxRuntimeRef,
} from "@cognia/plugin-sdk/api/sandbox"
import { isHeadlessHost, isTauri } from "@/lib/platform/detect"
import type { ProjectEnvironmentKeyringReference } from "@cognia/plugin-contract/types/project-environment"
import type { SandboxPlacement } from "@cognia/plugin-contract/types/sandbox/environment-spec"
import { isPathUnderRoot } from "./policy-bridge"

/** The default command timeout when a tool call names none, in seconds. */
export const CONTAINER_DEFAULT_TIMEOUT_SECONDS = 120

/** The wire answer of `environment_task_shell_exec`. */
export interface TaskShellResultWire {
  exitCode: number | null
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  timedOut: boolean
  durationMs: number
  provider: string
  containerId: string
  tier: string
  /** The runtime's memory ceiling in MiB, from the size class the Host admitted. */
  memoryMib: number
  /** The runtime's CPU quota in millicores, from the same size class. */
  cpuMillis: number
  /** The wall-clock deadline the Host applied, after converting any CPU budget. */
  timeoutMs: number
  /** The runtime's root disk cap in MiB when the Host enforces one; null otherwise. */
  diskMib: number | null
}

export interface ContainerExecDeps {
  /** A service-plane call on the Host's local companion. */
  call<T>(command: string, args: Record<string, unknown>): Promise<T>
  /** The session's runtime environment placement, or a refusal. */
  resolvePlacement(input: { sessionId: string; workspaceRoot: string }): Promise<SandboxPlacement>
}

/** Only the Host's binding step can grant access to project keyring entries. */
export interface ContainerExecAdapter extends MicrovmExecAdapter {
  preflight?(
    ref: SandboxRuntimeRef,
    workspaceRoot?: string,
    ownerGroup?: string,
    secretRefs?: readonly ProjectEnvironmentKeyringReference[]
  ): Promise<void> | void
}

interface Binding {
  placement: SandboxPlacement
  workspaceRoot: string
  owner: string
  secretRefs?: readonly ProjectEnvironmentKeyringReference[]
  /** Set once `release()` begins so new commands cannot use a retiring binding while failed provider releases stay retryable (X15). */
  released: boolean
  /** Runtimes this generation ran in, by provider, for its release. */
  runtimes: Map<string, Set<string>>
}

/** A killed command with no status of its own reports what `timeout(1)` does. */
const TIMED_OUT_EXIT = 124

function egressTier(placement: SandboxPlacement): unknown {
  const egress = (placement.spec as { egress?: { tier?: unknown } } | undefined)?.egress
  return egress?.tier
}

/** The Host's refusal of a memory ceiling its admitted size class exceeds. */
const MEMORY_UNATTESTED = "sandbox_task_shell_memory_unattested"
/** The Host's refusal of a CPU-time budget a runtime without a CPU quota cannot bound. */
const CPU_UNATTESTED = "sandbox_task_shell_cpu_unattested"

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null
    ? (error as { code?: unknown }).code
    : undefined
}

function createOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID()
  }
  return `task-shell-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

export function createContainerExecAdapter(deps: ContainerExecDeps): ContainerExecAdapter {
  const bindings = new Map<SandboxRuntimeRef, Binding>()

  const release = async (ref: SandboxRuntimeRef): Promise<void> => {
    const binding = bindings.get(ref)
    if (!binding) return
    binding.released = true
    const failures: unknown[] = []
    for (const [provider, ids] of [...binding.runtimes.entries()]) {
      if (ids.size === 0) {
        binding.runtimes.delete(provider)
        continue
      }
      try {
        await deps.call("environment_task_shell_release", {
          provider,
          containerIds: [...ids],
        })
        // Only remove after the Host confirms release so retrying `release(ref)`
        // after a transient transport error retries the remaining containers (X15).
        binding.runtimes.delete(provider)
      } catch (error) {
        failures.push(error)
      }
    }
    if (binding.runtimes.size === 0) {
      bindings.delete(ref)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) {
      throw new AggregateError(failures, "Some task shell runtimes could not be released.")
    }
  }

  return {
    enforcesNetworkOff(ref) {
      const binding = bindings.get(ref)
      return !!binding && !binding.released && egressTier(binding.placement) === "off"
    },
    async preflight(ref, workspaceRoot, ownerGroup, secretRefs) {
      if (!workspaceRoot) {
        throw new SandboxRuntimeError(
          "placement-unavailable",
          "The container shell tier runs in the session's workspace, and this session has none."
        )
      }
      if (!ownerGroup) {
        throw new SandboxRuntimeError(
          "placement-unavailable",
          "The container shell tier needs the session it runs for."
        )
      }
      const placement = await deps.resolvePlacement({ sessionId: ownerGroup, workspaceRoot })
      bindings.set(ref, {
        placement,
        workspaceRoot,
        owner: `session:${ownerGroup}`,
        secretRefs,
        released: false,
        runtimes: new Map(),
      })
    },

    async execute(
      ref,
      payload: MicrovmExecPayload & { signal?: AbortSignal }
    ): Promise<MicrovmResult> {
      const binding = bindings.get(ref)
      if (!binding || binding.released) {
        throw new SandboxRuntimeError(
          "runtime-released",
          "The container placement for this session is gone; the command was not run."
        )
      }
      const { command } = payload
      const tier = egressTier(binding.placement)
      const { network, networkHosts, maxMemoryMb, maxCpuSeconds, writable, targetFiles } =
        payload.request
      const requiresOffline = network === "off" || (network === "allowlist" && !networkHosts.length)
      if (
        (requiresOffline && tier !== "off") ||
        (network === "allowlist" && tier !== "off" && tier !== "allowlist")
      ) {
        throw new MicrovmAdapterError(
          "policy-not-attested",
          "The project container's egress policy is broader than this command allows."
        )
      }
      // X7: Enforce the per-call memory ceiling and workspace root confinement
      // rather than silently dropping them when dispatching into a container.
      // The memory ceiling travels to the Host, which attests it against the
      // size class it admits the runtime with: the spec names that class only
      // by id, so nothing on this side can prove it.
      const memoryCeiling = (maxMemoryMb ?? 0) > 0 ? maxMemoryMb : undefined
      // The CPU-time budget travels the same way: the Host converts it into
      // the wall-clock deadline in which the runtime's admitted CPU quota
      // cannot exceed it. A plain wall clamp here let a multi-core container
      // burn several times the budget.
      const cpuBudgetMs =
        (maxCpuSeconds ?? 0) > 0 ? Math.max(1, Math.floor(maxCpuSeconds * 1000)) : undefined
      const checkedPaths = [...(writable ?? []), ...(targetFiles ?? [])]
      if (checkedPaths.some((path) => !isPathUnderRoot(path, binding.workspaceRoot, "linux"))) {
        throw new MicrovmAdapterError(
          "policy-not-attested",
          "The command requested writable or target paths outside the container workspace."
        )
      }
      if (payload.signal?.aborted) {
        throw new SandboxRuntimeError("runtime-released", "The container command was cancelled.")
      }
      const seconds = command.timeout > 0 ? command.timeout : CONTAINER_DEFAULT_TIMEOUT_SECONDS
      const operationId = payload.signal ? createOperationId() : undefined
      let cancelSent = false
      const sendCancel = () => {
        if (!operationId || cancelSent) return
        cancelSent = true
        void deps.call("environment_task_shell_cancel", { operationId }).catch(() => undefined)
      }
      payload.signal?.addEventListener("abort", sendCancel, { once: true })
      let result: TaskShellResultWire
      try {
        const secretRefs = binding.secretRefs?.filter(
          ({ variable }) => !Object.hasOwn(command.env ?? {}, variable)
        )
        result = await deps.call<TaskShellResultWire>("environment_task_shell_exec", {
          placement: binding.placement,
          owner: binding.owner,
          workspaceRoot: binding.workspaceRoot,
          cwd: command.cwd || binding.workspaceRoot,
          argv: command.argv,
          env: command.env ?? {},
          ...(secretRefs?.length ? { secretRefs } : {}),
          ...(command.stdin != null ? { stdin: command.stdin } : {}),
          ...(operationId ? { operationId } : {}),
          timeoutMs: Math.max(1, Math.round(seconds * 1000)),
          ...(memoryCeiling !== undefined ? { maxMemoryMib: memoryCeiling } : {}),
          ...(cpuBudgetMs !== undefined ? { maxCpuMs: cpuBudgetMs } : {}),
          network: requiresOffline
            ? { kind: "off" }
            : network === "allowlist"
              ? { kind: network, hosts: networkHosts }
              : { kind: network },
        })
      } catch (error) {
        if (errorCode(error) === MEMORY_UNATTESTED) {
          throw new MicrovmAdapterError(
            "policy-not-attested",
            `The project container cannot attest a ${memoryCeiling} MiB memory ceiling.`
          )
        }
        if (errorCode(error) === CPU_UNATTESTED) {
          throw new MicrovmAdapterError(
            "policy-not-attested",
            `The project container cannot attest a ${maxCpuSeconds} s CPU-time budget.`
          )
        }
        throw error
      } finally {
        payload.signal?.removeEventListener("abort", sendCancel)
      }
      // Recorded even for a generation released meanwhile: the release below
      // ran before this answer, so a runtime first seen now is released now.
      const runtimes = binding.runtimes.get(result.provider) ?? new Set<string>()
      runtimes.add(result.containerId)
      binding.runtimes.set(result.provider, runtimes)
      if (binding.released || !bindings.has(ref)) {
        void deps
          .call("environment_task_shell_release", {
            provider: result.provider,
            containerIds: [result.containerId],
          })
          .then(() => {
            runtimes.delete(result.containerId)
            if (runtimes.size === 0) binding.runtimes.delete(result.provider)
            if (binding.runtimes.size === 0) bindings.delete(ref)
          })
          .catch(() => undefined)
      }
      return {
        exit_code: result.exitCode ?? (result.timedOut ? TIMED_OUT_EXIT : -1),
        stdout: result.stdout,
        stderr: result.stderr,
        duration: result.durationMs,
        timed_out: result.timedOut,
        ...(result.stdoutTruncated ? { stdout_truncated: true } : {}),
        ...(result.stderrTruncated ? { stderr_truncated: true } : {}),
        confinement: {
          networkEnforced: tier === "off",
          backend: `container:${result.tier}`,
          platform: "linux",
          ...(result.memoryMib > 0 ? { maxMemoryMb: result.memoryMib } : {}),
          // Enforced as a wall-clock deadline of budget ÷ CPU quota, which
          // bounds cumulative CPU time; the Host refuses a budget it cannot.
          ...(cpuBudgetMs !== undefined && result.cpuMillis > 0
            ? { maxCpuSeconds: cpuBudgetMs / 1000 }
            : {}),
          // Only a cap the Host saw the container runtime apply; a driver that
          // accepts the size and ignores it answers null.
          ...(result.diskMib !== null && result.diskMib > 0 ? { maxDiskMb: result.diskMib } : {}),
        },
      }
    },

    release,

    async dispose() {
      const refs = [...bindings.keys()]
      await Promise.allSettled(refs.map((ref) => release(ref)))
    },
  }
}

let containerExec: ContainerExecAdapter | null | undefined

/**
 * The container adapter on a headless Host or Desktop Tauri shell (D3.2), else
 * null. Created on first use; the transport and the placement resolver load
 * only when a command runs.
 */
export function getContainerExec(): ContainerExecAdapter | null {
  if (containerExec !== undefined) return containerExec
  containerExec =
    isHeadlessHost() || isTauri()
      ? createContainerExecAdapter({
          call: async (command, args) => {
            const { transport } = await import("@/lib/tauri")
            return transport.call(command, args)
          },
          resolvePlacement: async (input) => {
            const { defaultTaskShellPlacementSources, resolveTaskShellPlacement } =
              await import("./task-shell-placement")
            return resolveTaskShellPlacement(input, defaultTaskShellPlacementSources())
          },
        })
      : null
  return containerExec
}

/** Test-only: install an adapter, or `undefined` to start over. */
export function __setContainerExecForTesting(adapter: MicrovmExecAdapter | null | undefined): void {
  containerExec = adapter
}
