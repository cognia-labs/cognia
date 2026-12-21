/**
 * The tool-call chokepoint of the outbound policy (ADR-0239).
 *
 * Every path that answers a `permission_request` asks this module about an
 * outbound tool before it shows a card, consults an allow list or parks the
 * call: the desktop chat listener (`hooks/chat/agent-chat-events.ts`) and the
 * team room (`lib/chat/room/runner.ts`) through {@link planOutboundAsk}; the
 * headless captures (`lib/ai/agent/execution/run-and-capture.ts`), the scheduler's own
 * loop and the CLI through {@link answerWithOutboundPolicy}. Each gets the
 * same answer from {@link outboundToolDecision}:
 *
 * - `allow`: answer the call at once, with the authority and grant the plan
 *   names (the origin thread, an instruction grant, a policy list);
 * - `deny`: refuse it at once with the fence's message, authority
 *   `policy-deny`;
 * - `ask`: a person decides, and no allow list, auto-mode answer or standing
 *   grant may decide for them;
 * - `unchanged`: shadow mode, so the caller does what it did before.
 *
 * Whatever the decision, the plan is attached to the call's chat-tool review,
 * so the receipt written when the call settles carries its targets, root
 * session, epoch and plan, and a person's deny on it fences the recipient.
 * A call that names its `toolUseID` also has its recipients remembered for
 * the connector delivery it causes (`authorized-tool-calls.ts`); an allow
 * this module answers promotes it there before the answer is dispatched.
 *
 * A call a shortcut allowed inside the sidecar never asks at all; in shadow
 * mode the sidecar reports it (`explicit_tool_allowed`) and
 * {@link recordOutboundShadowObservation} writes its receipt.
 *
 * Phase 2 adds GitHub writes ({@link isOutboundToolCall}): a GitHub write
 * action's tool, whose repository is on the account's host, and a shell call
 * whose command has a `gh` write, whose write that names no repository lands
 * on the session's checkout (its `origin` remote). They are planned in the
 * GitHub category's mode, and a person's allow is recorded for the broker
 * (`plan-integration.ts`), which then lets the call's job through without
 * asking again.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import type { ExplicitToolAllowedEvent, PendingOutboundReview } from "@cognia/agent-config-types"
import {
  ACTION_REVIEW_CONTRACT_VERSION,
  type ActionReviewAuthority,
  type ActionReviewGrant,
  type ActionReviewRequest,
} from "@cognia/agent-config-types/action-review"

import { resolveRootSessionId } from "@/lib/ai/agent/team/root-session"
import { assertPersonalSink, isPersonalSinkWithheldError } from "@/lib/execution/personal-sink"
import {
  offerPersonalToolDisclosure,
  resolveConnectorSinkAudience,
} from "@/lib/execution/personal-delivery"
import { classifyRisk } from "@/lib/policy/risk/classify-risk"
import { isOutboundToolId, normalizeToolId } from "@/lib/policy/risk/outbound-tools"

import {
  authorizeOutboundToolCall,
  rememberPlannedOutboundToolCall,
  revokeAuthorizedOutboundToolCall,
} from "./authorized-tool-calls"
import {
  commandChangesDirectory,
  commandChangesGhEnvironment,
  ghWriteTargets,
  shellCommandOf,
  singleDeterministicCdDirectory,
} from "./gh-targets"
import {
  githubActionTargets,
  githubWebHost,
  githubWriteActionOf,
  isGithubWriteCall,
} from "./github-targets"
import { annotateChatToolReview } from "./chat-tool-channel"
import {
  extractOutboundTargets,
  originMatchFingerprint,
  outboundFingerprint,
  repositoryTarget,
  toReviewTarget,
  type OutboundTarget,
} from "./outbound-targets"
import {
  configuredGithubGrants,
  configuredPolicyGrants,
  type GithubGrantContext,
} from "./configured-grants"
import {
  buildActionReviewPlanContext,
  readAppSettings,
  type ActionReviewPlanOrigin,
  type OutboundPolicyGrantList,
  type OutboundSettingsLike,
} from "./plan-context"
import {
  humanOutboundGrant,
  planActionReview,
  readOutboundAuthorizationMode,
  resolveMessagingOutboundMode,
  type ActionReviewPlanResult,
} from "./policy"
import { outboundReview } from "./outbound-receipt"
import { projectActionReviewSettled } from "./projection"
import { resolveSessionRequestOrigin } from "./resolve-request-origin"

export interface OutboundToolCallRequest {
  sessionId: string
  requestId: string
  toolName: string
  input: unknown
  /**
   * The tool use the request asks about (`PermissionRequestEvent.toolUseID`).
   * Without it the call's deliveries cannot be told apart from any other and
   * are planned on their own.
   */
  toolUseID?: string
}

