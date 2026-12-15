/**
 * `verified-fresh-agent` orchestration (ADR-0117, deferred by ADR-0164).
 *
 * After the main agent finishes its turn, a brand-new agent with NONE of that
 * turn's context checks the result. "None" is the contract, not a mood:
 *
 *  - a NEW session, minted here, never the main one and never a reused one
 *  - no memory recall: `resolveSendOptions` only injects memory when handed
 *    `memoryDeps`, and this module never hands it any
 *  - no twin, no project-knowledge deps, no tool history: the verifier sees
 *    exactly three things, the user's request, the main turn's final reply
 *    and, when captured, the turn's own changes
 *  - read-only authority (`plan`), because a headless session has nobody to
 *    answer a permission prompt and a verifier that edits is not a verifier
 *
 * It rides the EXISTING headless executor, `runAndCaptureAssistantReply`,
 * exactly as the plugin agent-turn, the connector auto-reply and the Squad
 * runtime do. There is no second executor here, only a different input.
 *
 * Two halves. `runVerifiedFreshAgentTurn` is the turn itself, pure over
 * injected deps so the contract above is pinned by tests rather than hoped
 * for. `armVerifiedFreshAgentFollowup` is the trigger: the chat controller
 * arms it before the main send and it watches the chat store for the turn to
 * settle, which covers the SDK, standalone and external-agent paths with one
 * subscription instead of a hook in each settle site.
 *
 * ## Dormant on companion shells, on purpose
 *
 * A phone or a paired browser drives the host's chat over the companion
 * transport, but the headless capture path was never wired for that route:
 * `runAndCaptureAssistantReply` subscribes to the local event channel and
 * admits against the local execution broker, both of which describe the
 * process that owns the sidecar. Rather than let the verifier appear to run
 * and never answer, the follow-up refuses to arm there with a named reason,
 * the picker shows the option disabled with the same reason
 * (`chatOrchestrationUnavailableReason`) and `verified-fresh-agent.test.ts`
 * pins both. Removing this gate means wiring the capture path over the
 * companion transport first.
 */

import type { TurnOutcome } from "@cognia/agent-config-types/turn-outcome"
import type { UIMessage } from "ai"
import type { ChatSession, SendContent, SendOptions } from "@cognia/agent-config-types"
import type { ChatStatus } from "@/stores/chat/chat-store"
import type { HostProfile } from "@/lib/platform/capabilities"
import {
  isVerificationVerdictPart,
  type VerificationVerdict,
  type VerificationVerdictPart,
} from "@/lib/chat/parts-extensions"
import { heldChildRunOwnership, holdChildRunOwnership } from "@/lib/execution/child-run-ownership"
import { extractAssistantText } from "@/lib/chat/message-text"
import { extractJson } from "@cognia/eval-core/json"
import { automatedTurnMetadata } from "@cognia/agent-config-types/automated-turn"
import type { WorkspaceDiffSnapshot } from "@/lib/git/workspace-diff"
import { chatTurnOutcomeOf } from "@/lib/chat/continuation"
import { unlessAborted } from "@/lib/utils/abort"
import { resolvePrompt, resolvePromptAsync } from "@/lib/prompts/resolve"
import { definePrompt } from "@/lib/prompts/types"

// ---- Prompt -----------------------------------------------------------------
//
// The verifier's system prompt is editable in the Prompt Center (ADR-0236);
// the verdict keys the parser reads are required fragments an override cannot
// drop. The request is inspect-only protocol text rendered from its
// definition: its closing line restates the JSON-only answer.

/** Live values are clipped to this; far above any request, reply or capped diff. */
const LIVE_VALUE_MAX = 1_000_000

