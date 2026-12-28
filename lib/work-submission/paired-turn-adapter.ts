/**
 * Paired direct-turn ⇄ WorkSubmission adapter (ADR-0123).
 *
 * A paired client sends its turns straight to this Host over Agent RPC
 * (`agent_send`), because only that path carries the turn's own options — the
 * provider and model it picked and a device-local key for this turn alone.
 * Nothing on the Host saw those turns arrive: the companion server wrote the
 * prompt to the sidecar and the brain only ever heard the frames that came
 * back. With no open submission for the session, the terminal-event persister
 * (`terminal-events.ts`) dropped every frame, and the reply was never kept on
 * the machine that produced it.
 *
 * The companion server now asks this module to admit each device-originated
 * turn before it hands the prompt over (`send_arm` in
 * `crates/cognia-companion-rpc/src/rpc/chat.rs`). Admission writes the user's
 * message under the client's own id, accepts and claims a submission, and keeps
 * its lease alive until the persister settles it on `session_ended`.
 *
 * ## What is deliberately not stored
 *
 * The turn's `SendOptions` travel transiently for Host history preparation and are never frozen into an execution-context bundle
 * (`bindWorkExecutionContext`): they may carry `providerCredentials`, and a
 * credential must not land in the Host's durable store. The cost is honest — a
 * Host that dies mid-turn cannot re-dispatch it, and recovery settles it as
 * `recovery_required` (`stored-chat-dispatch.ts`) rather than guessing options.
 *
 * Brain-originated sends (the HostState dispatcher) are already admitted by
 * `host-adapter.ts` and never reach here: the server skips the service scope.
 *
 * ## The Host's plugin tools
 *
 * A device may name tools of the plugins installed here (ADR-0258 §5). The
 * entries the turn gets are this Host's own (`lib/plugin/agent-catalog`), on a
 * tracked and on an untracked turn alike.
 *
 * ## Where the turn's work runs
 *
 * An always-on Host runs commands and file changes in a container unless the
 * project opted out (ADR-0224). The device resolved its options without knowing
 * that, so the rule is applied here (`lib/sandbox/container-turn.ts`), whoever
 * sent the turn and whatever the options say.
 *
 * ## The project's environment
 *
 * Environments do not sync, so a device may name one that only this Host holds
 * and ask for its setup (`lib/project-environment/host-turn-setup.ts`). It runs
 * in the turn's final working directory before the turn is marked started, and
 * a setup that fails refuses the turn, as it does for a chat typed here. It can
 * take minutes, so a Stop, or a server that no longer waits for the answer,
 * ends the admission (`paired-turn-admissions.ts`).
 *
 * ## Personal content
 *
 * Whether a turn may reach the network is decided from run records
 * (`lib/execution/personal-egress.ts`). A device answers from its own, which a
 * Host never takes as proof, so an owner's turn is open only when both agree.
 * Anything else, a member's turn included, stays fenced.
 *
 * ## Team file inputs
 *
 * A turn may carry team file versions the person picked (`teamFileInputs`,
 * ADR-0262). This Host fetches them into the turn's final working
 * directory, which the server has already resolved by now, before the turn
 * is marked started; a failure refuses the turn. Only the owner's turns take
 * them, because the Host fetches with its own person's collaboration session,
 * and only a tracked turn, whose end releases their pins.
 */

import type { UIMessage } from "ai"
import { externalLinks, sidecarNativeId, withLinkVisibilityDigest } from "@/lib/chat/engine-session"
import type { ChatSession, SendContent, SendOptions } from "@cognia/agent-config-types"

import {
  parseTeamFileInputs,
  prepareTeamFileInputs as defaultPrepareTeamFileInputs,
  teamFileInputsErrorCode,
} from "@/lib/chat/team-file-inputs"
import { contextEnvironment } from "@/lib/db/project-environments"
import { claimWorkSubmission, getWorkSubmission } from "@/lib/db/work-submissions"
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import type { PairedTurnSession } from "@/lib/sandbox/paired-turn-placement"
import { HOST_ENVIRONMENT_SETUP_OPTION } from "@/lib/tauri/transport-types"
import type { TeamFileRunInput } from "@/types/team-files"