export interface OutboundToolCallPlan {
  /** The recipients in full, for the card. Never persisted. */
  targets: OutboundTarget[]
  rootSessionId: string
  instructionEpoch: string
  result: ActionReviewPlanResult
}

type SettingsLike = OutboundSettingsLike

export interface OutboundToolPlannerOptions {
  /** Exact execution identity from Host turn state, never tool arguments. */
  executionRunId?: string
  /** Test seam; production always uses the Host personal-content gate. */
  personalSink?: typeof assertPersonalSink
  /** No person is watching the run. */
  unattended: boolean
  /**
   * The origin of a run that carries its own: a scheduled task
   * (`taskPlanOrigin`) or a Bot (`botPlanOrigin`). Default: the session's,
   * through `resolveSessionRequestOrigin`.
   */
  origin?: ActionReviewPlanOrigin | (() => Promise<ActionReviewPlanOrigin>)
  /** Recipient lists a person configured for this run (a Bot installation's). */
  policyGrants?: readonly OutboundPolicyGrantList[]
  /**
   * The lists configured on the targets' connector instances and
   * conversations. Default: {@link configuredPolicyGrants}.
   */
  configuredGrants?: (targets: readonly OutboundTarget[]) => Promise<OutboundPolicyGrantList[]>
  /**
   * The lists a person wrote for a GitHub write's integration account (every
   * GitHub account's, for a `gh` command). Default: {@link configuredGithubGrants}.
   */
  githubGrants?: (context: GithubGrantContext) => Promise<OutboundPolicyGrantList[]>
  /** App settings, for the mode. Default: the settings store. */
  settings?: () => SettingsLike | Promise<SettingsLike>
  now?: () => number
  /**
   * Attach the plan to the call's chat-tool review (default true). A path
   * whose calls open no review (the CLI tool host) passes false.
   */
  annotateReview?: boolean
  /** Where GitHub writes land. Defaults read the account and the checkout. */
  github?: GithubCallContext
}

/** What a GitHub write's targets depend on outside the call (ADR-0239). */
export interface GithubCallContext {
  /** The web host of an integration account (`githubWebHost`), or undefined. */
  accountHost?: (pluginId: string, integrationAccountId: string) => Promise<string | undefined>
  /** The `origin` remote of the session's checkout, or undefined. */
  localRepository?: (sessionId: string) => Promise<string | undefined>
  /** The session's working directory, used to resolve deterministic `cd <dir> && gh …` safely. */
  sessionCwd?: (sessionId: string) => Promise<string | undefined>
  /** The `origin` remote discovered on disk at `dirPath` (follows symlinks & submodules). */
  repositoryAtPath?: (dirPath: string) => Promise<string | undefined>
}

/**
 * True when the outbound policy reviews this call: a phase 1 outbound tool,
 * or a GitHub write (phase 2), which depends on the call's arguments for a
 * shell command.
 */
export function isOutboundToolCall(toolName: string, input: unknown): boolean {
  return isOutboundToolId(toolName) || isGithubWriteCall(toolName, input)
}

/** The mode a call's planning failure falls back to: its category's. */
async function fallbackMode(
  request: Pick<OutboundToolCallRequest, "toolName">,
  options: OutboundToolPlannerOptions
) {
  const settings = await (options.settings ?? readAppSettings)()
  return isOutboundToolId(request.toolName)
    ? resolveMessagingOutboundMode(settings, {
        unattended: options.unattended,
        crossConversation: true,
      })
    : readOutboundAuthorizationMode(settings, "github")
}

async function defaultAccountHost(
  pluginId: string,
  integrationAccountId: string
): Promise<string | undefined> {
  const [{ getIntegrationAccount }, { integrationApiBaseUrl }] = await Promise.all([
    import("@/lib/db/integrations"),
    import("@/lib/integrations/action-runner"),
  ])
  const account = await getIntegrationAccount(pluginId, integrationAccountId)
  return account ? githubWebHost(await integrationApiBaseUrl(account)) : undefined
}

async function defaultRepositoryAtPath(dirPath: string): Promise<string | undefined> {
  const { gitRemotes } = await import("@/lib/git/commands")
  const remotes = await gitRemotes(dirPath)
  // Prefer `origin`; when absent, only use the sole remote so multi-remote
  // checkouts (e.g. `upstream` + `fork`) fail closed instead of guessing.
  const origin =
    remotes.find((remote) => remote.name === "origin") ??
    (remotes.length === 1 ? remotes[0] : undefined)
  return origin ? origin.pushUrl || origin.fetchUrl || undefined : undefined
}