export const VERIFIER_PROMPT = definePrompt({
  id: "agent.verifier.system",
  contractVersion: 1,
  kind: "role",
  group: "agents",
  operation: "replace-template",
  scopes: ["account", "workspace", "session"],
  activation: "next-operation",
  // The reply is parsed as a verdict; a missing verdict reads as "unsure".
  risk: "protocol",
  hosts: ["app"],
  maxChars: 8_000,
  requiredFragments: ['"verdict"', '"summary"', '"points"'],
  outputContract:
    'One JSON object {"verdict": "pass" | "fail" | "unsure", "summary": string, "points": string[]}; points are trimmed and capped at 20. A reply without a recognised verdict is recorded as "unsure".',
  consumers: ["lib/agent/composition/verified-fresh-agent.ts"],
  defaultBody: [
    "You are an independent verifier. Another agent has just answered a user's request.",
    "You share none of its context: you did not see its reasoning, its tool calls or its memory, and you must not assume any of it.",
    "Judge only what is in front of you: the user's request, the agent's final reply and, when present, the diff of what changed on disk.",
    "You may read files in the working directory to check claims, but you must not modify anything.",
    "Decide whether the reply actually satisfies the request. Look for claims the diff does not support, work the request asked for that is missing, and errors in what was done.",
    "Answer with ONLY a JSON object, nothing before or after it and no markdown fences:",
    '{"verdict": "pass" | "fail" | "unsure", "summary": "<one or two sentences>", "points": ["<one concrete finding per entry>"]}',
    'Use "pass" when the request is met and you found no material problem, "fail" when it is not met or you found one, and "unsure" when you cannot tell from the evidence.',
    "Keep every point specific and under 200 characters. Do not invent problems you cannot point at.",
  ].join("\n"),
})

/**
 * The verifier's one user turn: the request, the reply and the diff section,
 * then the closing line asking for the JSON object.
 */
export const VERIFICATION_REQUEST_PROMPT = definePrompt({
  id: "agent.verifier.request",
  contractVersion: 1,
  kind: "protocol",
  group: "agents",
  operation: "inspect-only",
  scopes: [],
  activation: "next-operation",
  risk: "protocol",
  hosts: ["app"],
  variables: [
    { name: "request", required: true, maxChars: LIVE_VALUE_MAX },
    { name: "reply", required: true, maxChars: LIVE_VALUE_MAX },
    { name: "diffSection", required: true, maxChars: LIVE_VALUE_MAX },
  ],
  consumers: ["lib/agent/composition/verified-fresh-agent.ts"],
  defaultBody: [
    "## The user's request",
    "{{request}}",
    "",
    "## The agent's final reply",
    "{{reply}}",
    "",
    "{{diffSection}}",
    "",
    "Verify the reply against the request and answer with the JSON object.",
  ].join("\n"),
})

export interface VerificationPromptInput {
  request: string
  reply: string
  diff: WorkspaceDiffSnapshot | null
}

export function buildVerificationPrompt(input: VerificationPromptInput): string {
  let diffSection: string
  if (input.diff?.unavailable) {
    diffSection = "## Turn changes\nTurn changes unavailable. Do not infer that no files changed."
  } else if (input.diff) {
    const count = input.diff.fileCount
    diffSection = [
      `## Turn changes (${count} file${count === 1 ? "" : "s"}${input.diff.truncated ? ", truncated" : ""})`,
      ...(input.diff.omittedFiles
        ? [
            `Partial evidence. ${input.diff.omittedFiles} paths omitted, including ${input.diff.readErrors ?? 0} failed reads.`,
          ]
        : []),
      ...(input.diff.text
        ? [
            "Changes marked unknown cannot be attributed to the agent.",
            "```diff",
            input.diff.text,
            "```",
          ]
        : [
            input.diff.omittedFiles || input.diff.truncated
              ? "No textual changes available."
              : "No changes recorded.",
          ]),
    ].join("\n")
  } else {
    diffSection = "## Turn changes\nNo working directory was attached."
  }
  return resolvePrompt(VERIFICATION_REQUEST_PROMPT, {
    values: {
      request: input.request.trim() || "(empty)",
      reply: input.reply.trim() || "(empty)",
      diffSection,
    },
  }).text
}

// ---- Verdict parsing --------------------------------------------------------

export interface ParsedVerdict {
  verdict: VerificationVerdict
  summary: string
  points: string[]
}

