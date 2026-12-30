/**
 * Frontend orchestrator for running project environment setup, action, and
 * bootstrap scripts on the active desktop or remote execution host.
 *
 * Handles secret preflight, setup fingerprint reuse, mise tool planning, port
 * lease acquisition, and cancellation across host routes. The Host gives each
 * directory's runs their turns and tells equal setups apart from new ones.
 */

import {
  runPersonalEgressOperation,
  PersonalEgressDeniedError,
} from "@/lib/execution/personal-egress"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import {
  assertBootstrapEnvironment,
  prepareBootstrapExecution,
  BootstrapAgentValidationError,
  type BootstrapValidationCode,
} from "./bootstrap-agent"
import { resolveBootstrapSystemPrompt } from "./bootstrap-prompts"
import { ensureExecutionPortLease } from "@/lib/task-workspace/execution-port-lease"
import { sha256Hex } from "@/lib/data/crypto"
import { readWorkspaceFile, statWorkspaceFile } from "@/lib/files/workspace-fs"
import {
  HostConsentRequiredError,
  issueHostAdminLease,
  type HostAdminLease,
} from "@/lib/tauri/admin-lease"
import { listEnvironmentRuns, recordEnvironmentRun } from "@/lib/db/project-environments"
import type {
  ProjectEnvironment,
  ProjectEnvironmentAction,
  ProjectEnvironmentOs,
  ProjectEnvironmentRun,
  ProjectEnvironmentScript,
} from "@cognia/plugin-contract/types/project-environment"
import {
  planMiseStep,
  type MiseStepNotice,
  type MiseStepPlan,
  type MiseStepPlanDeps,
} from "@/lib/workspace/mise-step"
import {
  captureEnvironmentHostRoute,
  ExecutionRouteChangedError,
  type EnvironmentHostRoute,
} from "./host-route"
import { preflightProjectSecrets } from "./project-secrets"
import {
  computeSetupFingerprint,
  effectiveSetupReuse,
  latestSetupRun,
  recordAllowsReuse,
  setupOutputsPresent,
  setupSignature,
  type SetupReuseIo,
} from "./setup-reuse"

/**
 * How long an action or one step of a setup (an accepted `mise install`, then
 * the script) may run when the caller names no limit. The Host's own default is
 * 30 seconds, which an ordinary dependency install or test run exceeds.
 */
export const SCRIPT_TIMEOUT_SECS = 30 * 60

export interface ProjectEnvironmentExecutionResult {
  success: boolean
  bypassed: boolean
  exitCode?: number
  stdout?: string
  stderr?: string
  /** True when the Host truncated stdout at its capture limit. */
  stdoutTruncated?: boolean
  /** True when the Host truncated stderr at its capture limit. */
  stderrTruncated?: boolean
  /** True when execution stopped due to timeout. */
  timedOut?: boolean
  /** True when the Host confirmed that the stop ended the run. */
  cancelled?: boolean
  /** Nothing ran yet: a person at the Host has to approve this device first. */
  needsApproval?: HostConsentRequiredError
  /** A stop was asked for and nothing is known of it: the script may still run on the Host. */
  stopUnconfirmed?: boolean
  error?: string
  bootstrapValidationCode?: BootstrapValidationCode
  /** Setup was skipped: the last setup in this root succeeded with the same fingerprint. */
  reused?: boolean
  /** Setup was satisfied by an identical one the Host ran for another request. */
  joined?: boolean
  /** There is no script and nothing else to do, so nothing ran and nothing is recorded. */
  nothingToRun?: boolean
  /** What setup chose not to do and why, e.g. a `mise install` it skipped. */
  notices?: MiseStepNotice[]
}

/** The Host's answer about one run (`EnvironmentRun` in `project_environment.rs`). */
export interface NativeEnvironmentResult {
  stdout: string
  stderr: string
  exit_code: number | null
  timed_out: boolean
  cancelled?: boolean
  stdout_truncated?: boolean
  stderr_truncated?: boolean
  /** Waiting for its turn or running: ask again. */
  pending?: boolean
  /** `mise install` did not succeed, so the script never started. */
  ended_in_mise?: boolean
  /** Why `mise install` installed nothing. */
  mise_notice?: MiseStepNotice
  /** Nothing ran: this equal setup of the directory had just succeeded. */
  same_setup?: string
}

