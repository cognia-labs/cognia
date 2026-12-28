import Dexie from "dexie"
import { cachedPersonalDispatchFence } from "@/lib/execution/personal-operation"
import { getDb } from "@/lib/db/schema"
import { registerSessionReleaseHook } from "@/lib/db/session-release-hooks"
import { isTerminalRunStatus } from "@cognia/plugin-contract/types/execution/run"
import type { SandboxAttestationV1, SandboxResourcePolicy } from "@cognia/agent-config-types"
import { sha256Hex } from "@cognia/agent-contracts/session-operations"
import type { ProjectEnvironmentKeyringReference } from "@cognia/plugin-contract/types/project-environment"
import {
  HOST_FALLBACK_RUNTIME_REF,
  SandboxRuntimeError,
  type SandboxRuntimeRef,
} from "@cognia/plugin-sdk/api/sandbox"

import type { CallContext } from "@/lib/automation/client"
import type { AutomationAuditLogRow } from "@/lib/automation/audit"
import { getSandboxConnection } from "@/lib/db/sandbox-connections"
import { transport } from "@/lib/tauri"
import { localTransport } from "@/lib/tauri/transport-instance"
import { decodeBase64, encodeBase64 } from "@/lib/share/encoding"
import type { SandboxFileDownload, SandboxFileInfo } from "@/lib/automation/sandbox-client"
import { getOsSandboxExec, prewarmOsSandbox, releaseOsSandbox } from "@/lib/sandbox/os-exec-bridge"
import type {
  SandboxConnectionRow,
  SandboxSessionBinding,
} from "@cognia/plugin-contract/types/sandbox/index"

import { validateSandboxSessionBinding } from "./binding"
import { runSandboxConnectionOperation } from "./connection-lifecycle"
import { assertSandboxOperationAllowed } from "./lifecycle-contract"
import { getContainerExec, type ContainerExecAdapter } from "./container-exec-adapter"
import {
  getMicrovmExec,
  type MicrovmExecAdapter,
  type MicrovmExecPayload,
  type MicrovmResult,
} from "./microvm-bridge"
import {
  clampNetwork,
  clampPolicyRequest,
  clampReadableRequest,
  isPathUnderRoot,
} from "./policy-bridge"
import { lumeClient, type LumeBinding, type LumeClient } from "@/lib/automation/lume-client"
import { lumeReference } from "./lume-adapter"
import { projectSandboxConnectionCapabilities } from "./runtime-availability"
import { projectLumeResource } from "./lume-projection"
import { requireManagedDesktopDelegation } from "./managed-desktop-binding"
import { requireManagedPolicy } from "./e2b-adapter"
import type {
  SandboxFileRequest,
  SandboxFileResult,
} from "@cognia/plugin-contract/lib/plugin/api/sandbox-api"

/** ADR-0028: what the commands and file calls of one session may reach. */
export interface SandboxConfine {
  writable?: string[]
  readable?: string[]
  network?: "off" | "on" | "allowlist"
  networkHosts?: string[]
}

/** The audit row's provider for the `container` tier. */
const CONTAINER_AUDIT_PROVIDER = "cognia-sandbox-pool"

export {
  HOST_FALLBACK_RUNTIME_REF,
  SandboxRuntimeError,
  type SandboxRuntimeErrorCode,
  type SandboxRuntimeRef,
} from "@cognia/plugin-sdk/api/sandbox"

export type { MicrovmExecAdapter } from "./microvm-bridge"

export interface BindSandboxSessionInput {
  executionRunId?: string
  sessionId: string
  /** Character identity frozen with this binding, for managed Host delegation checks. */
  characterId?: string
  binding: SandboxSessionBinding
  policy: SandboxResourcePolicy | null
  confine: SandboxConfine | null
  sandboxEnabled: boolean
  computerUseEnabled: boolean
  workspaceRoot?: string
  /**
   * Layered session runtime environment (`ProjectEnv < Character < Session`)
   * injected host-side into `sandbox_bash` calls so `plugins/cognia-sandboxed-tools`
   * receives user/project variables without touching the frozen plugin bundle (F13/F14).
   */
  env?: Readonly<Record<string, string>>
  /**
   * Opaque project keyring secret references dereferenced host-side at
   * execution time (never materialized as plaintext in renderer state).
   */
  projectSecretRefs?: readonly ProjectEnvironmentKeyringReference[]
}

export interface SandboxSessionRuntimeDeps {
  getLumeClient?(): LumeClient
  getConnection(id: string): Promise<SandboxConnectionRow | undefined>
  getMicrovmAdapter(): MicrovmExecAdapter | null
  /**
   * The `container` tier's adapter (ADR-0224 A8): present on a headless Host
   * with a sandbox pool, absent everywhere else, where the tier refuses.
   */
  getContainerAdapter?(): ContainerExecAdapter | null
  executeOsSandbox(
    payload: MicrovmExecPayload,
    onFirstOutput?: () => void,
    runtimeRef?: SandboxRuntimeRef
  ): Promise<MicrovmResult>
  makeRef(): SandboxRuntimeRef
  recordAudit?(row: AutomationAuditLogRow): Promise<void>
}

/**
 * Surfaces whose requested placement could not be established. Present only on
 * a record minted by {@link SandboxSessionRuntime.bindUnplacedSession}; the
 * value is the operator-facing reason the bind was refused.
 */
interface UnplacedSurfaces {
  sandbox?: string
  computerUse?: string
}

interface RuntimeRecord extends BindSandboxSessionInput {
  lume?: { binding: LumeBinding; root: string; row: SandboxConnectionRow }
  ref: SandboxRuntimeRef
  fingerprint: string
  /** The adapter a `microvm` or `container` generation runs every call through. */
  tierAdapter?: MicrovmExecAdapter
  unplaced?: UnplacedSurfaces
}

interface PendingBinding {
  fingerprint: string
  cancelled: boolean
  promise: Promise<SandboxRuntimeRef>
}

function assertBindingCurrent(attempt: PendingBinding): void {
  if (attempt.cancelled) {
    throw new SandboxRuntimeError(
      "runtime-released",
      "The sandbox binding was superseded or released."
    )
  }
}

function copyPolicy(policy: SandboxResourcePolicy | null): SandboxResourcePolicy | null {
  if (!policy) return null
  return Object.freeze({
    ...policy,
    ...(policy.writableRoots ? { writableRoots: [...policy.writableRoots] } : {}),
    ...(policy.readableRoots ? { readableRoots: [...policy.readableRoots] } : {}),
    ...(policy.networkAllowlist ? { networkAllowlist: [...policy.networkAllowlist] } : {}),
  })
}

function copyConfine(confine: SandboxConfine | null): SandboxConfine | null {
  if (!confine) return null
  return Object.freeze({
    ...confine,
    ...(confine.writable ? { writable: [...confine.writable] } : {}),
    ...(confine.readable ? { readable: [...confine.readable] } : {}),
    ...(confine.networkHosts ? { networkHosts: [...confine.networkHosts] } : {}),
  })
}

function copyRuntimeEnvironment({ env, projectSecretRefs }: BindSandboxSessionInput) {
  return {
    ...(env ? { env: Object.freeze({ ...env }) } : {}),
    ...(projectSecretRefs
      ? { projectSecretRefs: projectSecretRefs.map((ref) => Object.freeze({ ...ref })) }
      : {}),
  }
}

function fingerprint(input: BindSandboxSessionInput): string {
  const env = input.env
  return JSON.stringify({
    binding: input.binding,
    policy: input.policy,
    confine: input.confine,
    sandboxEnabled: input.sandboxEnabled,
    computerUseEnabled: input.computerUseEnabled,
    workspaceRoot: input.workspaceRoot,
    characterId: input.characterId,
    // Include changes and removals without keeping another plaintext copy.
    env:
      env &&
      sha256Hex(
        JSON.stringify(
          Object.keys(env)
            .sort()
            .map((key) => [key, env[key]])
        )
      ),
    projectSecretRefs: input.projectSecretRefs,
  })
}

/** Tiers whose generation is placed by an adapter's preflight and released by it. */
function adapterTier(tier: SandboxSessionBinding["shellTier"]): boolean {
  return tier === "microvm" || tier === "container"
}