async function defaultSessionCwd(sessionId: string): Promise<string | undefined> {
  const { resolveSessionCwd } = await import("@/lib/workspace/session-cwd")
  return resolveSessionCwd(sessionId)
}

async function defaultLocalRepository(sessionId: string): Promise<string | undefined> {
  const cwd = await defaultSessionCwd(sessionId)
  if (!cwd) return undefined
  return defaultRepositoryAtPath(cwd)
}

/** Resolve a POSIX or Windows relative `cd` argument against `baseDir` without Node `path`. */
function resolveShellDir(baseDir: string, target: string): string {
  const sep = baseDir.includes("\\") && !baseDir.includes("/") ? "\\" : "/"
  const normalizedTarget = target.replace(/\\/g, "/")
  const normalizedBase = baseDir.replace(/\\/g, "/")
  const isAbs = normalizedTarget.startsWith("/") || /^[A-Za-z]:\//.test(normalizedTarget)
  const raw = isAbs ? normalizedTarget : `${normalizedBase.replace(/\/+$/, "")}/${normalizedTarget}`
  const drive = /^[A-Za-z]:/.exec(raw)?.[0] ?? ""
  const withoutDrive = drive ? raw.slice(drive.length) : raw
  const leadingSlash = withoutDrive.startsWith("/")
  const stack: string[] = []
  for (const part of withoutDrive.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop()
      else if (!leadingSlash) stack.push("..")
    } else {
      stack.push(part)
    }
  }
  const joined = `${drive}${leadingSlash ? "/" : ""}${stack.join("/") || (leadingSlash ? "" : ".")}`
  return sep === "\\" ? joined.replace(/\//g, "\\") : joined
}

async function verifyDeterministicCdRepository(
  sessionId: string,
  command: string,
  localRepository: string | undefined,
  context: GithubCallContext
): Promise<boolean> {
  if (!localRepository) return false
  if (!commandChangesDirectory(command) || commandChangesGhEnvironment(command)) return false
  const cdDir = singleDeterministicCdDirectory(command)
  if (!cdDir) return false
  const expected = repositoryTarget(localRepository)
  if (!expected) return false
  const cwd = await quietly(() => (context.sessionCwd ?? defaultSessionCwd)(sessionId))
  if (!cwd) return false
  const resolvedDir = resolveShellDir(cwd, cdDir)
  const targetRepo = await quietly(() =>
    (context.repositoryAtPath ?? defaultRepositoryAtPath)(resolvedDir)
  )
  if (!targetRepo) return false
  const actual = repositoryTarget(targetRepo)
  return Boolean(actual && actual.recipient === expected.recipient)
}

async function quietly<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read()
  } catch {
    return undefined
  }
}

/**
 * Where a GitHub write lands: the action's repository, or the command's `gh`
 * writes; and what it goes through, for the lists that could grant it. A `gh`
 * command names no integration account.
 */
async function githubCallTargets(
  request: OutboundToolCallRequest,
  context: GithubCallContext = {}
): Promise<{ targets: OutboundTarget[]; grantContext?: GithubGrantContext }> {
  const action = githubWriteActionOf(request.toolName)
  if (action) {
    const args =
      request.input && typeof request.input === "object"
        ? (request.input as Record<string, unknown>)
        : {}
    const integrationAccountId =
      typeof args.accountId === "string" && args.accountId ? args.accountId : ""
    const host = integrationAccountId
      ? await quietly(() =>
          (context.accountHost ?? defaultAccountHost)(action.pluginId, integrationAccountId)
        )
      : undefined
    return {
      targets: githubActionTargets(action.action, request.input, host ? { host } : {}),
      // A call with no account cannot run, so it reads no account's list.
      ...(integrationAccountId
        ? {
            grantContext: {
              account: { pluginId: action.pluginId, integrationAccountId },
              operation: {
                actionId: action.action.id,
                ...(action.action.operationId ? { operationId: action.action.operationId } : {}),
                risk: action.action.risk,
                sessionId: request.sessionId,
              },
              ...(host ? { host } : {}),
            },
          }
        : {}),
    }
  }
  const command = shellCommandOf(request.toolName, request.input) ?? ""
  const localRepository = await quietly(() =>
    (context.localRepository ?? defaultLocalRepository)(request.sessionId)
  )
  const verifiedDirectoryChange = await verifyDeterministicCdRepository(
    request.sessionId,
    command,
    localRepository,
    context
  )
  return {
    targets: ghWriteTargets(
      command,
      localRepository
        ? {
            localRepository,
            ...(verifiedDirectoryChange ? { verifiedDirectoryChange: true } : {}),
          }
        : {}
    ),
    grantContext: {},
  }
}