const VERDICTS: readonly VerificationVerdict[] = ["pass", "fail", "unsure"]

function cleanPoints(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0)
    .slice(0, 20)
}

/**
 * Tolerant: a verifier that answers in plain sentences still yields an
 * `unsure` verdict carrying its text, never a throw. A missing verdict is
 * `unsure`, not `pass`, because a verifier that failed to decide must not
 * read as approval.
 */
export function parseVerificationVerdict(text: string): ParsedVerdict {
  const trimmed = text.trim()
  let parsed: unknown = null
  try {
    parsed = extractJson<unknown>(trimmed)
  } catch {
    parsed = null
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    const verdict = VERDICTS.includes(obj.verdict as VerificationVerdict)
      ? (obj.verdict as VerificationVerdict)
      : "unsure"
    const summary = typeof obj.summary === "string" ? obj.summary.trim() : ""
    return { verdict, summary, points: cleanPoints(obj.points) }
  }
  return { verdict: "unsure", summary: trimmed.slice(0, 600), points: [] }
}

// ---- The verification turn --------------------------------------------------

type ReadSettledChanges = (
  sessionId: string,
  runId: number,
  assistantMessageId: string
) => Promise<Parameters<typeof import("@/lib/git/workspace-diff").readTurnDiff>[0]>

export interface VerifiedFreshAgentTurnInput {
  readSettledChanges?: ReadSettledChanges
  /** The durable identity reserved before this follow-up was launched. */
  runningCard?: VerificationVerdictPart
  mainSessionId: string
  chatRunId?: number
  assistantMessageId?: string
  mainSessionTitle?: string
  request: string
  reply: string
  /** The main turn's effective working directory, or `null` when it had none. */
  cwd: string | null
  projectId?: string
  signal?: AbortSignal
}

/**
 * Narrow structural view of `resolveSendOptions`'s context: the fields this
 * module is allowed to set. Memory, twin and project-knowledge deps are
 * deliberately not representable here, which is how "no shared context" is
 * enforced by the type as well as by the test.
 */
export interface VerifierSendContext {
  session: ChatSession | null
  character: null
  appSettings: unknown
  isDispatchedSubagent: true
  agentKind: "subagent"
  compositionSelection: { presetId: "standard"; authority: "plan"; orchestration: "direct" }
}

export interface VerifiedFreshAgentTurnDeps {
  createSession: (
    partial: Pick<ChatSession, "title" | "systemPrompt" | "permissionMode"> & {
      workingDir?: string
      projectId?: string
      programmaticCreator?: string
    }
  ) => Promise<{ id: string }>
  getSession: (sessionId: string) => Promise<ChatSession | undefined>
  getSettings: () => Promise<unknown>
  resolveSendOptions: (ctx: VerifierSendContext) => Promise<SendOptions>
  runAndCapture: (
    sessionId: string,
    prompt: SendContent,
    options: SendOptions,
    cap: {
      signal?: AbortSignal
      timeoutMs?: number
      execution?: {
        kind: "subagent"
        label: string
        sessionId: string
        projectId?: string
      }
    }
  ) => Promise<{
    text: string
    messageId?: string
    /** How the verifier's turn ended; an unfinished one cannot pass. */
    turnOutcome?: TurnOutcome
  }>
  readDiff: (
    sessionId: string,
    chatRunId: number | undefined,
    assistantMessageId: string | undefined,
    signal: AbortSignal
  ) => Promise<WorkspaceDiffSnapshot>
  persistTranscript: (sessionId: string, messages: UIMessage[]) => Promise<void>
}

export interface VerifiedFreshAgentTurnResult {
  verificationSessionId: string
  parsed: ParsedVerdict
  diffIncluded: boolean
  diffStatus?: VerificationVerdictPart["diffStatus"]
  rawText: string
}

function verificationDiffStatus(
  diff: WorkspaceDiffSnapshot
): VerificationVerdictPart["diffStatus"] {
  const incomplete = diff.truncated || diff.omittedFiles || diff.readErrors
  if (diff.unavailable || (!diff.text && incomplete)) return "unavailable"
  if (!diff.text) return "empty"
  return incomplete ? "partial" : "complete"
}