const CANCELLED_RUN: NativeEnvironmentResult = {
  stdout: "",
  stderr: "",
  exit_code: null,
  timed_out: false,
  cancelled: true,
}

export interface ExecuteProjectEnvironmentInput {
  environment: ProjectEnvironment
  /** Host-held producer; never read from script arguments. */
  credentialContext?: PersonalCredentialContext
  executionRoot: string
  scope: "local" | "managedWorktree"
  surface: "interactive" | "scheduled"
  actionId?: string
  bypassOnFailure?: boolean
  timeoutSecs?: number
  /** Run setup even when an earlier one could be reused or joined (the manual "Run setup"). */
  force?: boolean
  /** Cancel an in-flight setup or action on the execution Host. */
  signal?: AbortSignal
  /** The Host has not confirmed a requested stop yet; it is asked again until the run ends. */
  onStopUnconfirmed?: () => void
}

export function resolveEnvironmentScript(
  script: ProjectEnvironmentScript,
  os: ProjectEnvironmentOs
): string {
  return script.byOs?.[os]?.trim() || script.default.trim()
}

function selectAction(
  environment: ProjectEnvironment,
  actionId: string | undefined
): ProjectEnvironmentAction | undefined {
  if (!actionId) return undefined
  const action = environment.actions.find((candidate) => candidate.id === actionId)
  if (!action) throw new Error(`Unknown project environment action: ${actionId}`)
  return action
}