export type OutboundToolPlanner = (
  request: OutboundToolCallRequest
) => Promise<OutboundToolCallPlan | null>

/** The authority and grant an answer is recorded under, as `approveTool` takes them. */
export interface OutboundAttribution {
  authority: ActionReviewAuthority
  grant?: ActionReviewGrant
}

export type OutboundToolDecision =
  | { kind: "allow"; attribution: OutboundAttribution }
  | { kind: "deny"; message: string; attribution: OutboundAttribution }
  | { kind: "ask" }
  | { kind: "unchanged" }

async function originOf(
  request: OutboundToolCallRequest,
  given: OutboundToolPlannerOptions["origin"]
): Promise<{ origin: ActionReviewPlanOrigin; rootSessionId: string; instructionEpoch: string }> {
  const origin = typeof given === "function" ? await given() : given
  if (origin) {
    const rootSessionId = origin.rootSessionId ?? resolveRootSessionId(request.sessionId)
    return {
      origin,
      rootSessionId,
      instructionEpoch: origin.instructionEpoch ?? `none:${rootSessionId}`,
    }
  }
  const resolved = await resolveSessionRequestOrigin(request.sessionId)
  return {
    origin: {
      rootSessionId: resolved.rootSessionId,
      instructionEpoch: resolved.instructionEpoch,
      ...(resolved.originThread ? { originThread: resolved.originThread } : {}),
    },
    rootSessionId: resolved.rootSessionId,
    instructionEpoch: resolved.instructionEpoch,
  }
}

/**
 * Plan one outbound tool call, and attach the plan to its chat-tool review.
 * `null` for a tool that is not outbound.
 */
export async function planOutboundToolCall(
  request: OutboundToolCallRequest,
  options: OutboundToolPlannerOptions
): Promise<OutboundToolCallPlan | null> {
  return planCall(request, options, options.annotateReview !== false)
}

async function planCall(
  request: OutboundToolCallRequest,
  options: OutboundToolPlannerOptions,
  annotate: boolean
): Promise<OutboundToolCallPlan | null> {
  const messaging = isOutboundToolId(request.toolName)
  if (!messaging && !isGithubWriteCall(request.toolName, request.input)) return null
  const { origin, rootSessionId, instructionEpoch } = await originOf(request, options.origin)
  // A tool that names no bot (an `im_create_chat` with no `adapterId`) sends
  // through the bot of the conversation the run is bound to.
  const github = messaging ? undefined : await githubCallTargets(request, options.github)
  const targets = github
    ? github.targets
    : extractOutboundTargets(request.toolName, request.input, {
        ...(origin.originThread ? { defaultAdapterId: origin.originThread.channel } : {}),
      })
  await enforcePersonalToolCall(request, options, targets)
  // The run's own lists (a Bot's), and the ones a person configured on the
  // bots and conversations these targets go through, or on the GitHub account.
  const policyGrants = [
    ...(options.policyGrants ?? []),
    ...(!github
      ? await (options.configuredGrants ?? configuredPolicyGrants)(targets)
      : github.grantContext
        ? await (options.githubGrants ?? configuredGithubGrants)(github.grantContext)
        : []),
  ]
  const resolvedSettings = await (options.settings ?? readAppSettings)()
  const originThreadFp = origin.originThread
    ? originMatchFingerprint(origin.originThread)
    : undefined
  const crossConversation = messaging
    ? targets.length === 0 ||
      targets.some((target) => {
        const match = originMatchFingerprint(target)
        return match === undefined || match !== originThreadFp
      })
    : false
  const context = await buildActionReviewPlanContext({
    origin: { ...origin, rootSessionId, instructionEpoch },
    unattended: options.unattended,
    via: "tool",
    settings: resolvedSettings,
    ...(messaging
      ? {
          modeOverride: resolveMessagingOutboundMode(resolvedSettings, {
            unattended: options.unattended,
            crossConversation,
          }),
        }
      : {}),
    ...(policyGrants.length > 0 ? { policyGrants } : {}),
    ...(options.now ? { now: options.now() } : {}),
  })
  const result = planActionReview(
    { verdict: "ask", targets, category: messaging ? "messaging" : "github" },
    context
  )
  if (request.toolUseID) {
    rememberPlannedOutboundToolCall({
      sessionId: request.sessionId,
      requestId: request.requestId,
      toolUseId: request.toolUseID,
      toolName: normalizeToolId(request.toolName),
      fingerprints: targets.map((target) => outboundFingerprint(target)),
    })
  }
  if (annotate) {
    annotateChatToolReview(request.sessionId, request.requestId, {
      targets: targets.map(toReviewTarget),
      rootSessionId,
      instructionEpoch,
      plan: result.plan,
    })
  }
  return { targets, rootSessionId, instructionEpoch, result }
}