export const VERIFICATION_TIMEOUT_MS = 5 * 60 * 1000

async function productionTurnDeps(
  reservedId?: string,
  readSettledChanges?: ReadSettledChanges
): Promise<VerifiedFreshAgentTurnDeps> {
  const [sessions, settings, buildOptions, runner, messages, diff] = await Promise.all([
    import("@/lib/db/sessions"),
    import("@/lib/db/settings"),
    import("@/lib/claude/build-options"),
    import("@/lib/ai/agent/execution/run-and-capture"),
    import("@/lib/db/messages"),
    import("@/lib/git/workspace-diff"),
  ])
  return {
    createSession: (partial) =>
      sessions.createSession(partial, undefined, reservedId ? { id: reservedId } : undefined),
    getSession: (id) => sessions.getSession(id),
    getSettings: () => settings.getSettings().catch(() => undefined),
    resolveSendOptions: (ctx) =>
      buildOptions.resolveSendOptions({
        ...ctx,
        appSettings: (ctx.appSettings ?? null) as Parameters<
          typeof buildOptions.resolveSendOptions
        >[0]["appSettings"],
      }),
    runAndCapture: (sessionId, prompt, options, cap) =>
      runner.runAndCaptureAssistantReply(sessionId, prompt, options, cap),
    readDiff: async (sessionId, chatRunId, assistantMessageId, signal) => {
      if (chatRunId === undefined || !assistantMessageId || !readSettledChanges)
        return diff.UNAVAILABLE_TURN_DIFF
      const record = await readSettledChanges(sessionId, chatRunId, assistantMessageId)
      return diff.readTurnDiff(record, { signal })
    },
    persistTranscript: (sessionId, list) => messages.persistMessages(sessionId, list),
  }
}

export function verificationSessionTitle(mainTitle: string | undefined): string {
  const base = mainTitle?.trim()
  return base ? `Verify: ${base}` : "Verify: untitled turn"
}

/**
 * Run the verifier once and return its verdict. The verification session is
 * persisted with the exact prompt and the verifier's reply, so opening it
 * later shows what the verifier was told and what it said, and lets the user
 * continue the conversation with it.
 */