function operationContext(row: SandboxConnectionRow) {
  return {
    connectionId: row.id,
    provider: row.provider,
    driver: row.driver,
    capabilities:
      row.provider === "lume" ? projectSandboxConnectionCapabilities(row, true) : row.capabilities,
    config: row.config,
    state: row.state,
  }
}

/**
 * Placement for callers that never went through `resolveSendOptions` — a
 * workflow node, a plan step, an External Bridge orchestration call, a
 * plugin-to-plugin call, or the CLI rail. They have no send envelope to carry
 * a ref, and before the runtime existed they ran on the host OS tier with no
 * resolved policy. This record reproduces exactly that placement so those
 * paths keep working; a chat turn always has its own record and never lands here.
 */
/** Sentinel owner. No real `ChatSession.id` can collide with it. */
const HOST_FALLBACK_SESSION_ID = "__sandbox_host_fallback__"

const HOST_FALLBACK_RECORD: RuntimeRecord = Object.freeze({
  sessionId: HOST_FALLBACK_SESSION_ID,
  binding: Object.freeze({ shellTier: "os", computerTarget: "local" }) as SandboxSessionBinding,
  policy: null,
  confine: null,
  sandboxEnabled: true,
  computerUseEnabled: true,
  ref: HOST_FALLBACK_RUNTIME_REF,
  fingerprint: "host-default",
})

/**
 * One immutable placement binding per active session generation.
 *
 * The runtime deliberately routes only the two surfaces whose placement used
 * to drift (`sandbox_*` execution and Computer Use). Terminal, files, browser,
 * Task Workspace and external-agent modules keep their existing interfaces.
 */
export class SandboxSessionRuntime {
  private readonly activeBySession = new Map<string, SandboxRuntimeRef>()
  private readonly consumingRuns = new Map<string, Set<string>>()
  private readonly personalNetworkOff = new Map<string, Set<string>>()
  private networkBindingKey(record: BindSandboxSessionInput): string {
    return JSON.stringify([record.binding, record.workspaceRoot])
  }
  private rememberNetworkOff(record: BindSandboxSessionInput): void {
    const bindings = this.personalNetworkOff.get(record.sessionId) ?? new Set<string>()
    bindings.add(this.networkBindingKey(record))
    this.personalNetworkOff.set(record.sessionId, bindings)
  }
  private provenanceUpdate: Promise<void> = Promise.resolve()
  private observedDatabase?: object
  private observeRunLifetimes(): void {
    try {
      const db = getDb()
      if (this.observedDatabase === db) return
      if (this.observedDatabase) this.consumingRuns.clear()
      this.observedDatabase = db
      const refresh = (remove?: string) => {
        const consumers = [...this.consumingRuns].map(
          ([sessionId, runs]) => [sessionId, [...runs]] as const
        )
        const complete = () => {
          this.provenanceUpdate = this.provenanceUpdate.then(async () => {
            if (this.observedDatabase !== db) return
            const { personalContentExposed } = await import("@/lib/execution/personal-egress")
            for (const [sessionId, runs] of consumers) {
              if (
                await personalContentExposed({
                  personalSources: runs.map((executionRunId) => ({ executionRunId })),
                })
              )
                for (const record of this.records.values())
                  if (record.sessionId === sessionId) this.rememberNetworkOff(record)
              if (remove) this.consumingRuns.get(sessionId)?.delete(remove)
            }
          })
        }
        const tx = Dexie.currentTransaction
        if (tx) tx.on("complete", complete)
        else complete()
      }
      db.executionRuns.hook("updating", (changes, id) => {
        if (
          Object.keys(changes).some((key) =>
            /^(personalMarks|parentRunId|actingIdentity)(\.|$)/.test(key)
          )
        )
          refresh()
        if (
          "status" in changes &&
          isTerminalRunStatus(changes.status as Parameters<typeof isTerminalRunStatus>[0])
        )
          refresh(String(id))
      })
      db.executionRuns.hook("deleting", (id) => refresh(String(id)))
    } catch {
      /* Unknown database keeps consumers conservatively active. */
    }
  }
  private async retainConsumer(sessionId: string, runId: string): Promise<void> {
    this.observeRunLifetimes()
    const runs = this.consumingRuns.get(sessionId) ?? new Set<string>()
    runs.add(runId)
    this.consumingRuns.set(sessionId, runs)
    try {
      const row = await getDb().executionRuns.get(runId)
      if (row && isTerminalRunStatus(row.status)) runs.delete(runId)
    } catch {
      /* Unverified consumers remain active. */
    }
  }
  private readonly records = new Map<SandboxRuntimeRef, RuntimeRecord>()
  private readonly cleanupByRef = new Map<SandboxRuntimeRef, RuntimeRecord>()
  private readonly cleanupInFlight = new Map<SandboxRuntimeRef, Promise<void>>()
  private readonly closedSessions = new Set<string>()
  private readonly pendingBinds = new Map<string, PendingBinding>()
  private readonly bindingAttempts = new Map<string, Set<PendingBinding>>()
  private readonly releases = new Map<string, Promise<void>>()
  private readonly lumeHeartbeats = new Map<SandboxRuntimeRef, ReturnType<typeof setInterval>>()

  constructor(private readonly deps: SandboxSessionRuntimeDeps) {
    this.records.set(HOST_FALLBACK_RUNTIME_REF, HOST_FALLBACK_RECORD)
  }

  async bindSession(input: BindSandboxSessionInput): Promise<SandboxRuntimeRef> {
    this.observeRunLifetimes()
    // Own the requested policy before yielding to a provider or a release.
    input = {
      ...input,
      ...copyRuntimeEnvironment(input),
      binding: { ...input.binding },
      policy: copyPolicy(input.policy),
      confine: copyConfine(input.confine),
    }
    const releasing = this.releases.get(input.sessionId)
    if (releasing) await releasing
    if (this.closedSessions.has(input.sessionId)) await this.releaseSession(input.sessionId)
    if (input.executionRunId) await this.retainConsumer(input.sessionId, input.executionRunId)
    const key = fingerprint(input)
    const pending = this.pendingBinds.get(input.sessionId)
    if (pending?.fingerprint === key && !pending.cancelled) return pending.promise
    this.cancelPendingBindings(input.sessionId)
    const attempts = this.bindingAttempts.get(input.sessionId) ?? new Set<PendingBinding>()
    const attempt: PendingBinding = {
      fingerprint: key,
      cancelled: false,
      promise: Promise.resolve()
        .then(() => this.bindSessionGeneration(input, attempt))
        .catch((cause) => {
          assertBindingCurrent(attempt)
          throw cause
        }),
    }
    const { promise } = attempt
    attempts.add(attempt)
    this.bindingAttempts.set(input.sessionId, attempts)
    this.pendingBinds.set(input.sessionId, attempt)
    try {
      return await promise
    } finally {
      if (this.pendingBinds.get(input.sessionId)?.promise === promise) {
        this.pendingBinds.delete(input.sessionId)
      }
      attempts.delete(attempt)
      if (attempts.size === 0 && this.bindingAttempts.get(input.sessionId) === attempts) {
        this.bindingAttempts.delete(input.sessionId)
      }
    }
  }

  private cancelPendingBindings(sessionId: string): void {
    for (const attempt of this.bindingAttempts.get(sessionId) ?? []) attempt.cancelled = true
  }