import { chatSubmissionId } from "./chat-adapter"
import { startWorkSubmissionLeaseHeartbeat } from "./lease-heartbeat"
import {
  beginPairedTurnAdmission,
  type PairedTurnTracking,
  stopPairedTurnAdmissions,
  TURN_STOPPED,
} from "./paired-turn-admissions"
import { endShownPairedTurn, showPairedTurn } from "./paired-turn-presence"
import {
  acceptWorkSubmission,
  markWorkSubmissionStarted,
  settleWorkSubmission,
  WorkSubmissionRejectedError,
  type WorkSubmissionServiceDeps,
} from "./service"

/** The internal bridge commands the companion server routes here. */
export const PAIRED_TURN_COMMANDS = ["paired_turn_admit", "paired_turn_abandon"] as const
export type PairedTurnCommand = (typeof PAIRED_TURN_COMMANDS)[number]

export function isPairedTurnCommand(command: string): command is PairedTurnCommand {
  return (PAIRED_TURN_COMMANDS as readonly string[]).includes(command)
}

/** Lease owner for the admitted row; distinct so a takeover names its origin. */
export const PAIRED_TURN_LEASE_OWNER = "paired-turn"

/** Longest device turn id worth repeating on every frame of the turn. */
const MAX_DEVICE_TURN_ID_LENGTH = 256

export type PairedTurnAdmission =
  | { admitted: true; submissionId: string; options: SendOptions }
  /**
   * No runtime target on this Host: work submissions are off, as for local
   * chat. `options` replaces the device's own when the Host changed them.
   */
  | { admitted: false; untracked: true; options?: SendOptions }
  /** The Host will not run this turn; the server answers the client with `code`. */
  | { admitted: false; refusal: { code: string; message: string } }

type SetUpHostTurnEnvironment =
  typeof import("@/lib/project-environment/host-turn-setup").setUpHostTurnEnvironment

export interface PairedTurnAdapterDeps extends WorkSubmissionServiceDeps {
  getSession?: (
    sessionId: string
  ) => Promise<
    | Pick<
        ChatSession,
        | "id"
        | "handoffLock"
        | "engineSession"
        | "activeBranchByGroup"
        | "projectThread"
        | "projectId"
        | "accountId"
        | "executionContext"
        | "characterId"
        | "sandboxEnabled"
        | "sandboxTier"
      >
    | undefined
  >
  getMessage?: (messageId: string) => Promise<{ sessionId: string } | undefined>
  /** Whether the Host's own spending limit is spent; defaults to the cost budget gate. */
  isCostBudgetExhausted?: (input: {
    providerId?: string
    modelId?: string
    providerAccountId?: string
    usesApiKeyAuth?: boolean
    projectId?: string
  }) => Promise<boolean>
  commitUserMessage?: (sessionId: string, message: UIMessage) => Promise<void>
  startHeartbeat?: (submissionId: string) => () => void
  /** Fetch the turn's team file inputs; defaults to `lib/chat/team-file-inputs.ts`. */
  prepareTeamFileInputs?: typeof defaultPrepareTeamFileInputs
  /** Run the setup of this Host's own environment for the turn. */
  setUpEnvironment?: SetUpHostTurnEnvironment
  /** Show a turn on every device while it is prepared; `paired-turn-presence.ts`. */
  showTurn?: typeof showPairedTurn
  endShownTurn?: typeof endShownPairedTurn
}

function refusal(code: string, message: string): PairedTurnAdmission {
  return { admitted: false, refusal: { code, message } }
}

/** The turn was stopped before it started; nothing of it ran. */
function stoppedRefusal(): PairedTurnAdmission {
  return refusal(TURN_STOPPED, "The turn was stopped before it started.")
}