async function enforcePersonalToolCall(
  request: OutboundToolCallRequest,
  options: OutboundToolPlannerOptions,
  targets: readonly OutboundTarget[]
): Promise<void> {
  try {
    const check = options.personalSink ?? assertPersonalSink
    const context = { sessionId: request.sessionId, executionRunId: options.executionRunId }
    if (!options.personalSink) {
      const source = personalSinkHost.personalSinkContextForRun(
        context,
        "fixed connector tool disclosure"
      )
      if (
        await offerPersonalToolDisclosure(
          source,
          request.toolName,
          request.input,
          request.requestId
        )
      ) {
        const taint = await personalSinkHost.readRunPersonalTaint(source)
        throw new personalSinkHost.PersonalSinkWithheldError(
          taint.marks.map(({ person }) => person),
          "awaiting-personal-disclosure"
        )
      }
    }
    if (targets.length === 0) {
      await check(
        personalSinkHost.personalSinkContextForRun(
          context,
          "lib/policy/action-review/plan-tool-call.ts"
        ),
        { kind: "unknown", label: request.toolName },
        undefined,
        request.toolName
      )
      return
    }
    for (const target of targets) {
      const audience =
        target.kind === "conversation" || target.kind === "person"
          ? await resolveConnectorSinkAudience(
              target.channel,
              target.kind === "conversation" ? target.recipient.slice("conv:".length) : undefined,
              target.kind === "person" ? [target] : undefined
            )
          : { kind: "unknown" as const, label: target.kind }
      // A tool descriptor can load or transform content. The actual delivery
      // boundary records an exact hash; this early gate must stay opaque.
      await check(
        personalSinkHost.personalSinkContextForRun(
          context,
          "lib/policy/action-review/plan-tool-call.ts"
        ),
        audience,
        undefined,
        target
      )
    }
  } catch (error) {
    throw new PersonalToolGateError(
      isPersonalSinkWithheldError(error)
        ? error.message
        : "Withheld: personal content verification or its receipt could not be committed. A tool approval cannot disclose this content."
    )
  }
}

class PersonalToolGateError extends Error {}

/** A planner bound to one run's options. */
export function createOutboundToolPlanner(
  options: OutboundToolPlannerOptions
): OutboundToolPlanner {
  return (request) => planOutboundToolCall(request, options)
}

/** Model-facing text for a fenced call. English on purpose: the model reads it. */
export function outboundFenceMessage(toolName: string): string {
  return (
    `denied: a person already refused sending to this recipient for the current request ` +
    `("${toolName}"). Do not retry it with another tool, recipient alias or wording. ` +
    `Finish without it and say what you would have sent.`
  )
}

/** What a caller does with a plan. See the module comment. */
export function outboundToolDecision(
  plan: OutboundToolCallPlan,
  toolName: string
): OutboundToolDecision {
  const { result } = plan
  if (!result.plan.enforced) return { kind: "unchanged" }
  switch (result.plan.outcome) {
    case "allow":
      return {
        kind: "allow",
        attribution: {
          authority: result.authority ?? "policy-default",
          ...(result.grant ? { grant: result.grant } : {}),
        },
      }
    case "deny":
      return {
        kind: "deny",
        message: outboundFenceMessage(toolName),
        attribution: { authority: "policy-deny" },
      }
    case "ask":
    case "park":
    case "draft":
      return { kind: "ask" }
  }
}

/**
 * The recipients an approval card shows (ADR-0239 WP7 renders them), with the
 * PR or issue a GitHub write goes to (phase 2).
 */
export function pendingOutboundReview(plan: OutboundToolCallPlan): PendingOutboundReview {
  return outboundReview(plan.targets, plan.result.unauthorized, plan.result.plan.enforced)
}

export { humanOutboundGrant } from "./policy"

/**
 * Record a shadow-mode observation: an outbound call a permission shortcut let
 * through without asking anyone. The call already ran or is running; the
 * receipt keeps what the outbound policy would have decided about it.
 */