  private async bindSessionGeneration(
    input: BindSandboxSessionInput,
    attempt: PendingBinding
  ): Promise<SandboxRuntimeRef> {
    assertBindingCurrent(attempt)
    const validation = validateSandboxSessionBinding(input.binding)
    if (!validation.ok) {
      throw new SandboxRuntimeError("invalid-binding", validation.message)
    }

    // Fast-path BEFORE the preflight: an unchanged binding must not pay a
    // connection read per send. Nothing is lost by skipping it — the surfaces
    // that need a live connection (`decorateComputerUseContext`) re-resolve and
    // re-assert it on every call, so a target that went away since the bind is
    // still caught at the moment it would have been used.
    const nextFingerprint = fingerprint(input)
    const activeRef = this.activeBySession.get(input.sessionId)
    const active = activeRef ? this.records.get(activeRef) : undefined
    if (active?.fingerprint === nextFingerprint) {
      if (input.binding.connectionId?.startsWith("managed:")) {
        await this.preflightMutableTarget(input)
        assertBindingCurrent(attempt)
      }
      if (!active.lume) return active.ref
      const diagnostic = await (this.deps.getLumeClient?.() ?? lumeClient).diagnose()
      const current = diagnostic.resources.find(
        (resource) => resource.resourceId === active.lume!.binding.resourceId
      )
      if (
        current &&
        diagnostic.enabled &&
        !current.quarantine &&
        current.readiness.helper &&
        (!(input.computerUseEnabled && input.binding.computerTarget === "bound") ||
          projectSandboxConnectionCapabilities(
            projectLumeResource(current, diagnostic.enabled),
            true
          ).gui) &&
        current.generation === active.lume.binding.generation &&
        current.bootEpoch === active.lume.binding.bootEpoch
      )
        return active.ref
      this.retireRecord(active.ref)
    }

    const preflightRow = await this.preflightMutableTarget(input)
    assertBindingCurrent(attempt)

    const ref = this.deps.makeRef()
    let lume: RuntimeRecord["lume"]
    if (
      (input.sandboxEnabled && input.binding.shellTier === "cua-desktop") ||
      (input.computerUseEnabled && input.binding.computerTarget === "bound")
    ) {
      const row = preflightRow!
      if (row.config.provider === "lume") {
        if (!input.workspaceRoot)
          throw new SandboxRuntimeError("placement-unavailable", "lume_workspace_required")
        const api = this.deps.getLumeClient?.() ?? lumeClient
        const root = input.workspaceRoot.replace(/\/$/, "")
        const logical = (path: string) => lumeLogicalPath(root, path)
        const roots = (
          policy: readonly string[] | undefined,
          confined: readonly string[] | undefined
        ) => (policy?.length ? policy : confined?.length ? confined : [root])
        const allowlist = input.policy?.networkAllowlist?.length
          ? [...input.policy.networkAllowlist]
          : input.confine?.networkHosts?.length
            ? [...input.confine.networkHosts]
            : undefined
        const binding = await api.bind(lumeReference(row), input.sessionId, {
          groupId: input.sessionId,
          workspaceRoot: root,
          network: input.policy?.network ?? input.confine?.network ?? "on",
          ...(allowlist ? { networkAllowlist: allowlist } : {}),
          maxCpuSeconds: input.policy?.maxCpuSeconds ?? 0,
          maxMemoryMb: input.policy?.maxMemoryMb ?? 0,
          readable: roots(input.policy?.readableRoots, input.confine?.readable).map(logical),
          writable: roots(input.policy?.writableRoots, input.confine?.writable).map(logical),
        })
        try {
          assertBindingCurrent(attempt)
        } catch (error) {
          await api.unbind(binding)
          throw error
        }
        lume = { binding: Object.freeze(binding), root, row: { ...row, config: { ...row.config } } }
      }
    }
    let tierAdapter: ContainerExecAdapter | undefined
    if (input.sandboxEnabled && input.binding.shellTier === "microvm") {
      tierAdapter = this.deps.getMicrovmAdapter() ?? undefined
      if (!tierAdapter) {
        throw new SandboxRuntimeError(
          "microvm-unavailable",
          "The microVM sandbox was explicitly selected, but no E2B execution adapter is registered."
        )
      }
    } else if (input.sandboxEnabled && input.binding.shellTier === "container") {
      tierAdapter = this.deps.getContainerAdapter?.() ?? undefined
      if (!tierAdapter) {
        throw new SandboxRuntimeError(
          "placement-unavailable",
          "The container shell tier runs in a project's runtime environment on an always-on Host, and this host has no sandbox pool to run it in."
        )
      }
    }

    const record: RuntimeRecord = Object.freeze({
      ...input,
      binding: Object.freeze({ ...input.binding }),
      policy: copyPolicy(input.policy),
      confine: copyConfine(input.confine),
      ref,
      fingerprint: nextFingerprint,
      ...(tierAdapter ? { tierAdapter } : {}),
      ...(lume ? { lume } : {}),
    })
    try {
      if (input.binding.shellTier === "container" && input.projectSecretRefs?.length) {
        await tierAdapter?.preflight?.(
          ref,
          input.workspaceRoot,
          input.sessionId,
          input.projectSecretRefs
        )
      } else {
        await tierAdapter?.preflight?.(ref, input.workspaceRoot, input.sessionId)
      }
      assertBindingCurrent(attempt)
    } catch (cause) {
      if (tierAdapter?.release || lume) {
        this.cleanupByRef.set(ref, record)
        // Keep failed cleanup in the ledger for releaseSession to retry.
        await this.releaseCleanupRecord(record).catch(() => undefined)
      }
      throw cause
    }
    const previousRef = this.activeBySession.get(input.sessionId)
    this.records.set(ref, record)
    this.activeBySession.set(input.sessionId, ref)
    if (record.lume) this.startLumeHeartbeat(record)
    this.retireRecord(previousRef)
    if (
      !osSandboxExecOverride &&
      record.sandboxEnabled &&
      record.binding.shellTier === "os" &&
      record.workspaceRoot
    ) {
      prewarmOsSandbox(ref, record.workspaceRoot)
    }
    return ref
  }

  /**
   * Re-establish a placement against the working directory the turn actually
   * resolved to.
   *
   * `resolveSendOptions` binds while assembling the send envelope, but a
   * session whose execution binding is created *during* the turn — a managed
   * worktree acquires its bundle after the envelope is built — only learns its
   * real root afterwards. Re-binding keeps `workspaceRoot`, which the microVM
   * preflight claims against and which the confine roots are measured from, in
   * agreement with the directory the agent is writing to.
   *
   * Re-binding an unplaced record is deliberate rather than wasteful: the root
   * is exactly what a microVM preflight refuses on, so the corrected root is
   * often what turns the refusal into a real placement.
   *
   * A no-op when the root is unchanged — `bindSession` fingerprints its input
   * and returns the same ref without re-running the preflight. Never throws:
   * the turn already holds a usable (if coarser) placement, and a refusal here
   * must not take down a send that is otherwise ready to go.
   */
  async rebindWorkspaceRoot(
    ref: SandboxRuntimeRef,
    workspaceRoot: string | undefined
  ): Promise<SandboxRuntimeRef> {
    if (ref === HOST_FALLBACK_RUNTIME_REF) return ref
    const record = this.records.get(ref)
    if (!record || record.workspaceRoot === workspaceRoot) return ref
    const input: BindSandboxSessionInput = {
      sessionId: record.sessionId,
      executionRunId: record.executionRunId,
      characterId: record.characterId,
      binding: record.binding,
      policy: record.policy,
      confine: record.confine,
      sandboxEnabled: record.sandboxEnabled,
      computerUseEnabled: record.computerUseEnabled,
      env: record.env,
      projectSecretRefs: record.projectSecretRefs,
      workspaceRoot,
    }
    try {
      return await this.bindSession(input)
    } catch (err) {
      if (!this.records.has(ref) || this.activeBySession.get(record.sessionId) !== ref) return ref
      return this.bindUnplacedSession(input, err)
    }
  }