function stringField(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** Whether this Host runs the turn's commands and file changes in a container. */
async function runsInContainer(session: PairedTurnSession): Promise<boolean> {
  const { resolveHostTaskPlacement } = await import("@/lib/sandbox/host-task-placement")
  return (await resolveHostTaskPlacement(session)).kind === "container"
}

/**
 * The turn's options with the tools this Host gives it: its own entries for the
 * plugin tools the device named, and the container rule where it applies.
 */
async function withHostTools(
  options: SendOptions,
  reader: unknown,
  container: boolean
): Promise<SendOptions> {
  if (!container && !options.pluginTools?.length) return options
  const { admitHostTools } = await import("@/lib/plugin/agent-catalog/admit-host-tools")
  if (!container) return admitHostTools(options, reader)
  const { containerReplacements, withContainerRule } = await import("@/lib/sandbox/container-turn")
  return withContainerRule(admitHostTools(options, reader, containerReplacements(options)))
}

/**
 * Place the tools of this Host's plugins that the turn may call. The placement
 * the device named is one of its own process; no call here may follow it.
 */
async function withHostToolPlacement(
  session: PairedTurnSession,
  options: SendOptions,
  container: boolean,
  executionRunId?: string
): Promise<SendOptions> {
  const { sandboxRuntimeRef: device, ...rest } = options
  const placed = device === undefined ? options : rest
  if (!options.pluginTools?.some((tool) => tool.runsOnHost)) return placed
  const [{ placePairedTurnTools }, { SANDBOX_BASH_READ_TOOL }] = await Promise.all([
    import("@/lib/sandbox/paired-turn-placement"),
    import("@/lib/sandbox/container-turn"),
  ])
  const offline = await placePairedTurnTools(session, options, { container, executionRunId })
  // A turn fenced off from the network may still run commands that are proven
  // to have none. Only this Host can say so, never the device.
  const claimed = placed.personalEgressReadTools?.includes(SANDBOX_BASH_READ_TOOL) === true
  if (claimed === offline) return placed
  const readTools = placed.personalEgressReadTools ?? []
  return {
    ...placed,
    personalEgressReadTools: offline
      ? [...readTools, SANDBOX_BASH_READ_TOOL]
      : readTools.filter((name) => name !== SANDBOX_BASH_READ_TOOL),
  }
}

/** The device's answer can only tighten this Host's own (see "Personal content"). */
async function withHostEgressDecision(
  sessionId: string,
  runId: string,
  options: SendOptions,
  payload: Record<string, unknown>
): Promise<SendOptions> {
  if (payload.pairedReader !== "owner" || options.personalEgressFenced !== false)
    return { ...options, personalEgressFenced: true }
  const [{ fenceTurnEgress }, { taskWorkspaceHostTransport }] = await Promise.all([
    import("@/lib/ai/agent/execution/sidecar-client"),
    import("@/lib/task-workspace/origin"),
  ])
  return fenceTurnEgress(
    { sessionId, executionRunId: runId },
    options,
    taskWorkspaceHostTransport()
  )
}

function isSendContent(value: unknown): value is SendContent {
  return typeof value === "string" || Array.isArray(value)
}

async function ownerSpendingLimitReason(
  payload: Record<string, unknown>,
  deps: PairedTurnAdapterDeps
): Promise<"official_quota_protection" | "cost_budget_exceeded" | null> {
  const sessionId = stringField(payload, "sessionId") as string
  const session = deps.getSession
    ? await deps.getSession(sessionId)
    : await (await import("@/lib/db/sessions")).getSession(sessionId)
  const projectId = session?.projectId
  // The conversation's pinned provider login (ADR-0028), not the local profile.
  const providerAccountId = session?.accountId
  const options = payload.options as SendOptions | undefined
  const provider = options?.provider
  const model = options?.model
  const gate = await import("@/lib/usage/cost-budget-gate")
  const usesApiKeyAuth = gate.isApiKeyAuth(options)
  const scope = {
    ...(provider ? { providerId: provider } : {}),
    ...(model ? { modelId: model } : {}),
    ...(providerAccountId ? { providerAccountId } : {}),
    ...(usesApiKeyAuth ? { usesApiKeyAuth: true } : {}),
    ...(projectId ? { projectId } : {}),
  }
  if (deps.isCostBudgetExhausted) {
    return (await deps.isCostBudgetExhausted(scope)) ? "cost_budget_exceeded" : null
  }
  if (!gate.isCostBudgetConfigured()) return null
  return gate.checkCostBudgetExhaustedReason(scope)
}

/** The run id the server minted from this turn's remote execution context. */
export function pairedTurnSubmissionId(runId: string): string {
  return chatSubmissionId(runId)
}

export async function admitPairedChatTurn(
  payload: Record<string, unknown>,
  deps: PairedTurnAdapterDeps = {}
): Promise<PairedTurnAdmission> {
  const sessionId = stringField(payload, "sessionId")
  const runId = stringField(payload, "runId")
  const prompt = payload.prompt
  if (!sessionId || !runId || !isSendContent(prompt)) {
    throw new Error("paired_turn_invalid_request")
  }
  const admission = beginPairedTurnAdmission(runId, sessionId)
  try {
    const result = await admitTurn(
      { sessionId, runId, prompt },
      takeSetupRequest(payload),
      deps,
      admission
    )
    if ("refusal" in result) await endTurnOnDevices(sessionId, runId, result.refusal, deps)
    return result
  } finally {
    admission.end()
  }
}

async function endTurnOnDevices(
  sessionId: string,
  runId: string,
  reason: { code: string; message: string },
  deps: PairedTurnAdapterDeps
): Promise<void> {
  const runtimeTargetId = getActiveRuntimeTargetContext()?.targetId
  if (!runtimeTargetId) return
  await (deps.endShownTurn ?? endShownPairedTurn)({ runtimeTargetId, sessionId, runId }, reason)
}

/** Read and drop the device's request for a setup; no runtime takes the option. */
function takeSetupRequest(payload: Record<string, unknown>): {
  payload: Record<string, unknown>
  /** The options are no longer the ones the device sent. */
  trimmed: boolean
  setUpEnvironment: boolean
} {
  const deviceOptions = payload.options as Record<string, unknown> | undefined
  if (!deviceOptions || !(HOST_ENVIRONMENT_SETUP_OPTION in deviceOptions))
    return { payload, trimmed: false, setUpEnvironment: false }
  const { [HOST_ENVIRONMENT_SETUP_OPTION]: requested, ...options } = deviceOptions
  return { payload: { ...payload, options }, trimmed: true, setUpEnvironment: requested === true }
}

async function admitTurn(
  turn: { sessionId: string; runId: string; prompt: SendContent },
  request: ReturnType<typeof takeSetupRequest>,
  deps: PairedTurnAdapterDeps,
  admission: PairedTurnTracking
): Promise<PairedTurnAdmission> {
  const { signal } = admission
  const { sessionId, runId, prompt } = turn
  const { payload } = request
  const messageId = stringField(payload, "messageId") ?? `${runId}:user`
  const setUpEnvironment: SetUpHostTurnEnvironment =
    deps.setUpEnvironment ??
    (async (input) =>
      (await import("@/lib/project-environment/host-turn-setup")).setUpHostTurnEnvironment(input))

  let teamInputs: TeamFileRunInput[]
  try {
    teamInputs = parseTeamFileInputs(
      (payload.options as Record<string, unknown> | undefined)?.teamFileInputs
    )
  } catch (error) {
    return refusal(
      `team_file_inputs_${teamFileInputsErrorCode(error)}`,
      error instanceof Error ? error.message : "The team file inputs are malformed."
    )
  }
  // The Host fetches with its own person's collaboration session, so a
  // member's turn would read what the owner may read, not the member.
  if (teamInputs.length > 0 && payload.pairedReader !== "owner") {
    return refusal(
      "team_file_inputs_owner_only",
      "Team files can join only the Host owner's turns."
    )
  }

  // The owner's turn runs on this Host's provider keys, so this Host's own
  // spending limit applies, as it does to a send typed here — with or without
  // work submissions. Nobody is at the Host to approve an overrun, so a spent
  // limit (or one that cannot be read) refuses the turn, as it holds back a
  // background wake.
  if (payload.pairedReader === "owner") {
    const limitReason = await ownerSpendingLimitReason(payload, deps)
    if (limitReason === "official_quota_protection") {
      return refusal(
        "official_quota_protection",
        "This Host's official subscription quota protection has paused sends until the window resets."
      )
    }
    if (limitReason === "cost_budget_exceeded") {
      return refusal("cost_budget_exceeded", "This Host's spending limit has been reached.")
    }
  }

  const active = getActiveRuntimeTargetContext()
  if (!active && teamInputs.length > 0) {
    // An untracked turn has no end this Host sees, so nothing would unpin them.
    return refusal(
      "team_file_inputs_untracked",
      "This Host does not track runs, so it cannot hold team files for one."
    )
  }
  if (!active) {
    if (payload.pairedReader !== "owner")
      return refusal("personal_visibility_changed", "A member turn requires Host admission.")
    const requested = (payload.options ?? {}) as SendOptions
    const getSession = deps.getSession ?? (await import("@/lib/db/sessions")).getSession
    const stored = await getSession(sessionId)
    const session: PairedTurnSession = { ...stored, id: sessionId }
    const container = await runsInContainer(session)
    if (request.setUpEnvironment) {
      const setup = await setUpEnvironment({
        session: { id: sessionId, executionContext: stored?.executionContext },
        executionRoot: requested.cwd,
        owner: true,
        signal,
      })
      if (signal.aborted) return stoppedRefusal()
      if (!setup.ok) return refusal(setup.code, setup.message)
    }
    const hosted = await withHostTools(requested, payload.pairedReader, container)
    // Without a run record nothing here can confirm the device's answer.
    const fenced =
      hosted.personalEgressFenced === false ? { ...hosted, personalEgressFenced: true } : hosted
    const options = await withHostToolPlacement(session, fenced, container)
    return {
      admitted: false,
      untracked: true,
      ...(options === requested && !request.trimmed ? {} : { options }),
    }
  }
  // The server binds the caller's account from its own session, overwriting
  // anything the client sent; a mismatch is a pairing for another account.
  if (stringField(payload, "callerAccountId") !== active.accountId) {
    return refusal("host_state_scope_mismatch", "The caller is not paired to this Host's account.")
  }

  const [{ getSession: defaultGetSession }, { getDb }] = await Promise.all([
    import("@/lib/db/sessions"),
    import("@/lib/db/schema"),
  ])
  const session = await (deps.getSession ?? defaultGetSession)(sessionId)
  if (!session) return refusal("session_not_found", "The session does not exist on this Host.")
  const { assertSessionWritable, SessionHandoffLockedError } =
    await import("@/lib/chat/session-write-guard")
  try {
    assertSessionWritable(session as Parameters<typeof assertSessionWritable>[0], "send-message")
  } catch (error) {
    if (error instanceof SessionHandoffLockedError) {
      return refusal(error.code, "The session is read-only during a handoff.")
    }
    throw error
  }

  // A retry re-sends the turn the session already holds; only a new message is
  // written. A message id that belongs to another session is refused outright.
  const existing = await (deps.getMessage ?? ((id: string) => getDb().messages.get(id)))(messageId)
  if (existing && existing.sessionId !== sessionId) {
    return refusal("host_state_message_id_exists", "The message id already exists.")
  }
  if (existing) {
    const canonical = await getDb().messages.get(messageId)
    if (canonical) {
      const { assertPairedMessageMutation, PairedMessageConflictError } =
        await import("@/lib/companion/desktop-message-source")
      try {
        await assertPairedMessageMutation(canonical, payload.pairedReader, prompt)
      } catch (error) {
        if (error instanceof PairedMessageConflictError)
          return refusal(error.code, "The referenced message is not writable by this reader.")
        throw error
      }
    }
  }
  const commit =
    deps.commitUserMessage ??
    (async (id: string, message: UIMessage) => {
      const { commitMessageDelta } = await import("@/lib/db/messages")
      await commitMessageDelta(id, { upserts: [message] })
    })
  const { makeUserMessage } = await import("@/lib/chat/sdk-message-adapter")
  const userMessage = makeUserMessage(prompt, messageId)

  const submissionId = pairedTurnSubmissionId(runId)
  const now = deps.now?.() ?? Date.now()
  try {
    const authorityModule = await import("@/lib/execution/acting-authority")
    await acceptWorkSubmission(
      {
        parentRunId: session.projectThread?.parentExecutionRunId,
        ...(payload.pairedReader === "owner"
          ? { localAuthorization: authorityModule.LOCAL_PERSON_RUN }
          : {}),
        intent: {
          contractVersion: 1,
          idempotencyKey: `paired:${sessionId}:${runId}`,
          source: { kind: "chat", sourceId: sessionId },
          scope: { accountId: active.accountId, runtimeTargetId: active.targetId, sessionId },
          // The device is waiting on this RPC; the turn runs now or not at all.
          availabilityPolicy: "fail",
        },
        runId,
        turnId: runId,
        submissionId,
        inputBatchId: `input:${runId}`,
        input: { content: prompt, visibleMessageIds: [messageId], attachments: [] },
        ...(existing ? {} : { writeTranscript: () => commit(sessionId, userMessage) }),
        now,
      },
      deps
    )
  } catch (error) {
    if (error instanceof WorkSubmissionRejectedError) {
      return refusal(`work_submission_${error.code}`, error.message)
    }
    throw error
  }

  if (!(await claimWorkSubmission(submissionId, PAIRED_TURN_LEASE_OWNER, now))) {
    return refusal("paired_turn_owned_elsewhere", "The turn is already being dispatched.")
  }
  // Runs until the persister settles the row; `lease-heartbeat` stops itself
  // once it finds the row settled, so there is nothing to tear down on success.
  ;(
    deps.startHeartbeat ??
    ((id: string) =>
      startWorkSubmissionLeaseHeartbeat(id, PAIRED_TURN_LEASE_OWNER, {
        onError: (error) => console.error("paired turn lease renewal failed", error),
      }))
  )(submissionId)
  const sealStopped = async (): Promise<PairedTurnAdmission> => {
    await settleWorkSubmission(
      { submissionId, outcome: "cancelled", errorCode: TURN_STOPPED },
      deps
    )
    return stoppedRefusal()
  }
  try {
    const container = await runsInContainer(session)
    const options = {
      ...(await withHostTools(
        (payload.options ?? {}) as SendOptions,
        payload.pairedReader,
        container
      )),
    }
    // Client history and visibility assertions are never Host authority.
    for (const key of [
      "personalVisibilityDigest",
      "personalContextReadersDigest",
      "personalVisibilityHasWithheld",
      "initialConversation",
      "priorMessages",
      "history",
      "runtimeHistory",
      "pairedReader",
      "runAuthorityMcpServerIds",
    ]) {
      delete (options as Record<string, unknown>)[key]
    }
    const externalRoute = externalLinks(session.engineSession).find(
      (link) => options.resumeSessionId !== undefined && link.nativeId === options.resumeSessionId
    )
    if (payload.pairedReader !== "owner") {
      // A client cannot borrow an unrelated opaque engine's retained memory.
      if (options.resumeSessionId !== sidecarNativeId(session.engineSession) && !externalRoute)
        options.resumeSessionId = undefined
      options.forkFromSessionId = undefined
    }
    // Everything on this Host goes by the run id. The device only knows the id
    // it sent, so that one travels back on the turn's frames beside it.
    const deviceTurnId: unknown = options.turnId
    delete options.clientTurnId
    if (
      typeof deviceTurnId === "string" &&
      deviceTurnId.length > 0 &&
      deviceTurnId.length <= MAX_DEVICE_TURN_ID_LENGTH &&
      deviceTurnId !== runId
    ) {
      options.clientTurnId = deviceTurnId
    }
    options.turnId = runId
    const { bindToolCallRun } = await import("@/lib/execution/acting-authority")
    bindToolCallRun(sessionId, runId, runId, options.execution?.identity?.attemptId, {
      builtinRuntime: true,
    })
    const { prepareTranscriptRuntimeSend } = await import("@/lib/chat/transcript/runtime-send")
    const { withTranscriptRuntimeLock } = await import("@/lib/chat/transcript/revision-events")
    const prepared = await withTranscriptRuntimeLock(sessionId, async () => {
      if (externalRoute) {
        const { listMessages } = await import("@/lib/db/messages")
        const { selectVisibleMessages } = await import("@/stores/chat")
        const { preparePersonalHistory } = await import("@/lib/execution/personal-visibility")
        const history = await preparePersonalHistory(
          sessionId,
          selectVisibleMessages(await listMessages(sessionId), session.activeBranchByGroup ?? {}),
          { executionRunId: runId }
        )
        if (
          history.withheldMessageIds.length &&
          externalRoute.personalVisibilityDigest !== history.visibilityDigest
        ) {
          // agent_send owns the builtin sidecar, not the external manager's
          // route reconstruction. It cannot safely rebuild this opaque engine.
          throw new Error("personal_visibility_changed")
        }
        const db = getDb()
        await db.transaction("rw", db.sessions, async () => {
          const current = await db.sessions.get(sessionId)
          if (!current) throw new Error("session_not_found")
          await db.sessions.update(sessionId, {
            engineSession: withLinkVisibilityDigest(
              current.engineSession,
              externalRoute.nativeId,
              history.visibilityDigest
            ),
          })
        })
        return {
          ...options,
          personalVisibilityDigest: history.visibilityDigest,
          personalVisibilityHasWithheld: history.withheldMessageIds.length > 0,
        }
      }
      return prepareTranscriptRuntimeSend(sessionId, options, {
        executionRunId: runId,
        currentMessageId: messageId,
      })
    })
    const { enforceRunAuthorityOnSendOptions } = await import("@/lib/execution/run-authority")
    await enforceRunAuthorityOnSendOptions(runId, prepared)
    if (request.setUpEnvironment) {
      // Only the owner's turn runs a setup; a member's is refused here at once.
      if (
        payload.pairedReader === "owner" &&
        (await contextEnvironment(session.executionContext)).kind !== "none"
      ) {
        await (deps.showTurn ?? showPairedTurn)({
          runtimeTargetId: active.targetId,
          sessionId,
          runId,
        })
      }
      const setup = await setUpEnvironment({
        session,
        executionRoot: prepared.cwd,
        executionRunId: runId,
        owner: payload.pairedReader === "owner",
        signal,
      })
      if (signal.aborted) return await sealStopped()
      if (!setup.ok) {
        await settleWorkSubmission({ submissionId, outcome: "failed", errorCode: setup.code }, deps)
        return refusal(setup.code, setup.message)
      }
    }
    if (teamInputs.length > 0) {
      try {
        await (deps.prepareTeamFileInputs ?? defaultPrepareTeamFileInputs)({
          runId,
          root: prepared.cwd,
          inputs: teamInputs,
        })
      } catch (error) {
        await settleWorkSubmission(
          { submissionId, outcome: "failed", errorCode: "team_file_inputs_failed" },
          deps
        )
        return refusal(
          `team_file_inputs_${teamFileInputsErrorCode(error)}`,
          error instanceof Error ? error.message : "The team files could not be fetched."
        )
      }
    }
    const dispatched = await withHostToolPlacement(
      session,
      await withHostEgressDecision(sessionId, runId, prepared, payload),
      container,
      runId
    )
    if (signal.aborted) return await sealStopped()
    await markWorkSubmissionStarted(submissionId, now)
    // A stop during that write still ends the turn here. The answer below is
    // the handover: whoever stops it from now on asks the runtime.
    if (signal.aborted) return await sealStopped()
    admission.end()
    return { admitted: true, submissionId, options: dispatched }
  } catch (error) {
    await settleWorkSubmission(
      { submissionId, outcome: "failed", errorCode: "personal_visibility_changed" },
      deps
    )
    return refusal(
      "personal_visibility_changed",
      error instanceof Error ? error.message : "Host history preparation failed."
    )
  }
}

/**
 * The server could not hand an admitted turn to the runtime, or it stopped
 * waiting for the admission. Seal the turn as failed so the session is not left
 * with an open submission that nothing will end. The run id is enough: a server
 * that never got the answer knows no submission.
 */
export async function abandonPairedChatTurn(
  payload: Record<string, unknown>,
  deps: PairedTurnAdapterDeps = {}
): Promise<{ settled: boolean }> {
  const runId = stringField(payload, "runId")
  const submissionId =
    stringField(payload, "submissionId") ?? (runId && pairedTurnSubmissionId(runId))
  if (!submissionId) throw new Error("paired_turn_invalid_request")
  // An admission still at work seals the turn itself once it sees the stop.
  if (runId && stopPairedTurnAdmissions({ runId })) return { settled: false }
  const errorCode = stringField(payload, "errorCode") ?? "dispatch_failed"
  const settled = await settleWorkSubmission({ submissionId, outcome: "failed", errorCode }, deps)
  const abandoned = await getWorkSubmission(submissionId)
  if (abandoned?.sessionId) {
    await endTurnOnDevices(
      abandoned.sessionId,
      abandoned.runId,
      { code: errorCode, message: "The Host could not start the turn." },
      deps
    )
  }
  return { settled }
}

export async function dispatchPairedTurnCommand(
  command: PairedTurnCommand,
  payload: Record<string, unknown>
): Promise<unknown> {
  return command === "paired_turn_admit"
    ? admitPairedChatTurn(payload)
    : abandonPairedChatTurn(payload)
}