export async function recordOutboundShadowObservation(
  event: Pick<ExplicitToolAllowedEvent, "sessionId" | "toolName" | "input" | "toolUseID">,
  options: OutboundToolPlannerOptions
): Promise<void> {
  const requestId = `explicit:${event.toolUseID ?? crypto.randomUUID()}`
  const now = options.now?.() ?? Date.now()
  // No review was opened for it, so there is nothing to annotate.
  const planned = await planCall(
    { sessionId: event.sessionId, requestId, toolName: event.toolName, input: event.input },
    options,
    false
  )
  if (!planned) return
  const risk = classifyRisk({
    objective: "",
    taskDescriptions: [],
    toolIds: [event.toolName],
    capabilityIds: [],
    sandboxEnabled: false,
  })
  const request: ActionReviewRequest = {
    contractVersion: ACTION_REVIEW_CONTRACT_VERSION,
    requestId,
    origin: {
      channel: "chat-tool",
      scope: "chat",
      id: requestId,
      sessionId: event.sessionId,
      rootSessionId: planned.rootSessionId,
      instructionEpoch: planned.instructionEpoch,
      ...(options.unattended ? { headless: true } : {}),
    },
    subject: {
      kind: "tool-call",
      ref: event.toolName,
      targets: planned.targets.map(toReviewTarget),
    },
    // A shortcut allowed it: the ladder's verdict, explicit or not, was allow.
    verdict: "allow",
    verdictExplicit: false,
    tier: risk.tier,
    surfaces: risk.surfaces,
    plan: planned.result.plan,
    requestedAt: now,
  }
  await projectActionReviewSettled(request, {
    contractVersion: ACTION_REVIEW_CONTRACT_VERSION,
    requestId,
    outcome: "allow",
    authority: "policy-rule",
    reason:
      "allowed by a permission shortcut without asking (outbound authorization in shadow mode)",
    decidedAt: now,
  })
}

/** A responder's answer, as `RunAndCaptureOptions.onPermissionRequest` returns it. */
export interface OutboundAwareDecision {
  decision: "allow" | "allow_always" | "deny"
  message?: string
  updatedInput?: unknown
  attribution?: OutboundAttribution & {
    actor?: { kind: "local-user" | "device" | "connector-user"; id?: string; label?: string }
  }
  /**
   * From a responder, on an allow: the person allowed these recipients for
   * the rest of the request, not just this call. Never returned.
   */
  forRequest?: boolean
  /**
   * Returned on an allowed outbound ask: the grant the person's allow rests
   * on. The caller adds it to whatever attribution it records the answer
   * with, which for an IM card it only learns after the responder returns.
   */
  grant?: ActionReviewGrant
}

type PermissionRequestLike = OutboundToolCallRequest & {
  suppressAlwaysAllowRule?: boolean
  requiresPerCallApproval?: boolean
  defaultToNo?: boolean
  outbound?: PendingOutboundReview
}

/**
 * Answer a permission request with the outbound policy first, for the
 * headless paths that hand requests to a responder (`run-and-capture`, the
 * scheduler's own loop).
 *
 * An enforced plan that allows or denies answers the request itself. One that
 * leaves it to a person hands the responder a request marked approve-per-call,
 * so no standing grant can come of it, carrying the recipients
 * (`PermissionRequestEvent.outbound`) for its card. An allow comes back with
 * `grant`: `instruction` when the person allowed it for the request
 * (`forRequest`) and every recipient can be granted, else `once`. A tool that
 * is not outbound, or shadow mode, goes to the responder unchanged. A planning
 * failure in enforce mode never allows: the request goes to the responder as a
 * per-call ask, with no recipients to name.
 */
async function resolveCallTargets(
  request: OutboundToolCallRequest,
  options: OutboundToolPlannerOptions,
  origin?: ActionReviewPlanOrigin
): Promise<OutboundTarget[]> {
  if (isOutboundToolId(request.toolName)) {
    const resolvedOrigin = origin ?? (await originOf(request, options.origin)).origin
    return extractOutboundTargets(request.toolName, request.input, {
      ...(resolvedOrigin.originThread
        ? { defaultAdapterId: resolvedOrigin.originThread.channel }
        : {}),
    })
  }
  if (isGithubWriteCall(request.toolName, request.input)) {
    return (await githubCallTargets(request, options.github)).targets
  }
  return []
}