  /**
   * Register the placement a session ASKED for when the bind could not be
   * established, so the surfaces that cannot honour it refuse instead of
   * silently running here.
   *
   * The resolved ceiling still rides on the record: a shell tier of `"os"` is
   * the host tier by request, so it keeps working — but it keeps working
   * *clamped*, which is what a caller falling back to the unpoliced host
   * default would have thrown away. Never throws: the caller is already on an
   * error path and must still be able to send.
   */
  bindUnplacedSession(input: BindSandboxSessionInput, cause: unknown): SandboxRuntimeRef {
    // A late caller's catch must not replace the newer generation. Return an
    // unusable ref so that caller still refuses at the execution boundary.
    if (cause instanceof SandboxRuntimeError && cause.code === "runtime-released") {
      return this.deps.makeRef()
    }
    this.cancelPendingBindings(input.sessionId)
    if (this.closedSessions.has(input.sessionId)) return this.deps.makeRef()
    const reason = cause instanceof Error ? cause.message : String(cause)
    const unplaced: UnplacedSurfaces = {}
    // `os` is this machine by request; any other tier asked to leave it, and a
    // placement that was never established may not be answered with the host.
    if (input.sandboxEnabled && input.binding.shellTier !== "os") unplaced.sandbox = reason
    // A bound GUI target that never bound would drive the operator's own
    // desktop. The bind is atomic — a failure anywhere in it leaves the remote
    // target unproven — so the surface refuses rather than retargeting local.
    if (input.computerUseEnabled && input.binding.computerTarget === "bound") {
      unplaced.computerUse = reason
    }

    const ref = this.deps.makeRef()
    const previousRef = this.activeBySession.get(input.sessionId)
    this.records.set(
      ref,
      Object.freeze({
        ...input,
        ...copyRuntimeEnvironment(input),
        binding: Object.freeze({ ...input.binding }),
        policy: copyPolicy(input.policy),
        confine: copyConfine(input.confine),
        ref,
        // Prefixed so the next send re-runs the real bind instead of matching
        // this degraded generation and never recovering.
        fingerprint: `unplaced:${fingerprint(input)}`,
        unplaced: Object.freeze(unplaced),
      })
    )
    this.activeBySession.set(input.sessionId, ref)
    this.retireRecord(previousRef)
    return ref
  }

  /**
   * Bind a turn that asked for neither a sandbox nor Computer Use. Its plugin
   * tools still run somewhere, and they read "no record" as a conversation that
   * is gone and refuse. This record places them on this machine and enables
   * neither surface, so a sandboxed command or a Computer Use call made through
   * it refuses.
   */
  async bindUnsandboxedSession(
    input: Pick<BindSandboxSessionInput, "sessionId" | "executionRunId">
  ): Promise<SandboxRuntimeRef> {
    const plain: BindSandboxSessionInput = {
      ...input,
      binding: { shellTier: "os", computerTarget: "local" },
      policy: null,
      confine: null,
      sandboxEnabled: false,
      computerUseEnabled: false,
    }
    // What an isolated turn before this one claimed is given back first. An
    // unchanged record has claimed nothing, and releasing it would leave a tool
    // call of a turn still running without one.
    const activeRef = this.activeBySession.get(input.sessionId)
    const active = activeRef ? this.records.get(activeRef) : undefined
    if (active?.fingerprint !== fingerprint(plain)) await this.releaseSession(input.sessionId)
    return this.bindSession(plain)
  }

  /**
   * Drop a superseded generation. Records are per *active* generation, so a
   * ref the session has moved off must stop being executable — otherwise a
   * queued call still holding it runs under the ceiling the user just
   * tightened away. Provider release is best-effort: the new generation has
   * already claimed its own resources, and a refusal here must not fail a bind
   * that already succeeded.
   */
  private retireRecord(ref: SandboxRuntimeRef | undefined): void {
    if (!ref || ref === HOST_FALLBACK_RUNTIME_REF) return
    this.stopLumeHeartbeat(ref)
    const record = this.records.get(ref)
    if (!record) return
    this.records.delete(ref)
    if (record.binding.shellTier === "os") releaseOsSandbox(ref)
    if (!record.lume && !adapterTier(record.binding.shellTier)) return
    if (!record.lume && !record.tierAdapter?.release) return
    this.cleanupByRef.set(ref, record)
    void this.releaseCleanupRecord(record).catch(() => undefined)
  }

  async decorateComputerUseContext(
    ref: SandboxRuntimeRef,
    base: CallContext
  ): Promise<CallContext> {
    const record = this.requireRecord(ref)
    if (!record.computerUseEnabled) {
      throw new SandboxRuntimeError(
        "surface-disabled",
        "Computer Use is not enabled for this sandbox runtime binding."
      )
    }
    if (record.unplaced?.computerUse) {
      throw new SandboxRuntimeError(
        "placement-unavailable",
        `Computer Use is bound to a sandbox desktop that could not be placed, and will not fall back to this machine: ${record.unplaced.computerUse}`
      )
    }

    if (record.binding.computerTarget === "local") return { ...base }

    if (record.lume) {
      const diagnostic = await (this.deps.getLumeClient?.() ?? lumeClient).diagnose()
      const binding = record.lume.binding
      const current = diagnostic.resources.find(
        (resource) =>
          resource.resourceId === binding.resourceId &&
          resource.generation === binding.generation &&
          resource.bootEpoch === binding.bootEpoch
      )
      if (!current) throw new SandboxRuntimeError("placement-unavailable", "lume_resource_missing")
      assertSandboxOperationAllowed(
        operationContext(projectLumeResource(current, diagnostic.enabled)),
        "gui"
      )
      return { ...base, sandboxConnectionId: `lume-binding:${binding.bindingId}` }
    }

    const row = await this.requireConnection(record.binding.connectionId)
    if (row.config.provider === "e2b")
      await requireManagedDesktopDelegation(row, record.sessionId, record.characterId)
    assertSandboxOperationAllowed(operationContext(row), "gui")
    return {
      ...base,
      sandboxConnectionId: row.id,
      ...(row.config.provider === "e2b"
        ? {
            sessionKey: record.sessionId,
            characterId: record.characterId,
          }
        : {}),
    }
  }

  enforcesNetworkOff(ref: SandboxRuntimeRef): boolean {
    const record = this.records.get(ref)
    return (
      record?.binding.shellTier === "container" &&
      record.tierAdapter?.enforcesNetworkOff?.(ref) === true
    )
  }