export async function runVerifiedFreshAgentTurn(
  input: VerifiedFreshAgentTurnInput,
  deps?: VerifiedFreshAgentTurnDeps
): Promise<VerifiedFreshAgentTurnResult> {
  const timeout = AbortSignal.timeout(VERIFICATION_TIMEOUT_MS)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  signal.throwIfAborted()
  const d =
    deps ??
    (await productionTurnDeps(input.runningCard?.verificationSessionId, input.readSettledChanges))
  const cwd = input.cwd?.trim() || null

  const diff = cwd
    ? await unlessAborted(
        d.readDiff(input.mainSessionId, input.chatRunId, input.assistantMessageId, signal),
        signal
      ).catch(() => {
        signal.throwIfAborted()
        return { text: "", fileCount: 0, truncated: false, unavailable: true }
      })
    : null
  const prompt = buildVerificationPrompt({ request: input.request, reply: input.reply, diff })
  // Resolved in the MAIN session's scope: the verifier session does not exist
  // yet, and a customization made for this chat should check this chat.
  const system = await resolvePromptAsync(VERIFIER_PROMPT, {
    context: { sessionId: input.mainSessionId, workspaceId: input.projectId },
  })
  signal.throwIfAborted()

  const created = await d.createSession({
    title: verificationSessionTitle(input.mainSessionTitle),
    programmaticCreator: "verification-agent",
    systemPrompt: system.text,
    permissionMode: "plan",
    ...(cwd ? { workingDir: cwd } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
  })
  if (created.id === input.mainSessionId) {
    throw new Error("verified-fresh-agent: the verification session must not be the main session")
  }
  const verificationSessionId = created.id

  const [session, appSettings] = await Promise.all([
    d.getSession(verificationSessionId),
    d.getSettings(),
  ])
  if (!session) throw new Error("Verification session unavailable")
  signal.throwIfAborted()
  const sendOptions = await d.resolveSendOptions({
    session,
    character: null,
    appSettings,
    isDispatchedSubagent: true,
    agentKind: "subagent",
    compositionSelection: { presetId: "standard", authority: "plan", orchestration: "direct" },
  })
  // Read-only, decided at THIS call site (see `lib/plugin/api/agent-turn.ts`
  // on why a headless caller must pin the mode itself). Also drop any resume
  // identity: a fresh session has none, and a stale one would be shared
  // context by the back door.
  sendOptions.permissionMode = "plan"
  delete sendOptions.resumeSessionId

  signal.throwIfAborted()
  const result = await d.runAndCapture(verificationSessionId, prompt, sendOptions, {
    timeoutMs: VERIFICATION_TIMEOUT_MS,
    signal,
    execution: {
      kind: "subagent",
      label: `Verify ${input.mainSessionId.slice(0, 8)}`,
      sessionId: verificationSessionId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    },
  })

  const answer = {
    verificationSessionId,
    parsed: verdictOfTurn(result.text, result.turnOutcome),
    diffIncluded: Boolean(diff && diff.text),
    ...(diff ? { diffStatus: verificationDiffStatus(diff) } : {}),
    rawText: result.text,
  }
  const transcript: UIMessage[] = [
    {
      id: `${verificationSessionId}:request`,
      role: "user",
      parts: [{ type: "text", text: prompt }],
      // The verifier's framed request, not the person's (ADR-0239).
      metadata: automatedTurnMetadata("verifier"),
    },
    {
      id: result.messageId || `${verificationSessionId}:verdict`,
      role: "assistant",
      parts: [{ type: "text", text: result.text }],
      // Keep the adjudicated verdict (including incomplete-turn downgrades)
      // with the child in case the separate parent card update is interrupted.
      ...(input.runningCard
        ? {
            metadata: { verificationVerdict: completedCard(input.runningCard, answer, Date.now()) },
          }
        : {}),
    },
  ]
  await d.persistTranscript(verificationSessionId, transcript).catch(() => undefined)

  return answer
}

function completedCard(
  running: VerificationVerdictPart,
  result: VerifiedFreshAgentTurnResult,
  completedAt: number
): VerificationVerdictPart {
  return {
    ...running,
    status: "completed",
    verificationSessionId: result.verificationSessionId,
    ...result.parsed,
    diffIncluded: result.diffIncluded,
    ...(result.diffStatus ? { diffStatus: result.diffStatus } : {}),
    completedAt,
  }
}

/**
 * The verdict a verifier turn may be held to.
 *
 * A turn that did not finish — a step or money ceiling, a reply cut at the
 * token limit — can still have produced a well-formed `pass` before it
 * stopped. That is not a decision the verifier reached, so it reads as
 * `unsure`; a `fail` stands, since refusing on partial evidence is safe.
 */
export function verdictOfTurn(text: string, outcome: TurnOutcome | undefined): ParsedVerdict {
  const parsed = parseVerificationVerdict(text)
  if (!outcome || outcome.kind === "completed" || parsed.verdict !== "pass") return parsed
  return { ...parsed, verdict: "unsure" }
}

// ---- The follow-up trigger --------------------------------------------------

type VerificationUnavailableReason = "companionShell" | "webStandalone"
export type VerificationFollowupRefusal = VerificationUnavailableReason | "noSession" | "staleTurn"

export interface ArmVerificationInput {
  /** The chat controller owns the attribution tracker and its settle barrier. */
  readSettledChanges?: ReadSettledChanges
  sessionId: string
  turnMessageId?: string | null
  chatRunId?: number
  /** The user's request as sent to the provider, without attachments. */
  request: string
  cwd: string | null
  projectId?: string
  mainSessionTitle?: string
  /**
   * Message IDs present BEFORE the main turn began. Captured synchronously by
   * `agent-chat-send.ts` prior to dynamic import / turn execution so a fast
   * main reply that finishes before subscription installation is still
   * recognized as new rather than skipped.
   */
  knownMessageIds?: ReadonlySet<string>
}

interface SessionSliceView {
  runId?: number
  messages: UIMessage[]
  status: ChatStatus
  errorDiagnostic: unknown
}

export interface VerificationFollowupStore {
  getState: () => {
    sessions: Record<string, SessionSliceView | undefined>
    replaceSessionMessages: (sessionId: string, messages: UIMessage[]) => void
  }
  subscribe: (listener: () => void) => () => void
}

export interface VerificationFollowupDeps {
  store: VerificationFollowupStore
  persist: (sessionId: string, card: UIMessage, updateOnly: boolean) => Promise<void>
  run: (input: VerifiedFreshAgentTurnInput) => Promise<VerifiedFreshAgentTurnResult>
  hostProfile: () => HostProfile
  now: () => number
  /** Message id for the running card, minted before the verifier session exists. */
  messageId: () => string
  sessionId?: () => string
}

export type ArmVerificationResult =
  | {
      armed: true
      settled: Promise<void>
    }
  | {
      armed: false
      reason: VerificationFollowupRefusal
    }

/**
 * Profiles without local Host capture / sidecar ownership: un-paired browser
 * (`web-standalone`) and companion shells cannot execute `runVerifiedFreshAgentTurn`.
 */
const VERIFICATION_REASONS: Record<HostProfile, VerificationUnavailableReason | null> = {
  desktop: null,
  headless: null,
  "web-standalone": "webStandalone",
  "mobile-companion": "companionShell",
  "cloud-companion": "companionShell",
}

const activeSessionFollowups = new Map<string, () => void>()

export function verificationAvailableOn(profile: HostProfile): boolean {
  return verificationUnavailableReason(profile) === null
}

export function verificationUnavailableReason(profile: HostProfile) {
  return VERIFICATION_REASONS[profile]
}

async function productionFollowupDeps(): Promise<VerificationFollowupDeps> {
  const [{ useChatStore }, messages, { detectHostProfile }, { captureDatabaseScope }] =
    await Promise.all([
      import("@/stores/chat"),
      import("@/lib/db/messages"),
      import("@/lib/platform/capabilities"),
      import("@/lib/db/schema"),
    ])
  const scope = captureDatabaseScope()
  return {
    store: useChatStore as unknown as VerificationFollowupStore,
    persist: (sessionId, card, updateOnly) =>
      messages.commitMessageDelta(sessionId, {
        scope,
        upserts: [card],
        requireSession: true,
        ...(updateOnly ? { updateOnlyIds: [card.id] } : {}),
      }),
    run: (input) => runVerifiedFreshAgentTurn(input),
    hostProfile: detectHostProfile,
    now: () => Date.now(),
    messageId: () => crypto.randomUUID(),
  }
}

function isSettled(status: ChatStatus): boolean {
  return status !== "streaming" && status !== "awaiting_approval"
}

/** Text of the last assistant message, provided it arrived after `knownIds`. */
export function newAssistantReply(
  messages: readonly UIMessage[],
  knownIds: ReadonlySet<string>
): string | null {
  return newAssistantAnswer(messages, knownIds)?.text ?? null
}

function newAssistantAnswer(messages: readonly UIMessage[], knownIds: ReadonlySet<string>) {
  let index = messages.length
  while (index > 0) {
    index -= 1
    const message = messages[index]
    if (message.role !== "assistant") continue
    if (knownIds.has(message.id)) return null
    const text = extractAssistantText(message).trim()
    return text ? { id: message.id, text } : null
  }
  return null
}

function replacePart(
  messages: UIMessage[],
  messageId: string,
  next: VerificationVerdictPart
): UIMessage[] {
  return messages.map((message) =>
    message.id === messageId
      ? { ...message, parts: [next] as unknown as UIMessage["parts"] }
      : message
  )
}

/**
 * Watch `sessionId` until the main turn settles, then run the verifier and
 * leave its verdict in the conversation.
 *
 * Refuses (with a reason) instead of arming on a companion shell. Arm AFTER
 * the session has been flipped to `streaming`: the watcher fires on the first
 * state where the session is no longer streaming, and reads the turn's
 * outcome from the slice, so a refused or cancelled turn (an error diagnostic,
 * or no new assistant message) runs no verifier.
 */
export async function armVerifiedFreshAgentFollowup(
  input: ArmVerificationInput,
  deps?: VerificationFollowupDeps
): Promise<ArmVerificationResult> {
  const d = deps ?? (await productionFollowupDeps())
  const reason = verificationUnavailableReason(d.hostProfile())
  if (reason) return { armed: false, reason }
  const initial = d.store.getState().sessions[input.sessionId]
  if (!initial) return { armed: false, reason: "noSession" }
  if (input.chatRunId !== undefined && input.chatRunId !== initial.runId)
    return { armed: false, reason: "staleTurn" }
  const anchor =
    input.turnMessageId ?? initial.messages.findLast((message) => message.role === "user")?.id
  const knownIds = input.knownMessageIds
    ? new Set(input.knownMessageIds)
    : new Set(initial.messages.map((message) => message.id))

  // Supersede any still-pending watcher on the same session so duplicate arm
  // calls or rapid back-to-back turns never run two verifiers for one turn.
  const priorCancel = activeSessionFollowups.get(input.sessionId)
  if (priorCancel) {
    activeSessionFollowups.delete(input.sessionId)
    priorCancel()
  }

  let resolveSettled: () => void = () => {}
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve
  })
  let done = false
  let unsubscribe: () => void = () => {}

  const supersede = () => {
    if (done) return
    done = true
    unsubscribe()
    resolveSettled()
  }
  activeSessionFollowups.set(input.sessionId, supersede)

  const onSettled = async (slice: SessionSliceView) => {
    if (slice.status !== "idle" || slice.errorDiagnostic) return
    const user = slice.messages.find((message) => message.role === "user" && message.id === anchor)
    if (chatTurnOutcomeOf(user?.metadata)?.state !== "completed") return
    const answer = newAssistantAnswer(slice.messages, knownIds)
    if (!answer) return

    // Let every listener pin the reply at this idle edge. Publishing the
    // verdict synchronously would make it the tracker's closing message.
    await Promise.resolve()

    const messageId = d.messageId()
    const running: VerificationVerdictPart = {
      type: "verification-verdict",
      status: "running",
      verificationSessionId: d.sessionId?.() ?? "s_" + crypto.randomUUID(),
      mainSessionId: input.sessionId,
      points: [],
      diffIncluded: false,
      startedAt: d.now(),
    }
    // Claim before publishing, then release after the final durable write.
    // Reopening this conversation in another window must not cancel a live reviewer.
    const release = await holdChildRunOwnership(running.verificationSessionId)
    try {
      const state = d.store.getState()
      const current = state.sessions[input.sessionId]
      const card: UIMessage = {
        id: messageId,
        role: "assistant",
        parts: [running] as unknown as UIMessage["parts"],
      }
      if (current && current.runId === slice.runId) {
        state.replaceSessionMessages(input.sessionId, [...current.messages, card])
      }

      let final: VerificationVerdictPart
      try {
        await d.persist(input.sessionId, card, false)
        const result = await d.run({
          runningCard: running,
          readSettledChanges: input.readSettledChanges,
          mainSessionId: input.sessionId,
          ...(input.chatRunId !== undefined
            ? { chatRunId: input.chatRunId, assistantMessageId: answer.id }
            : {}),
          mainSessionTitle: input.mainSessionTitle,
          request: input.request,
          reply: answer.text,
          cwd: input.cwd,
          ...(input.projectId ? { projectId: input.projectId } : {}),
        })
        final = completedCard(running, result, d.now())
      } catch (error) {
        final = {
          ...running,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
          completedAt: d.now(),
        }
      }
      const latest = d.store.getState()
      const list = latest.sessions[input.sessionId]?.messages
      if (list?.some((message) => message.id === messageId)) {
        latest.replaceSessionMessages(input.sessionId, replacePart(list, messageId, final))
      }
      // The tab may have closed. Patch only this existing card so closing the
      // pane cannot lose the verdict or resurrect a deleted conversation.
      await d.persist(
        input.sessionId,
        { ...card, parts: [final] as unknown as UIMessage["parts"] },
        true
      )
    } finally {
      release()
    }
  }

  const check = () => {
    if (done) return
    const slice = d.store.getState().sessions[input.sessionId]
    if (!slice || (input.chatRunId !== undefined && input.chatRunId !== slice.runId)) {
      done = true
      if (activeSessionFollowups.get(input.sessionId) === supersede) {
        activeSessionFollowups.delete(input.sessionId)
      }
      unsubscribe()
      resolveSettled()
      return
    }
    if (!isSettled(slice.status)) return
    done = true
    if (activeSessionFollowups.get(input.sessionId) === supersede) {
      activeSessionFollowups.delete(input.sessionId)
    }
    unsubscribe()
    void onSettled(slice)
      .catch((error) => console.warn("verified-fresh-agent follow-up failed", error))
      .finally(resolveSettled)
  }

  unsubscribe = d.store.subscribe(check)
  check()
  return { armed: true, settled }
}