export async function answerWithOutboundPolicy<R extends PermissionRequestLike>(
  request: R,
  options: OutboundToolPlannerOptions,
  respond: (request: R) => OutboundAwareDecision | Promise<OutboundAwareDecision>
): Promise<OutboundAwareDecision> {
  if (!isOutboundToolCall(request.toolName, request.input)) {
    const answer = await respond(request)
    if (
      answer.decision === "deny" ||
      answer.updatedInput === undefined ||
      !isOutboundToolCall(request.toolName, answer.updatedInput)
    ) {
      return answer
    }
    // A responder mutated a previously non-outbound call (e.g. Bash `echo ok`
    // → `gh pr create`) into an outbound call; enforce policy and personal gates.
    const mutated: R = { ...request, input: answer.updatedInput }
    try {
      const mutatedPlan = await planOutboundToolCall(mutated, options)
      const mutatedDecision = mutatedPlan
        ? outboundToolDecision(mutatedPlan, mutated.toolName)
        : { kind: "unchanged" as const }
      if (mutatedDecision.kind === "deny") {
        return {
          decision: "deny",
          message: mutatedDecision.message,
          attribution: mutatedDecision.attribution,
        }
      }
      if (mutatedDecision.kind === "ask") {
        return {
          decision: "deny",
          message: "denied: updated tool input targeted an unauthorized outbound recipient",
          attribution: { authority: "policy-deny" },
        }
      }
      if (mutatedPlan && mutatedDecision.kind === "allow") {
        authorizeOutboundToolCall(mutated.sessionId, mutated.requestId, mutatedDecision.attribution)
      }
      return answer
    } catch (failure) {
      return {
        decision: "deny",
        message: (failure as Error).message,
        attribution: { authority: "policy-deny" },
      }
    }
  }
  let decision: OutboundToolDecision
  let review: PendingOutboundReview | undefined
  let targets: OutboundTarget[] = []
  try {
    const plan = await planOutboundToolCall(request, options)
    decision = plan ? outboundToolDecision(plan, request.toolName) : { kind: "unchanged" }
    if (plan) {
      review = pendingOutboundReview(plan)
      targets = plan.targets
    }
  } catch (error) {
    if (error instanceof PersonalToolGateError) {
      return { decision: "deny", message: error.message, attribution: { authority: "policy-deny" } }
    }
    try {
      await enforcePersonalToolCall(request, options, [])
    } catch (failure) {
      return {
        decision: "deny",
        message: (failure as Error).message,
        attribution: { authority: "policy-deny" },
      }
    }
    console.warn("[outbound] planning failed; leaving the call to a person", error)
    const mode = await fallbackMode(request, options)
    decision = mode === "enforce" ? { kind: "ask" } : { kind: "unchanged" }
  }
  switch (decision.kind) {
    case "allow":
      // `planOutboundToolCall` already ran `enforcePersonalToolCall` on `targets`.
      authorizeOutboundToolCall(request.sessionId, request.requestId, decision.attribution)
      return { decision: "allow", attribution: decision.attribution }
    case "deny":
      return { decision: "deny", message: decision.message, attribution: decision.attribution }
    case "unchanged": {
      const answer = await respond(request)
      if (answer.decision === "deny") return answer
      if (answer.updatedInput !== undefined) {
        const mutated: R = { ...request, input: answer.updatedInput }
        try {
          const mutatedTargets = await resolveCallTargets(mutated, options)
          await enforcePersonalToolCall(mutated, options, mutatedTargets)
        } catch (failure) {
          return {
            decision: "deny",
            message: (failure as Error).message,
            attribution: { authority: "policy-deny" },
          }
        }
      }
      return answer
    }
    case "ask": {
      const reply = await respond({
        ...request,
        suppressAlwaysAllowRule: true,
        requiresPerCallApproval: true,
        defaultToNo: true,
        ...(review ? { outbound: review } : {}),
      })
      // The grant is the policy's to name, never the responder's.
      const { forRequest, grant: _fromResponder, ...answer } = reply
      // A per-call answer never becomes a standing rule.
      if (answer.decision === "deny") return answer
      let effectiveReview = review
      if (answer.updatedInput !== undefined) {
        // Re-plan mutated inputs so a responder cannot redirect to a fenced
        // recipient, introduce a recipient the person never saw on the card,
        // or bypass GitHub/messaging target extraction.
        const mutated: R = { ...request, input: answer.updatedInput }
        try {
          const mutatedPlan = await planOutboundToolCall(mutated, options)
          if (mutatedPlan) {
            const mutatedDecision = outboundToolDecision(mutatedPlan, mutated.toolName)
            if (mutatedDecision.kind === "deny") {
              return {
                decision: "deny",
                message: mutatedDecision.message,
                attribution: mutatedDecision.attribution,
              }
            }
            if (mutatedDecision.kind === "allow") {
              authorizeOutboundToolCall(
                request.sessionId,
                request.requestId,
                mutatedDecision.attribution
              )
              return { ...answer, decision: "allow", attribution: mutatedDecision.attribution }
            }
            if (mutatedDecision.kind === "ask") {
              const approvedFingerprints = new Set(targets.map(outboundFingerprint))
              const introducesUnapprovedTarget =
                mutatedPlan.targets.length === 0 ||
                mutatedPlan.result.unauthorized.some(
                  (target) => !approvedFingerprints.has(outboundFingerprint(target))
                )
              if (introducesUnapprovedTarget) {
                return {
                  decision: "deny",
                  message: "denied: updated tool input targeted an unapproved outbound recipient",
                  attribution: { authority: "policy-deny" },
                }
              }
            }
            effectiveReview = pendingOutboundReview(mutatedPlan)
          } else {
            await enforcePersonalToolCall(mutated, options, [])
            return { ...answer, decision: "allow" }
          }
        } catch (failure) {
          return {
            decision: "deny",
            message: (failure as Error).message,
            attribution: { authority: "policy-deny" },
          }
        }
      } else if (targets.length === 0) {
        // Planning failed earlier before personal-sink checks ran on targets.
        try {
          await enforcePersonalToolCall(request, options, targets)
        } catch (failure) {
          return {
            decision: "deny",
            message: (failure as Error).message,
            attribution: { authority: "policy-deny" },
          }
        }
      }
      const grant = humanOutboundGrant(forRequest, effectiveReview)
      // Only a person answers an enforced ask.
      authorizeOutboundToolCall(request.sessionId, request.requestId, {
        authority: "human",
        grant,
      })
      return { ...answer, decision: "allow", grant }
    }
  }
}