  async executeSandbox(
    ref: SandboxRuntimeRef,
    payload: MicrovmExecPayload,
    options?: { signal?: AbortSignal; executionRunId?: string; onFirstOutput?: () => void }
  ): Promise<MicrovmResult> {
    options?.signal?.throwIfAborted()
    const record = this.requireRecord(ref)
    const { personalEgressFenced, personalContentExposed, PersonalEgressDeniedError } =
      await import("@/lib/execution/personal-egress")
    this.observeRunLifetimes()
    await this.provenanceUpdate
    if (options?.executionRunId) await this.retainConsumer(record.sessionId, options.executionRunId)
    const runs = this.consumingRuns.get(record.sessionId) ?? new Set<string>()
    const producers = new Set([
      ...runs,
      ...(options?.executionRunId ? [options.executionRunId] : []),
    ])
    const source: import("@/lib/execution/personal-egress").PersonalEgressContext = producers.size
      ? { personalSources: [...producers].map((executionRunId) => ({ executionRunId })) }
      : {}
    const sticky =
      this.personalNetworkOff.get(record.sessionId)?.has(this.networkBindingKey(record)) === true
    const fenced = sticky || (await personalEgressFenced(source))
    const exposed =
      !sticky &&
      fenced &&
      (cachedPersonalDispatchFence(source) === true || (await personalContentExposed(source)))
    if (exposed) this.rememberNetworkOff(record)
    if (fenced && !sticky && !exposed) {
      // Unknown provenance refuses this call without changing a clean binding.
      if (options?.executionRunId)
        this.consumingRuns.get(record.sessionId)?.delete(options.executionRunId)
      throw new PersonalEgressDeniedError()
    }
    if (fenced) {
      if (
        record.binding.shellTier !== "container" ||
        record.tierAdapter?.enforcesNetworkOff?.(ref) !== true
      )
        throw new PersonalEgressDeniedError()
      payload = { ...payload, request: { ...payload.request, network: "off", networkHosts: [] } }
    }
    if (!record.sandboxEnabled) {
      throw new SandboxRuntimeError(
        "surface-disabled",
        "Sandboxed execution is not enabled for this runtime binding."
      )
    }
    if (record.unplaced?.sandbox) {
      const error = new SandboxRuntimeError(
        "placement-unavailable",
        `The "${record.binding.shellTier}" shell tier could not be placed, and sandboxed execution will not fall back to this machine: ${record.unplaced.sandbox}`
      )
      if (record.binding.shellTier === "microvm") {
        this.recordMicrovmAudit(payload, {
          error,
          durationMs: 0,
          termination: "placement_unavailable",
        })
      } else if (record.binding.shellTier === "container") {
        this.recordTierAudit(payload, {
          tier: "container",
          provider: CONTAINER_AUDIT_PROVIDER,
          error,
          durationMs: 0,
          termination: "placement_unavailable",
        })
      }
      throw error
    }
    // Merge session layered env (`ProjectEnv < Character < Session`) under any
    // per-command overrides at the host execution boundary (F13 / F14), and
    // enforce the read ceiling again on the actual command cwd.
    const mergedCommandEnv =
      record.env && Object.keys(record.env).length > 0
        ? { ...record.env, ...payload.command.env }
        : payload.command.env
    payload = {
      ...payload,
      command:
        mergedCommandEnv === payload.command.env
          ? payload.command
          : { ...payload.command, env: mergedCommandEnv },
      request: clampReadableRequest(
        { ...payload.request, cwd: payload.command.cwd },
        record.policy,
        [...(record.confine?.readable ?? []), ...(record.confine?.writable ?? [])],
        record.workspaceRoot ? [record.workspaceRoot] : []
      ),
    }
    const { runPersonalEgressOperation } = await import("@/lib/execution/personal-egress")
    return runPersonalEgressOperation(
      source,
      async () => {
        switch (record.binding.shellTier) {
          case "os": {
            // On the desktop the Rust `sandbox_exec` command records the audit
            // entry and emits `automation:event`, which the renderer mirrors into
            // Dexie. A host running the tier through its own executor never reaches
            // that code, so it has to record here or the call leaves no trace on
            // that host while the desktop records every one. The predicate is read
            // ONCE and reused for the decision, so a withdrawal racing the call
            // cannot make the row disagree with the route that ran.
            const hostExecuted = getOsSandboxExec() !== null
            if (!hostExecuted) return this.deps.executeOsSandbox(payload)
            const started = Date.now()
            try {
              const result = await this.deps.executeOsSandbox(
                payload,
                options?.onFirstOutput,
                ref === HOST_FALLBACK_RUNTIME_REF ? undefined : ref
              )
              this.recordTierAudit(payload, {
                tier: "os",
                provider: "cognia-sandbox-exec",
                result,
                durationMs: Math.max(result.duration * 1000, Date.now() - started),
              })
              return result
            } catch (error) {
              this.recordTierAudit(payload, {
                tier: "os",
                provider: "cognia-sandbox-exec",
                error,
                durationMs: Date.now() - started,
              })
              throw error
            }
          }
          case "microvm": {
            const adapter = record.tierAdapter
            if (!adapter) {
              throw new SandboxRuntimeError(
                "microvm-unavailable",
                "The bound E2B execution adapter is no longer available; the operation was not run locally."
              )
            }
            // Stamp the session ceiling so the adapter can tell an operator cap it
            // cannot honour from a per-call request that simply needs less than
            // the instance offers.
            const started = Date.now()
            try {
              const result = await adapter.execute(ref, {
                ...payload,
                ...(record.policy
                  ? {
                      ceiling: {
                        ...(record.policy.network ? { network: record.policy.network } : {}),
                        ...(record.policy.maxCpuSeconds
                          ? { maxCpuSeconds: record.policy.maxCpuSeconds }
                          : {}),
                        ...(record.policy.maxMemoryMb
                          ? { maxMemoryMb: record.policy.maxMemoryMb }
                          : {}),
                      },
                    }
                  : {}),
              })
              this.recordMicrovmAudit(payload, {
                result,
                durationMs: Math.max(result.duration, Date.now() - started),
              })
              return result
            } catch (error) {
              this.recordMicrovmAudit(payload, {
                error,
                durationMs: Date.now() - started,
              })
              throw error
            }
          }
          case "container": {
            const adapter = record.tierAdapter
            if (!adapter) {
              throw new SandboxRuntimeError(
                "placement-unavailable",
                "The bound container placement is no longer available; the operation was not run locally."
              )
            }
            // Recheck egress here even for callers that skipped clampRequest.
            // A read target may intentionally sit outside the writable ceiling.
            if (record.policy) {
              payload = {
                ...payload,
                request: {
                  ...payload.request,
                  ...clampNetwork(
                    payload.request.network,
                    payload.request.networkHosts,
                    record.policy
                  ),
                },
              }
            }
            const started = Date.now()
            try {
              // Cancellation is a local capability of the container adapter.
              // Never serialize an AbortSignal into the microVM wire payload.
              options?.signal?.throwIfAborted()
              const operation = options?.signal ? { ...payload, signal: options.signal } : payload
              const result = await adapter.execute(ref, operation)
              this.recordTierAudit(payload, {
                tier: "container",
                provider: CONTAINER_AUDIT_PROVIDER,
                result,
                durationMs: Math.max(result.duration, Date.now() - started),
              })
              return result
            } catch (error) {
              this.recordTierAudit(payload, {
                tier: "container",
                provider: CONTAINER_AUDIT_PROVIDER,
                error,
                durationMs: Date.now() - started,
              })
              throw error
            }
          }
          case "cua-desktop": {
            // Runs the command inside the bound machine via the provider adapter.
            // `preflightMutableTarget` has already established that the connection
            // advertises `workspaceExec`, and the adapter attests the per-call
            // policy against the container's frozen confinement before running
            // anything. A refusal at either point stays a refusal: there is no
            // fallback to this host.
            const row =
              record.lume?.row ?? (await this.requireConnection(record.binding.connectionId))
            const started = Date.now()
            try {
              const exec = await runSandboxConnectionOperation(row, "workspaceExec", {
                signal: options?.signal,
                ...(row.config.provider === "e2b"
                  ? {
                      managedAgent: {
                        sessionKey: record.sessionId,
                        characterId: record.characterId,
                      },
                    }
                  : {}),
                ...(record.lume
                  ? {
                      lumeBinding: record.lume.binding,
                      lumeClient: this.deps.getLumeClient?.() ?? lumeClient,
                    }
                  : {}),
                exec: {
                  argv: payload.command.argv,
                  cwd: record.lume
                    ? lumeLogicalPath(record.lume.root, payload.command.cwd)
                    : payload.command.cwd,
                  env: payload.command.env,
                  stdin: payload.command.stdin ?? undefined,
                  timeoutMs:
                    payload.command.timeout > 0 ? payload.command.timeout * 1000 : undefined,
                  policy: record.lume
                    ? {
                        ...payload.request,
                        readable: payload.request.readable.map((path) =>
                          lumeLogicalPath(record.lume!.root, path)
                        ),
                        writable: payload.request.writable.map((path) =>
                          lumeLogicalPath(record.lume!.root, path)
                        ),
                        targetFiles: payload.request.targetFiles.map((path) =>
                          lumeLogicalPath(record.lume!.root, path)
                        ),
                      }
                    : payload.request,
                },
              })
              if (!exec.exec) {
                throw new SandboxRuntimeError(
                  "surface-disabled",
                  "The bound machine accepted the command but returned no result."
                )
              }
              if (record.lume && exec.exec.vmStopped) this.retireRecord(ref)
              const result: MicrovmResult = {
                exit_code: exec.exec.exitCode,
                stdout: exec.exec.stdout,
                stderr: exec.exec.stderr,
                duration: exec.exec.durationMs,
                timed_out: exec.exec.timedOut,
                ...(exec.exec.stdoutTruncated ? { stdout_truncated: true } : {}),
                ...(exec.exec.stderrTruncated ? { stderr_truncated: true } : {}),
              }
              this.recordTierAudit(payload, {
                tier: "cua-desktop",
                provider: row.provider,
                result,
                durationMs: Math.max(result.duration, Date.now() - started),
              })
              return result
            } catch (error) {
              this.recordTierAudit(payload, {
                tier: "cua-desktop",
                provider: row.provider,
                error,
                durationMs: Date.now() - started,
              })
              throw error
            }
          }
        }
      },
      !fenced && payload.tool === "sandbox_bash",
      fenced
    )
  }