/** Recover only local cards whose launching renderer has gone away. */
export async function recoverVerificationCards(
  sessionId: string,
  messages: UIMessage[]
): Promise<UIMessage[]> {
  const [{ captureDatabaseScope, getDb }, { commitMessageDelta }] = await Promise.all([
    import("@/lib/db/schema"),
    import("@/lib/db/messages"),
  ])
  const scope = captureDatabaseScope()
  const db = getDb()
  const claims = await heldChildRunOwnership()
  const recovered = new Map<string, UIMessage>()
  const updates: UIMessage[] = []
  for (const message of messages) {
    const part: unknown = message.parts?.[0]
    if (
      !isVerificationVerdictPart(part) ||
      part.status !== "running" ||
      part.mainSessionId !== sessionId
    )
      continue
    const childId = part.verificationSessionId
    if (claims?.has(childId)) continue
    scope.assertActive()
    // A terminal write may have won between the history read and the lock snapshot.
    const row = await db.messages.get(message.id)
    if (row?.sessionId !== sessionId) continue
    const current: unknown = row.parts[0]
    if (!isVerificationVerdictPart(current) || current.verificationSessionId !== childId) continue
    if (current.status !== "running") {
      recovered.set(message.id, { ...message, parts: row.parts })
      continue
    }
    const reply = childId
      ? await db.messages
          .where("sessionId")
          .equals(childId)
          .filter((row) => row.role === "assistant" && Boolean(row.metadata?.verificationVerdict))
          .first()
      : undefined
    const receipt = reply?.metadata?.verificationVerdict
    const hasReceipt =
      isVerificationVerdictPart(receipt) &&
      receipt.status === "completed" &&
      receipt.mainSessionId === sessionId &&
      receipt.verificationSessionId === childId
    // Without lock visibility, keep a sibling window's reviewer until its
    // deadline unless the child has already published a terminal receipt.
    if (!hasReceipt && claims === null && Date.now() - part.startedAt < VERIFICATION_TIMEOUT_MS)
      continue
    const final: VerificationVerdictPart = hasReceipt
      ? receipt
      : { ...part, status: "failed", completedAt: Date.now() }
    const restored = { ...message, parts: [final] as unknown as UIMessage["parts"] }
    updates.push(restored)
    recovered.set(message.id, restored)
  }
  if (updates.length) {
    await commitMessageDelta(sessionId, {
      scope,
      requireSession: true,
      updateOnlyIds: updates.map((message) => message.id),
      upserts: updates,
    })
  }
  return recovered.size ? messages.map((m) => recovered.get(m.id) ?? m) : messages
}