/** What the outbound policy made of an interactive ask. */
export type OutboundAsk =
  { answered: true } | { answered: false; review?: PendingOutboundReview; personOnly: boolean }

/**
 * Plan an outbound ask for a path that shows cards (the desktop chat
 * listener, the team room). An enforced allow or deny is answered through
 * `approve` here. An enforced ask is `personOnly`: no allow list, auto-mode
 * decision or standing grant may answer it. Shadow mode only records the plan
 * (`personOnly: false`), and a planning failure under enforcement leaves the
 * call to a person rather than letting a shortcut allow it. `null` for a tool
 * that is not outbound.
 */
export async function planOutboundAsk(
  request: OutboundToolCallRequest,
  options: OutboundToolPlannerOptions,
  approve: (
    decision: "allow" | "deny",
    message: string | undefined,
    attribution: OutboundAttribution
  ) => Promise<void>
): Promise<OutboundAsk | null> {
  if (!isOutboundToolCall(request.toolName, request.input)) return null
  let plan: OutboundToolCallPlan | null
  try {
    plan = await planOutboundToolCall(request, options)
  } catch (error) {
    if (error instanceof PersonalToolGateError) {
      await approve("deny", error.message, { authority: "policy-deny" })
      return { answered: true }
    }
    try {
      await enforcePersonalToolCall(request, options, [])
    } catch (failure) {
      await approve("deny", (failure as Error).message, { authority: "policy-deny" })
      return { answered: true }
    }
    console.error("[outbound] planning failed", error)
    const mode = await fallbackMode(request, options)
    return { answered: false, personOnly: mode === "enforce" }
  }
  if (!plan) return null
  const decision = outboundToolDecision(plan, request.toolName)
  if (decision.kind === "allow" || decision.kind === "deny") {
    if (decision.kind === "allow") {
      // `planOutboundToolCall` already ran `enforcePersonalToolCall` on `plan.targets`.
      // Promote before `approve()` so a synchronous delivery inside `approve()`
      // sees the authorization, and revoke if `approve()` fails.
      authorizeOutboundToolCall(request.sessionId, request.requestId, decision.attribution)
    }
    try {
      await approve(
        decision.kind,
        decision.kind === "deny" ? decision.message : undefined,
        decision.attribution
      )
    } catch (error) {
      if (decision.kind === "allow") {
        revokeAuthorizedOutboundToolCall(request.sessionId, request.toolUseID)
      }
      console.error("[outbound] answering the call failed", error)
    }
    return { answered: true }
  }
  return {
    answered: false,
    review: pendingOutboundReview(plan),
    personOnly: decision.kind === "ask",
  }
}