  async fileOperation(
    ref: SandboxRuntimeRef,
    request: SandboxFileRequest,
    options?: { signal?: AbortSignal }
  ): Promise<SandboxFileResult | undefined> {
    const record = this.requireRecord(ref)
    if (record.binding.shellTier === "cua-desktop" && !record.lume) {
      const row = await this.requireConnection(record.binding.connectionId)
      if (row.config.provider === "e2b") {
        if (!record.sandboxEnabled || record.unplaced?.sandbox)
          throw new SandboxRuntimeError(
            "surface-disabled",
            "managed_desktop_file_surface_unavailable"
          )
        await requireManagedDesktopDelegation(row, record.sessionId, record.characterId)
        assertSandboxOperationAllowed(
          operationContext(row),
          request.kind === "read" ? "workspaceRead" : "workspaceExec"
        )
        // Typed callers may skip the tools' clampRequest. The guest's
        // no-follow file API enforces the home floor; preserve the frozen
        // session's narrower ceiling here as well, without inventing a cwd
        // from the requested path and thereby widening the read scope.
        const filePath = request.path.startsWith("/") ? request.path : `/home/cua/${request.path}`
        requireManagedPolicy(
          row.config,
          request.kind === "write" ? { targetFiles: [filePath] } : { readable: [filePath] }
        )
        if (request.kind === "write") {
          this.assertWritablePath(ref, filePath)
          if (
            record.confine?.writable !== undefined &&
            !record.confine.writable.some((root) => isPathUnderRoot(filePath, root))
          )
            throw new Error("managed_desktop_file_write_ceiling")
        } else {
          const scope = clampReadableRequest<{ readable: string[]; readableRoots?: string[] }>(
            { readable: [filePath] },
            record.policy,
            [...(record.confine?.readable ?? []), ...(record.confine?.writable ?? [])],
            record.workspaceRoot ? [record.workspaceRoot] : []
          )
          if (
            scope.readableRoots &&
            !scope.readableRoots.some((root) => isPathUnderRoot(filePath, root))
          )
            throw new Error("sandbox: file is outside the configured readable roots")
        }
        const ceiling = 8 * 1024 * 1024
        const content =
          request.kind === "write" ? new TextEncoder().encode(request.content) : undefined
        if (content && content.length > ceiling) throw new Error("managed_desktop_operation_limit")
        options?.signal?.throwIfAborted()
        const common = {
          connectionId: row.id,
          expectedContainerId: row.id,
          path: request.path,
          sessionKey: record.sessionId,
          characterId: record.characterId,
        }
        let reply: SandboxFileInfo | SandboxFileDownload
        if (content && request.kind === "write") {
          const encoded: string[] = []
          for (let offset = 0; offset < content.length; offset += 48 * 1024)
            encoded.push(encodeBase64(content.subarray(offset, offset + 48 * 1024)))
          reply = await localTransport.call<SandboxFileInfo>("cua_sandbox_upload_file", {
            ...common,
            token: "delegated-agent",
            dataBase64: encoded.join(""),
            expectedHash: request.expectedHash,
          })
        } else
          reply = await localTransport.call<SandboxFileDownload>(
            "cua_sandbox_download_file",
            common
          )
        options?.signal?.throwIfAborted()
        if (
          reply.path !== request.path ||
          !Number.isSafeInteger(reply.size) ||
          reply.size < 0 ||
          reply.size > ceiling
        )
          throw new Error("managed_desktop_file_integrity")
        const encoded = "dataBase64" in reply ? reply.dataBase64 : undefined
        if (encoded !== undefined && encoded.length > 4 * Math.ceil(ceiling / 3))
          throw new Error("managed_desktop_file_integrity")
        const bytes = content ?? decodeBase64(encoded ?? "")
        const hash = Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)),
          (byte) => byte.toString(16).padStart(2, "0")
        ).join("")
        if (reply.size !== bytes.length || reply.sha256 !== hash)
          throw new Error("managed_desktop_file_integrity")
        return request.kind === "write"
          ? { hash }
          : { content: new TextDecoder("utf-8", { fatal: true }).decode(bytes), hash }
      }
    }
    if (!record.lume) return undefined
    if (!record.sandboxEnabled || record.unplaced?.sandbox)
      throw new SandboxRuntimeError("surface-disabled", "lume_file_surface_unavailable")
    if (request.kind === "write") this.assertWritablePath(ref, request.path)
    const path = lumeLogicalPath(record.lume.root, request.path)
    const bytes =
      request.kind === "write" ? new TextEncoder().encode(request.content) : new Uint8Array()
    if (bytes.byteLength > 8 * 1024 * 1024) throw new Error("lume_file_limit")
    let binary = ""
    for (let offset = 0; offset < bytes.length; offset += 8192)
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
    const reply = await (this.deps.getLumeClient?.() ?? lumeClient).file(
      record.lume.binding,
      request.kind === "read"
        ? { kind: "read", path }
        : { kind: "write", path, expected_hash: request.expectedHash ?? null },
      btoa(binary),
      options?.signal
    )
    if (request.kind === "write") return { hash: reply.result.hash }
    const decoded = Uint8Array.from(atob(reply.dataBase64), (character) => character.charCodeAt(0))
    return {
      content: new TextDecoder("utf-8", { fatal: true }).decode(decoded),
      hash: reply.result.hash,
    }
  }

  clampRequest<T extends MicrovmExecPayload["request"]>(ref: SandboxRuntimeRef, request: T): T {
    const record = this.requireRecord(ref)
    return clampPolicyRequest(
      request,
      record.policy,
      [...(record.confine?.readable ?? []), ...(record.confine?.writable ?? [])],
      record.workspaceRoot ? [record.workspaceRoot] : []
    )
  }

  /** An interactive preview belongs to the local TUI workspace. A remote,
   * unplaced or superseded runtime cannot authorize a local browser. */
  localPreviewRoot(
    sessionId: string,
    ref: SandboxRuntimeRef,
    hostname?: string
  ): string | undefined {
    if (this.activeRefForSession(sessionId) !== ref) return undefined
    const record = this.requireRecord(ref)
    if (
      record.sessionId !== sessionId ||
      record.unplaced ||
      record.binding.shellTier !== "os" ||
      record.binding.computerTarget !== "local"
    )
      return undefined
    if (hostname && record.sandboxEnabled) {
      if (
        clampNetwork("allowlist", [hostname], record.policy ?? { network: "off" }).network === "off"
      )
        return undefined
      if (
        record.confine?.network &&
        clampNetwork("allowlist", [hostname], {
          network: record.confine.network,
          networkAllowlist: record.confine.networkHosts,
        }).network === "off"
      )
        return undefined
    }
    return record.workspaceRoot
  }

  /** Copy the frozen write ceiling for native canonicalization at process launch. */
  writableRootsFor(ref: SandboxRuntimeRef): readonly string[] | undefined {
    const roots = this.requireRecord(ref).policy?.writableRoots
    return roots?.length ? [...roots] : undefined
  }

  assertWritablePath(ref: SandboxRuntimeRef, path: string, label = "path"): void {
    const roots = this.requireRecord(ref).policy?.writableRoots ?? []
    if (roots.length > 0 && !roots.some((root) => isPathUnderRoot(path, root))) {
      throw new Error(
        `sandbox: ${label} '${path}' is outside the configured writable roots — widen ` +
          "Settings → Sandbox writable roots or choose a path inside them."
      )
    }
  }

  releaseSession(sessionId: string): Promise<void> {
    this.consumingRuns.delete(sessionId)
    for (const record of this.records.values()) {
      if (record.sessionId === sessionId) this.stopLumeHeartbeat(record.ref)
    }
    if (sessionId === HOST_FALLBACK_SESSION_ID) return Promise.resolve()
    const existing = this.releases.get(sessionId)
    if (existing) return existing
    this.closedSessions.add(sessionId)
    this.activeBySession.delete(sessionId)
    this.cancelPendingBindings(sessionId)
    const release = this.releaseSessionResources(sessionId)
    this.releases.set(sessionId, release)
    const settled = () => {
      if (this.releases.get(sessionId) === release) this.releases.delete(sessionId)
    }
    void release.then(settled, settled)
    return release
  }

  private async releaseSessionResources(sessionId: string): Promise<void> {
    await Promise.allSettled(
      [...(this.bindingAttempts.get(sessionId) ?? [])].map((attempt) => attempt.promise)
    )
    const previouslyRetired = [...this.cleanupByRef.values()].filter(
      (record) => record.sessionId === sessionId
    )
    // A best-effort rebind retirement may still be settling when deletion
    // arrives. Observe that attempt first, then retry the retained ledger
    // entry below instead of treating the already-known failure as the
    // deletion attempt itself.
    await Promise.allSettled(
      previouslyRetired.map((record) => this.cleanupInFlight.get(record.ref) ?? Promise.resolve())
    )
    const owned = [...this.records.values()].filter((record) => record.sessionId === sessionId)
    for (const record of owned) {
      this.records.delete(record.ref)
      if (record.binding.shellTier === "os") releaseOsSandbox(record.ref)
      if (record.lume || (adapterTier(record.binding.shellTier) && record.tierAdapter?.release)) {
        this.cleanupByRef.set(record.ref, record)
      }
    }
    const pending = [...this.cleanupByRef.values()].filter(
      (record) => record.sessionId === sessionId
    )
    const settled = await Promise.allSettled(
      pending.map((record) => this.releaseCleanupRecord(record))
    )
    const failures = settled.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason] : []
    )
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        `Sandbox runtime for session "${sessionId}" could not release every provider resource.`
      )
    }
    // Nothing left to clean up — drop the tombstone so the set cannot grow
    // once per session id for the lifetime of the process.
    this.personalNetworkOff.delete(sessionId)
    this.closedSessions.delete(sessionId)
  }

  private releaseCleanupRecord(record: RuntimeRecord): Promise<void> {
    this.stopLumeHeartbeat(record.ref)
    const existing = this.cleanupInFlight.get(record.ref)
    if (existing) return existing
    const release = record.lume
      ? () => (this.deps.getLumeClient?.() ?? lumeClient).unbind(record.lume!.binding)
      : record.tierAdapter?.release
    if (!release) {
      this.cleanupByRef.delete(record.ref)
      return Promise.resolve()
    }
    const pending = Promise.resolve()
      .then(() => release.call(record.tierAdapter, record.ref))
      .then(() => {
        this.cleanupByRef.delete(record.ref)
      })
      .finally(() => {
        if (this.cleanupInFlight.get(record.ref) === pending) {
          this.cleanupInFlight.delete(record.ref)
        }
      })
    this.cleanupInFlight.set(record.ref, pending)
    return pending
  }

  private stopLumeHeartbeat(ref: SandboxRuntimeRef): void {
    const timer = this.lumeHeartbeats.get(ref)
    if (timer !== undefined) clearInterval(timer)
    this.lumeHeartbeats.delete(ref)
  }

  private startLumeHeartbeat(record: RuntimeRecord): void {
    const binding = record.lume!.binding
    let pending = false
    const timer = setInterval(() => {
      if (
        pending ||
        this.records.get(record.ref) !== record ||
        this.activeBySession.get(record.sessionId) !== record.ref ||
        this.closedSessions.has(record.sessionId)
      )
        return
      pending = true
      void (this.deps.getLumeClient?.() ?? lumeClient)
        .renew(binding)
        .catch(() => {
          if (this.activeBySession.get(record.sessionId) === record.ref)
            this.activeBySession.delete(record.sessionId)
          this.retireRecord(record.ref)
        })
        .finally(() => {
          pending = false
        })
    }, 5_000)
    if (typeof timer === "object" && "unref" in timer) timer.unref()
    this.lumeHeartbeats.set(record.ref, timer)
  }

  private recordMicrovmAudit(
    payload: MicrovmExecPayload,
    outcome: {
      result?: MicrovmResult
      error?: unknown
      durationMs: number
      termination?: string
    }
  ): void {
    this.recordTierAudit(payload, { tier: "microvm", provider: "e2b", ...outcome })
  }

  /**
   * Persist one sandbox call to the shared audit surface.
   *
   * On the desktop the OS tier is audited in Rust: `sandbox_exec` records an
   * `AuditEntry` and emits `automation:event`, which the renderer mirrors into
   * Dexie. A host that runs the tier through its own executor never reaches
   * that code, so before this the CLI executed confined commands and left no
   * trace anywhere, while the desktop recorded every one. An audit surface that
   * covers one host and not another is not an audit surface.
   */
  private recordTierAudit(
    payload: MicrovmExecPayload,
    outcome: {
      tier: string
      provider: string
      result?: MicrovmResult
      error?: unknown
      durationMs: number
      termination?: string
    }
  ): void {
    const result = outcome.result
    const termination =
      outcome.termination ??
      (outcome.error
        ? "provider_error"
        : result?.timed_out
          ? "timeout"
          : result?.exit_code === 0
            ? "completed"
            : "exit_nonzero")
    const reason = [
      `tier=${outcome.tier}`,
      `provider=${outcome.provider}`,
      `termination=${termination}`,
      `requested_timeout_seconds=${payload.command.timeout}`,
      `timeout=${result?.timed_out ?? false}`,
      `stdout_truncated=${result?.stdout_truncated ?? false}`,
      `stderr_truncated=${result?.stderr_truncated ?? false}`,
      `exit_code=${result?.exit_code ?? "none"}`,
    ].join(";")
    const row: AutomationAuditLogRow = {
      id: globalThis.crypto?.randomUUID?.() ?? `sandbox-audit:${Date.now()}-${Math.random()}`,
      ts: Date.now(),
      surface: "sandbox",
      pluginId: "cognia-sandboxed-tools",
      command: payload.tool,
      processName: `${outcome.tier}:${outcome.provider}`,
      windowTitle: payload.command.cwd,
      decision: outcome.error ? "deny" : "allow",
      reason,
      durationMs: outcome.durationMs,
      error:
        outcome.error instanceof Error
          ? outcome.error.message
          : outcome.error == null
            ? null
            : String(outcome.error),
    }
    void this.deps.recordAudit?.(row).catch((error) => {
      console.warn("sandbox audit persist failed", { tier: outcome.tier, error })
    })
  }

  /**
   * The ref currently bound for `sessionId`, if any. For rails that dispatch
   * plugin tools without a send envelope to carry the ref (the CLI) but do
   * own a session id. A turn bound with {@link bindUnsandboxedSession} has none:
   * it chose no placement for a caller to follow.
   */
  activeRefForSession(sessionId: string | null | undefined): SandboxRuntimeRef | undefined {
    const ref = this.toolPlacementForSession(sessionId)
    const record = ref ? this.records.get(ref) : undefined
    return record && !record.sandboxEnabled && !record.computerUseEnabled ? undefined : ref
  }

  /**
   * Where the plugin tools of `sessionId` run now, for the seam that invokes
   * them. Nothing here means the conversation's turn is gone.
   */
  toolPlacementForSession(sessionId: string | null | undefined): SandboxRuntimeRef | undefined {
    return sessionId ? this.activeBySession.get(sessionId) : undefined
  }

  /**
   * File OCR uses the desktop binary reader. A sandboxed turn must never fall
   * through to that reader; its file policy and placement may be different.
   */
  desktopFileOcrRoot(ref: SandboxRuntimeRef): string | null | undefined {
    const record = this.requireRecord(ref)
    return record.sandboxEnabled ? null : record.workspaceRoot
  }

  /**
   * Test-only — drop every binding without touching provider resources. The
   * module singleton outlives an individual Jest test, so without this a
   * binding left behind by one test is matched by the fingerprint fast-path in
   * the next and the second test silently exercises the first one's record.
   */
  __resetForTesting(): void {
    for (const ref of this.lumeHeartbeats.keys()) this.stopLumeHeartbeat(ref)
    for (const sessionId of this.bindingAttempts.keys()) this.cancelPendingBindings(sessionId)
    this.consumingRuns.clear()
    this.personalNetworkOff.clear()
    this.bindingAttempts.clear()
    this.releases.clear()
    this.pendingBinds.clear()
    this.activeBySession.clear()
    this.records.clear()
    this.cleanupByRef.clear()
    this.cleanupInFlight.clear()
    this.closedSessions.clear()
    this.records.set(HOST_FALLBACK_RUNTIME_REF, HOST_FALLBACK_RECORD)
  }

  /**
   * The host's word that `ref` runs its sandboxed tools in an isolated
   * placement (ADR-0224 A7), or null. Only the session's current generation of
   * a placed `microvm` or `container` tier qualifies: its preflight succeeded
   * and its adapter runs every sandboxed call or refuses it. The host OS tier, an unplaced
   * record, a retired generation and the fallback record never do. A
   * placement lost after this answer still cannot run anything on this
   * machine, because an unplaced record refuses instead of falling back.
   */
  attest(
    ref: SandboxRuntimeRef | undefined,
    now: number = Date.now()
  ): SandboxAttestationV1 | null {
    if (!ref || ref === HOST_FALLBACK_RUNTIME_REF) return null
    const record = this.records.get(ref)
    if (!record || !record.sandboxEnabled || record.unplaced?.sandbox) return null
    const tier = record.binding.shellTier
    if ((tier !== "microvm" && tier !== "container") || !record.tierAdapter) return null
    if (this.activeBySession.get(record.sessionId) !== ref) return null
    return { schemaVersion: 1, tier, verifiedAt: now }
  }

  private requireRecord(ref: SandboxRuntimeRef): RuntimeRecord {
    const record = this.records.get(ref)
    if (!record || this.closedSessions.has(record.sessionId)) {
      throw new SandboxRuntimeError(
        "runtime-released",
        "The sandbox runtime binding is missing or has already been released."
      )
    }
    return record
  }

  private async requireConnection(id: string | undefined): Promise<SandboxConnectionRow> {
    if (!id) {
      throw new SandboxRuntimeError(
        "invalid-binding",
        "The sandbox runtime requires a bound connection, but none was selected."
      )
    }
    const row = await this.deps.getConnection(id)
    if (!row) {
      throw new SandboxRuntimeError(
        "target-not-found",
        `Sandbox connection "${id}" no longer exists.`
      )
    }
    return row
  }

  private async preflightMutableTarget(
    input: BindSandboxSessionInput
  ): Promise<SandboxConnectionRow | undefined> {
    const needsGui = input.computerUseEnabled && input.binding.computerTarget === "bound"
    const needsExec = input.sandboxEnabled && input.binding.shellTier === "cua-desktop"
    if (!needsGui && !needsExec) return
    let row = await this.requireConnection(input.binding.connectionId)
    if (row.config.provider === "e2b")
      await requireManagedDesktopDelegation(row, input.sessionId, input.characterId)
    if (row.config.provider === "lume") {
      const diagnostic = await (this.deps.getLumeClient?.() ?? lumeClient).diagnose()
      const current = diagnostic.resources.find((resource) => resource.connectionId === row.id)
      if (!current) throw new SandboxRuntimeError("placement-unavailable", "lume_resource_missing")
      row = projectLumeResource(current, diagnostic.enabled, row)
    }
    if (needsGui) {
      assertSandboxOperationAllowed(operationContext(row), "gui")
    }
    if (needsExec) {
      // The tier is available only for a connection whose provider actually
      // carries workspace execution. `assertSandboxOperationAllowed` refuses
      // with `unsupported-operation` otherwise, which is still the whole
      // answer for cua-cloud and lume: they have no adapter at all.
      assertSandboxOperationAllowed(operationContext(row), "workspaceExec")
    }
    return row
  }
}