function createUniqueId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID()
  }
  return `env-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function cancelledResult(isAction: boolean): ProjectEnvironmentExecutionResult {
  return {
    success: false,
    bypassed: false,
    cancelled: true,
    error: isAction
      ? "Project environment action was cancelled"
      : "Project environment setup was cancelled",
  }
}

/** Runs setup or a reusable action without ever loading secret values in JS. */
export async function executeProjectEnvironment(
  input: ExecuteProjectEnvironmentInput
): Promise<ProjectEnvironmentExecutionResult> {
  if (!input.environment.isEnabled) {
    return { success: true, bypassed: false }
  }
  if (input.surface === "scheduled" && input.bypassOnFailure) {
    return {
      success: false,
      bypassed: false,
      error: "Scheduled project environment setup cannot be bypassed",
    }
  }

  const action = selectAction(input.environment, input.actionId)
  const script = action?.script ?? input.environment.setupScript
  if (input.signal?.aborted) {
    return cancelledResult(Boolean(action))
  }

  const route = captureEnvironmentHostRoute()
  try {
    // `mise install` belongs to setup, never to an action (ADR-0147, 2026-11-08
    // amendment): it runs ahead of the setup script when the user accepted it
    // for this root's exact mise files.
    const mise: MiseStepPlan = action
      ? { step: null, notices: [] }
      : await planMiseForRoute(input, route)
    if (
      !(input.environment.bootstrapAgent?.enabled && !action) &&
      !mise.step &&
      !hasScript(script)
    ) {
      return {
        success: true,
        bypassed: false,
        nothingToRun: true,
        ...(mise.notices.length ? { notices: mise.notices } : {}),
      }
    }
    if (action) return await runScript(input, script, route, { recordInitialization: false })
    return await runSetup(input, route, mise)
  } catch (cause) {
    if (cause instanceof ExecutionRouteChangedError) {
      return { success: false, bypassed: false, error: cause.message }
    }
    throw cause
  } finally {
    route.release()
  }
}

function hasScript(script: ProjectEnvironmentScript): boolean {
  return Boolean(
    script.default.trim() || Object.values(script.byOs ?? {}).some((value) => value?.trim())
  )
}

/** Production lookups for the mise step: this root's files, the workspace row, its trust. */
const miseStepDeps: MiseStepPlanDeps = {
  readFile: (root, relPath) => readWorkspaceFile(root, relPath),
  sha256Hex,
  acceptedIds: async (projectId) => {
    const { getAllProjects } = await import("@/lib/db/projects")
    const project = (await getAllProjects()).find((candidate) => candidate.id === projectId)
    return project ? (project.workspaceProvisioning?.accepted ?? []) : null
  },
  restricted: async (projectId) => {
    const [{ getAllProjects }, { isWorkspaceRestricted }] = await Promise.all([
      import("@/lib/db/projects"),
      import("@/lib/workspace/trust-gate"),
    ])
    const project = (await getAllProjects()).find((candidate) => candidate.id === projectId)
    if (!project) return true
    return isWorkspaceRestricted(project)
  },
}

function miseStepDepsFor(route: EnvironmentHostRoute): MiseStepPlanDeps {
  return {
    ...miseStepDeps,
    readFile: async (root, relPath) => {
      route.assertCurrent()
      return readWorkspaceFile(root, relPath, undefined, route.transport)
    },
    restricted: async (projectId) => {
      route.assertCurrent()
      return miseStepDeps.restricted(projectId)
    },
  }
}

async function planMiseForRoute(
  input: ExecuteProjectEnvironmentInput,
  route: EnvironmentHostRoute
): Promise<MiseStepPlan> {
  return planMiseStep(
    { executionRoot: input.executionRoot, projectId: input.environment.projectId },
    miseStepDepsFor(route)
  ).catch((cause) => {
    if (cause instanceof ExecutionRouteChangedError) throw cause
    return { step: null, notices: [] }
  })
}

// ---------------------------------------------------------------------------
// Setup: skipped when unchanged, answered by an equal one that just succeeded
// ---------------------------------------------------------------------------

type SetupReuse = ReturnType<typeof effectiveSetupReuse>

/** What a setup would do with the directory as it is now. */
interface SetupPlan {
  mise: MiseStepPlan
  reuse: SetupReuse
  signature: string
  /** Absent when reuse is off or an input could not be read. */
  fingerprint?: string
  /** Equal for setups that do the same. Absent when that cannot be told. */
  key?: string
}

async function planSetup(
  input: ExecuteProjectEnvironmentInput,
  route: EnvironmentHostRoute,
  mise: MiseStepPlan
): Promise<SetupPlan> {
  const reuse = withMiseInputs(effectiveSetupReuse(input.environment), mise)
  // The mise files are part of what this setup does: a different accepted
  // content is a different setup, for joining and for reuse alike.
  const signature =
    setupSignature(input.environment) + (mise.step ? `\u0000mise:isolated:${mise.step.digest}` : "")
  if (!reuse) return { mise, reuse, signature, key: await sha256Hex(signature) }
  const fingerprint = await computeSetupFingerprint(
    signature,
    input.executionRoot,
    reuse,
    setupReuseIoFor(route),
    input.environment.keyringReferences
  ).catch((cause) => {
    if (cause instanceof ExecutionRouteChangedError) throw cause
    return undefined
  })
  return { mise, reuse, signature, ...(fingerprint ? { fingerprint, key: fingerprint } : {}) }
}

async function outputsPresent(
  input: ExecuteProjectEnvironmentInput,
  route: EnvironmentHostRoute,
  reuse: NonNullable<SetupReuse>
): Promise<boolean> {
  return setupOutputsPresent(input.executionRoot, reuse, setupReuseIoFor(route)).catch((cause) => {
    if (cause instanceof ExecutionRouteChangedError) throw cause
    return false
  })
}

async function runSetup(
  input: ExecuteProjectEnvironmentInput,
  route: EnvironmentHostRoute,
  mise: MiseStepPlan
): Promise<ProjectEnvironmentExecutionResult> {
  let plan: SetupPlan
  try {
    assertBootstrapEnvironment(input.environment)
    plan = await planSetup(input, route, mise)
  } catch (validationError) {
    if (validationError instanceof ExecutionRouteChangedError) throw validationError
    // Invalid imported config must reach the normal recorded failure path,
    // even if it carries a matching historic fingerprint.
    return runScript(input, input.environment.setupScript, route, {
      recordInitialization: true,
      validationError,
    })
  }
  const { fingerprint, reuse } = plan
  const bootstrap = input.environment.bootstrapAgent?.enabled === true
  let bootstrapInvalidated = false
  if (reuse && (fingerprint || bootstrap) && !input.force) {
    const record = latestSetupRun(await listEnvironmentRuns(input.environment.id), {
      hostKey: route.hostKey,
      executionRoot: input.executionRoot,
      scope: input.scope,
    })
    const present = await outputsPresent(input, route, reuse)
    if (bootstrap) {
      bootstrapInvalidated =
        !fingerprint ||
        !present ||
        (record !== null && record.status !== "succeeded") ||
        (record?.status === "succeeded" &&
          (record.fingerprint !== fingerprint || record.hostKey !== route.hostKey))
    } else if (
      route.cacheable &&
      fingerprint &&
      recordAllowsReuse(record, fingerprint, route.hostKey) &&
      present
    ) {
      // Not written to the history: the history records setups that ran, and
      // a reuse on every turn would push those out of its 100-entry window.
      return {
        success: true,
        bypassed: false,
        exitCode: record?.exitCode,
        reused: true,
        ...(mise.notices.length ? { notices: mise.notices } : {}),
      }
    }
  }
  return runScript(
    bootstrapInvalidated ? { ...input, force: true } : input,
    input.environment.setupScript,
    route,
    { recordInitialization: true, plan }
  )
}

/**
 * Runs a setup in one turn of its directory, from `mise install` to the end of
 * its script. Windows and devices do not see each other's setups, so the Host
 * says when an equal one has just succeeded. The directory is then read again:
 * that setup counts for this one only if it still would do the same and its
 * outputs are there. Otherwise this one runs.
 */
async function runSetupInTurn(
  input: ExecuteProjectEnvironmentInput,
  route: EnvironmentHostRoute,
  plan: SetupPlan,
  timeoutSecs: number,
  invoke: (setup: Record<string, unknown>) => Promise<NativeEnvironmentResult>
): Promise<{ plan: SetupPlan; result: NativeEnvironmentResult }> {
  const mayJoin = !input.force && !input.environment.bootstrapAgent?.enabled
  let seen: string | undefined
  for (;;) {
    const install = plan.mise.step?.install
    const result = await invoke({
      ...(install ? { mise: { ...install, timeoutSecs } } : {}),
      setup: {
        ...(plan.key ? { key: plan.key } : {}),
        // Without declared outputs nothing shows that an earlier setup still
        // holds, so only one that ended while this one waited counts.
        ...(mayJoin ? { join: plan.reuse ? "any" : "waited" } : {}),
        ...(seen ? { seen } : {}),
      },
    })
    if (!result.same_setup) return { plan, result }
    seen = result.same_setup
    const now = await planSetup(input, route, await planMiseForRoute(input, route))
    if (now.key === plan.key && (!now.reuse || (await outputsPresent(input, route, now.reuse)))) {
      return { plan: now, result }
    }
    plan = now
  }
}

/**
 * A setup that installs with mise is fingerprinted over the mise files too, so
 * editing `mise.toml` or its lockfile runs setup again even when the setup's
 * own declared inputs did not change. Reuse off stays off.
 */
function withMiseInputs(reuse: SetupReuse, mise: MiseStepPlan): SetupReuse {
  if (!reuse || !mise.step) return reuse
  return { ...reuse, inputs: [...new Set([...reuse.inputs, ...mise.step.files])].sort() }
}

function setupReuseIoFor(route: EnvironmentHostRoute): SetupReuseIo {
  return {
    readFile: async (root, relPath) => {
      route.assertCurrent()
      return readWorkspaceFile(root, relPath, undefined, route.transport)
    },
    statFile: async (root, relPath) => {
      route.assertCurrent()
      const stat = await statWorkspaceFile(root, relPath, route.transport)
      return { exists: stat.exists, size: stat.size, mtimeMs: stat.mtimeMs ?? undefined }
    },
    sha256Hex,
    preflightSecrets: async (root, refs) => preflightProjectSecrets(root, refs, route),
  }
}

// ---------------------------------------------------------------------------
// The host call
// ---------------------------------------------------------------------------

/** How long to wait before asking the Host again to stop a run. */
const STOP_RETRY_MS = 2_000

/** The longest a Host grants, and when a run that waits even longer asks again. */
const RUN_LEASE_SECONDS = 30 * 60
const RUN_LEASE_MARGIN_MS = 60_000

/** The connection broke after a stop was asked for and before the Host confirmed it. */
class StopUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = "StopUnconfirmedError"
  }
}

/**
 * The calls of one run. A Host takes them from another device only with an
 * approval, which its owner's devices get at once.
 */
interface HostRunner {
  /** Throws `HostConsentRequiredError` while somebody has to approve first. */
  authorize(): Promise<void>
  call(request: Record<string, unknown>): Promise<NativeEnvironmentResult>
}

function hostRunner(route: Pick<EnvironmentHostRoute, "remote" | "transport">): HostRunner {
  const command = "project_environment_execute"
  let lease: HostAdminLease | undefined
  const authorize = async () => {
    if (!route.remote) return
    if (lease && lease.expiresAt - Date.now() > RUN_LEASE_MARGIN_MS) return
    lease = await issueHostAdminLease([command], RUN_LEASE_SECONDS, route.transport)
  }
  return {
    authorize,
    call: async (request) => {
      await authorize()
      return route.transport.call(
        command,
        lease ? { ...request, adminLease: lease.token } : request
      )
    },
  }
}

/**
 * The Host answers within seconds, whatever the run waits for or takes, so no
 * request limit can end it. A Host that lost the run says so and starts none.
 */
async function awaitHostRun(
  route: Pick<EnvironmentHostRoute, "assertCurrent" | "transport">,
  runner: HostRunner,
  payload: Record<string, unknown>,
  operationId: string
): Promise<NativeEnvironmentResult> {
  let run = await runner.call({ ...payload, operationId })
  while (run.pending) {
    route.assertCurrent()
    run = await runner.call({
      script: payload.script,
      cwd: payload.cwd,
      variables: {},
      keyringReferences: [],
      operationId,
      resume: true,
    })
  }
  return run
}

export async function invokeHostExecute(
  route: Pick<EnvironmentHostRoute, "assertCurrent" | "transport">,
  payload: Record<string, unknown>,
  signal: AbortSignal | undefined,
  onStopUnconfirmed?: () => void,
  surface: ExecuteProjectEnvironmentInput["surface"] = "interactive",
  runner: HostRunner = hostRunner({ transport: route.transport, remote: false })
): Promise<NativeEnvironmentResult> {
  if (signal?.aborted) return CANCELLED_RUN
  route.assertCurrent()
  const operationId = createUniqueId()
  let ended = false
  let stopConfirmed = false
  let stopTimer: ReturnType<typeof setTimeout> | undefined
  let finishOnStop: (() => void) | undefined
  const confirmedStop =
    signal && surface === "scheduled"
      ? new Promise<NativeEnvironmentResult>((resolve) => {
          finishOnStop = () => resolve(CANCELLED_RUN)
        })
      : undefined
  // Asked again until the Host confirms or the run ends: one lost request must
  // not leave a script running that the person stopped.
  const requestStop = async () => {
    while (!ended) {
      try {
        const outcome = await route.transport.call<{ terminated: boolean }>(
          "project_environment_cancel",
          { operationId }
        )
        stopConfirmed = outcome.terminated === true
      } catch {
        stopConfirmed = false
      }
      if (ended) return
      if (stopConfirmed) {
        // Allow a late execute reply to supply its exit status and captured output.
        if (signal?.aborted && finishOnStop) stopTimer = setTimeout(finishOnStop, STOP_RETRY_MS)
        return
      }
      onStopUnconfirmed?.()
      await new Promise<void>((resolve) => {
        stopTimer = setTimeout(resolve, STOP_RETRY_MS)
      })
    }
  }
  let stopping: Promise<void> | undefined
  const ensureStopped = () => (stopping ??= requestStop())
  signal?.addEventListener("abort", ensureStopped, { once: true })
  try {
    // The Host's answer stands: a script that failed or timed out before the
    // stop reached it failed or timed out.
    const execution = awaitHostRun(route, runner, payload, operationId)
    return await (confirmedStop ? Promise.race([execution, confirmedStop]) : execution)
  } catch (cause) {
    if (confirmedStop) await ensureStopped()
    if (!signal?.aborted) throw cause
    if (stopConfirmed) return CANCELLED_RUN
    throw new StopUnconfirmedError(cause)
  } finally {
    ended = true
    if (stopTimer !== undefined) clearTimeout(stopTimer)
    signal?.removeEventListener("abort", ensureStopped)
  }
}

/** What every record of one setup attempt says. */
type SetupAttempt = Omit<ProjectEnvironmentRun, "status">

async function runScript(
  input: ExecuteProjectEnvironmentInput,
  script: ProjectEnvironmentScript,
  route: EnvironmentHostRoute,
  options: {
    recordInitialization: boolean
    plan?: SetupPlan
    validationError?: unknown
  }
): Promise<ProjectEnvironmentExecutionResult> {
  const attempt: SetupAttempt = {
    id: createUniqueId(),
    environmentId: input.environment.id,
    projectId: input.environment.projectId,
    scope: input.scope,
    executionRoot: input.executionRoot,
    hostKey: route.hostKey,
    startedAt: Date.now(),
  }
  const timeoutSecs = input.timeoutSecs ?? SCRIPT_TIMEOUT_SECS
  const runner = hostRunner(route)

  let started = false
  let portLeaseFailed = false
  try {
    if (options.validationError !== undefined) throw options.validationError
    if (!input.signal?.aborted) await runner.authorize()
    started = true
    if (options.recordInitialization) {
      await recordEnvironmentRun({ ...attempt, status: "running" })
    }
    if (input.signal?.aborted) {
      return await finishNativeResult(input, route, options, attempt, CANCELLED_RUN)
    }
    const bootstrapAgent =
      options.recordInitialization && input.environment.bootstrapAgent?.enabled
        ? input.environment.bootstrapAgent
        : undefined
    const bootstrap = bootstrapAgent
      ? prepareBootstrapExecution(
          input.environment,
          input.force === true,
          await resolveBootstrapSystemPrompt(bootstrapAgent, input.environment.projectId)
        )
      : undefined
    route.assertCurrent()
    if (route.isCurrent()) {
      try {
        await ensureExecutionPortLease({
          cwd: input.executionRoot,
          projectId: input.environment.projectId,
        })
      } catch (cause) {
        portLeaseFailed = true
        throw cause
      }
      route.assertCurrent()
    }
    const invoke = (setup: Record<string, unknown>) =>
      runPersonalEgressOperation(
        input.credentialContext ?? {},
        () =>
          invokeHostExecute(
            route,
            {
              script: bootstrap?.script ?? script,
              cwd: input.executionRoot,
              variables: bootstrap?.variables ?? input.environment.variables,
              keyringReferences: input.environment.keyringReferences,
              // Left open when the environment has none: the Host that runs the
              // script decides, so every device gets the same result.
              policy: input.environment.policy,
              // The CLI must retain its configured budget plus time to reap tool groups.
              timeoutSecs: bootstrap
                ? Math.max(input.timeoutSecs ?? 0, bootstrap.timeoutSecs)
                : timeoutSecs,
              ...setup,
            },
            input.signal,
            input.onStopUnconfirmed,
            input.surface,
            runner
          ),
        true
      )
    const { plan, result } = options.plan
      ? await runSetupInTurn(input, route, options.plan, timeoutSecs, invoke)
      : { plan: undefined, result: await invoke({}) }
    return await finishNativeResult(input, route, { ...options, plan }, attempt, result)
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause)
    // Not a failed setup: it has not been tried, and nothing is recorded.
    if (!started && cause instanceof HostConsentRequiredError) {
      return { success: false, bypassed: false, error, needsApproval: cause }
    }
    const routeChanged = cause instanceof ExecutionRouteChangedError
    const stopUnconfirmed = cause instanceof StopUnconfirmedError
    const bypassed =
      !(cause instanceof PersonalEgressDeniedError) &&
      !portLeaseFailed &&
      !routeChanged &&
      !stopUnconfirmed &&
      input.surface === "interactive" &&
      input.bypassOnFailure === true
    if (options.recordInitialization) {
      await recordEnvironmentRun({
        ...attempt,
        status: bypassed ? "bypassed" : "failed",
        completedAt: Date.now(),
        error,
      })
    }
    return {
      success: bypassed,
      bypassed,
      error,
      ...(stopUnconfirmed ? { stopUnconfirmed: true } : {}),
      ...(cause instanceof BootstrapAgentValidationError
        ? { bootstrapValidationCode: cause.code }
        : {}),
    }
  }
}

async function finishNativeResult(
  input: ExecuteProjectEnvironmentInput,
  route: EnvironmentHostRoute,
  options: { recordInitialization: boolean; plan?: SetupPlan },
  attempt: SetupAttempt,
  result: NativeEnvironmentResult
): Promise<ProjectEnvironmentExecutionResult> {
  const { plan } = options
  const cancelled = Boolean(result.cancelled)
  const timedOut = Boolean(result.timed_out)
  const success = !cancelled && !timedOut && result.exit_code === 0
  const run = `Project environment ${options.recordInitialization ? "setup" : "action"}`
  const failed = result.ended_in_mise ? "mise install" : run
  const error = cancelled
    ? `${run} was cancelled`
    : timedOut
      ? `${failed} timed out`
      : success
        ? undefined
        : `${failed} exited with code ${result.exit_code ?? "unknown"}`
  const bypassed =
    !success && !cancelled && input.surface === "interactive" && input.bypassOnFailure === true
  const notices = [
    ...(plan?.mise.notices ?? []),
    ...(result.mise_notice ? [result.mise_notice] : []),
  ]

  let verifiedFingerprint: string | undefined
  if (success && !result.mise_notice && route.cacheable && plan?.fingerprint && plan.reuse) {
    // Re-hash declared inputs after the script finishes: if a lockfile or
    // manifest changed mid-run, do not stamp a reuse fingerprint for the stale
    // pre-run snapshot.
    const postFingerprint = await computeSetupFingerprint(
      plan.signature,
      input.executionRoot,
      plan.reuse,
      setupReuseIoFor(route),
      input.environment.keyringReferences
    ).catch(() => undefined)
    if (postFingerprint === plan.fingerprint) verifiedFingerprint = postFingerprint
  }

  if (options.recordInitialization) {
    const completedAt = Date.now()
    await recordEnvironmentRun({
      ...attempt,
      status: cancelled ? "cancelled" : bypassed ? "bypassed" : success ? "succeeded" : "failed",
      completedAt,
      exitCode: result.exit_code ?? undefined,
      error,
      // Only a real, stable success on a named Host vouches for skipping later setup.
      ...(verifiedFingerprint ? { fingerprint: verifiedFingerprint } : {}),
      ...(notices.length ? { notices } : {}),
    })
  }

  return {
    success: success || bypassed,
    bypassed,
    exitCode: result.exit_code ?? undefined,
    stdout: result.stdout || undefined,
    stderr: result.stderr || undefined,
    ...(result.stdout_truncated ? { stdoutTruncated: true } : {}),
    ...(result.stderr_truncated ? { stderrTruncated: true } : {}),
    ...(timedOut ? { timedOut: true } : {}),
    ...(cancelled ? { cancelled: true } : {}),
    ...(result.same_setup ? { joined: true } : {}),
    error,
    ...(notices.length ? { notices } : {}),
  }
}