function makeRuntimeRef(): SandboxRuntimeRef {
  return `sandbox-runtime:${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`}`
}

/** Host source paths are logical guest workspace paths, never SSH commands. */
export function lumeLogicalPath(root: string, path: string): string {
  if (path === root || path === ".") return "."
  if (!isPathUnderRoot(path, root))
    throw new SandboxRuntimeError("placement-unavailable", "lume_workspace_path_outside_binding")
  const logical = path.slice(root.length).replace(/^\//, "")
  if (!logical || logical.split("/").some((part) => !part || part === ".." || part === "."))
    throw new SandboxRuntimeError("placement-unavailable", "lume_workspace_path_invalid")
  return logical
}

function defaultMicrovmAdapter(): MicrovmExecAdapter | null {
  return getMicrovmExec()
}

async function executeOsSandbox(
  payload: MicrovmExecPayload,
  onFirstOutput?: () => void,
  runtimeRef?: SandboxRuntimeRef
): Promise<MicrovmResult> {
  const hostExecutor = getOsSandboxExec()
  if (!osSandboxExecOverride && hostExecutor?.acceptsTextStdin) {
    return runtimeRef
      ? hostExecutor.execute(payload, onFirstOutput, runtimeRef)
      : hostExecutor.execute(payload, onFirstOutput)
  }
  const osPayload = {
    ...payload,
    command: {
      ...payload.command,
      stdin:
        payload.command.stdin == null
          ? null
          : Array.from(new TextEncoder().encode(payload.command.stdin)),
    },
  }
  if (osSandboxExecOverride) {
    return osSandboxExecOverride(osPayload as unknown as MicrovmExecPayload)
  }
  // A Node host (the CLI, the supervised brain) registers an executor at
  // bootstrap because `transport.call("sandbox_exec")` is a Tauri `invoke` and
  // its stdio transport refuses the name outright. Preferring the registered
  // one is the whole difference between the OS tier existing on that host and
  // not. The desktop registers none and keeps the `invoke` path.
  if (hostExecutor) {
    return hostExecutor.execute(osPayload as unknown as MicrovmExecPayload, onFirstOutput)
  }
  try {
    return await transport.call<MicrovmResult>(
      "sandbox_exec",
      osPayload as unknown as Record<string, unknown>
    )
  } catch (error) {
    // The sandboxed tools are offered on every host that could have a backend,
    // because whether one is present is a runtime fact and a plugin manifest
    // can only state a static one. A host with neither the Tauri command nor a
    // registered executor lands here, and `tauri-only command from web mode:
    // sandbox_exec` explains nothing to whoever reads the tool result. Naming
    // the missing thing is the difference between a refusal a user can act on
    // and one that reads like a bug.
    throw new SandboxRuntimeError(
      "placement-unavailable",
      `This host has no OS sandbox backend, so the call was refused rather than run unconfined. ` +
        `The desktop app provides one; the cognia-agent CLI provides one through its ` +
        `cognia-sandbox-exec helper. Underlying error: ${
          error instanceof Error ? error.message : String(error)
        }`
    )
  }
}

async function recordSandboxAudit(row: AutomationAuditLogRow): Promise<void> {
  const { recordAuditRow } = await import("@/lib/automation/audit")
  await recordAuditRow(row)
}

let osSandboxExecOverride: ((payload: MicrovmExecPayload) => Promise<MicrovmResult>) | undefined

/** Test-only seam scoped to sandbox execution; avoids replacing host-wide IPC. */
export function __setSandboxOsExecForTesting(
  execute: ((payload: MicrovmExecPayload) => Promise<MicrovmResult>) | undefined
): void {
  osSandboxExecOverride = execute
}

export const sandboxSessionRuntime = new SandboxSessionRuntime({
  getConnection: getSandboxConnection,
  getMicrovmAdapter: defaultMicrovmAdapter,
  getContainerAdapter: getContainerExec,
  executeOsSandbox,
  makeRef: makeRuntimeRef,
  recordAudit: recordSandboxAudit,
})

registerSessionReleaseHook((sessionId) => sandboxSessionRuntime.releaseSession(sessionId))

/**
 * Follow a working directory rewritten after `resolveSendOptions` bound the
 * session: a task lease swaps the checkout for its execution alias. A
 * `container` or `microvm` placement mounts the root it was bound with, so it
 * has to move with the turn (ADR-0224 A8). Unchanged options when nothing is
 * bound or the root did not move.
 */
export async function rebindSendOptionsWorkspace<
  T extends { sandboxRuntimeRef?: SandboxRuntimeRef; cwd?: string },
>(options: T): Promise<T> {
  if (!options.sandboxRuntimeRef) return options
  const ref = await sandboxSessionRuntime.rebindWorkspaceRoot(
    options.sandboxRuntimeRef,
    options.cwd
  )
  return ref === options.sandboxRuntimeRef ? options : { ...options, sandboxRuntimeRef: ref }
}

/** Test-only — wipe every binding held by the module singleton. */
export function __resetSandboxSessionRuntimeForTesting(): void {
  sandboxSessionRuntime.__resetForTesting()
  osSandboxExecOverride = undefined
}
