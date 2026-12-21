/**
 * The Squad collaboration tools (the squads module's tool family, ADR-0250
 * §14 amendment; composed with the Squad template tools in `./agent-tools.ts`).
 *
 * These let a teammate, DURING its own dispatch turn, collaborate with the
 * rest of the team instead of producing an isolated output: message a peer,
 * publish/read the shared-memory blackboard, open or vote in a consensus, or
 * delegate a sub-task. This is the cognia analogue of Claude Code's
 * `SendMessage` + multi-agent coordination — the layer that turns a DAG of
 * parallel task runs into a team that actually talks.
 *
 * Host-routed because the work reaches the Zustand agent-team store and the
 * consensus / delegation / shared-memory orchestrators — TS the sidecar can't
 * import. {@link teamToolFamily} offers them on a team dispatch session (never
 * a character-team room) once `selfInvokeTools.teamCollaboration` is on
 * (opt-in), with
 * {@link TEAM_MESSAGING_PROTOCOL} as their instructions, and binds every call
 * to the teammate that issued it through the per-session team-dispatch
 * registry (`lib/ai/agent/execution/delegation/dispatch-context-registry.ts`).
 *
 * Every orchestrator call is reused verbatim — this module is pure glue:
 * argument shaping + identity binding + JSON-safe results for the model. The
 * PII gate on shared-memory writes lives in the orchestrator and is preserved.
 */

import { personalSinkContextForRun, type PersonalSinkContext } from "@/lib/execution/personal-sink"
import type {
  CastVoteInput,
  ConsensusRequest,
  ConsensusType,
  CreateConsensusInput,
  SharedMemoryEntry,
} from "@cognia/plugin-contract/types/agent/agent-team"
import type { AuditKind } from "@cognia/plugin-contract/types/connectors/audit"
import { conversationChannelFor } from "@/lib/chat/conversation-channel"
import type { OutboundAuthorization } from "@/lib/policy/action-review/plan-delivery"
import type {
  ModuleToolEntry,
  ModuleToolFamily,
  ToolCallContext,
  ToolSurfaceContext,
} from "@/lib/modules/manifest-types"
import { getTeamDispatchContext } from "@/lib/ai/agent/execution/delegation/dispatch-context-registry"
import type { TwinKnowledgeHit } from "./teammate/twin-context"
import {
  canSendMessage,
  describeSuppressedMessage,
  type RecentMessage,
} from "./gates/message-guard"
import { preparePersonalDerivedHistory } from "@/lib/execution/personal-visibility"
import { filterSharedMemoryEntriesForRun } from "@/lib/squads/memory/shared-memory-orchestrator"

/**
 * The collaboration tools' instructions, appended to the system prompt with
 * them. Teaches the two conventions the message guard and the
 * `<info_for_agent>` UI strip rely on. Kept here so the prompt + the tools agree.
 */
export const TEAM_MESSAGING_PROTOCOL = `TEAM MESSAGING PROTOCOL:
- Do NOT send idle/acknowledgement-only messages ("ok", "understood", "waiting for tasks", "收到", "明白"). Stay silent unless you have findings, a decision, a blocker, or a question. Such messages are dropped.
- Do not repeat a message a teammate already has, and do not rapid-fire the same teammate — batch your updates.
- Record durable findings, decisions, and results as a task comment (task_add_comment) — that is what the operator reads on the board; direct messages are ephemeral.
- If you must pass operational instructions to a teammate that the human operator should NOT see, wrap ONLY that hidden part in <info_for_agent> ... </info_for_agent>. Keep normal human-readable coordination outside the block. NEVER use this block in a message addressed to the user.`

/** How far back the message guard windows recent team messages (ms). */
const MESSAGE_GUARD_WINDOW_MS = 60_000

/** Canonical tool names. Kept in one place so the manifest + router agree. */
export const TEAM_TOOL_NAMES = {
  sendMessage: "team_send_message",
  publishMemory: "team_publish_memory",
  readMemory: "team_read_memory",
  requestConsensus: "team_request_consensus",
  vote: "team_vote",
  delegate: "team_delegate",
  delegationStatus: "team_delegation_status",
  collectDelegation: "team_collect_delegation",
  listMembers: "team_list_members",
  addTaskComment: "task_add_comment",
  getTask: "task_get",
  listTasks: "task_list",
  claimTask: "task_claim",
  twinKnowledgeSearch: "twin_knowledge_search",
  postToChat: "team_post_to_chat",
  proposeDecision: "team_propose_decision",
} as const

const ALL_TEAM_TOOL_NAMES: ReadonlySet<string> = new Set(Object.values(TEAM_TOOL_NAMES))

/** Is this tool name one of the collaboration tools? */
export function isTeamTool(name: string): boolean {
  return ALL_TEAM_TOOL_NAMES.has(name)
}

/** Identity of the teammate making the call, resolved from the session registry. */
export interface TeamToolCaller {
  teamId: string
  teammateId: string
  teammateName: string
  runId?: string
  /** Task-board task id being executed by this teammate turn. */
  taskId?: string
  /** Isolated worktree / execution root assigned to this teammate turn. */
  executionRoot?: string
  /** Exact Host execution, correlated with this tool call by agent-tool-dispatch. */
  executionRunId?: string
  /**
   * The tool call being run, from the call's context. What `team_post_to_chat`
   * delivers is authorized by it (ADR-0239).
   */
  toolCall?: { kind: "tool-call"; sessionId: string; toolUseId: string }
}

/**
 * Injectable orchestrator seam (defaults wire the real store-backed
 * orchestrators). Mirrors `SkillToolRunDeps` so unit tests can run without the
 * Zustand store or the heavy delegation runtime.
 */
export interface TeamToolDeps {
  verifyCaller?: (
    caller: TeamToolCaller
  ) =>
    | Promise<{ ok: true } | { ok: false; error: string }>
    | { ok: true }
    | { ok: false; error: string }
  addMessage: (input: {
    teamId: string
    senderId: string
    type: "direct" | "broadcast"
    content: string
    recipientId?: string
    metadata?: Record<string, unknown>
  }) => { id: string } | void
  deliverPeerMessage?: (input: {
    runId: string
    teamId: string
    senderId: string
    senderName: string
    messageId?: string
    recipientId?: string
    content: string
  }) => Promise<{
    status: "delivered" | "queued" | "partial" | "no_active_target" | "pii_blocked"
    receipts: Array<{ id: string; recipientId: string; status: "delivered" | "queued" }>
  }>
  listClaimableTasks?: (
    teamId: string,
    claimantId: string
  ) => Array<{
    id: string
    title: string
    status: string
    assignedTo?: string
    claimedBy?: string
    dependencies: string[]
    claimable: boolean
  }>
  claimTask?: (input: { teamId: string; taskId: string; claimantId: string; runId?: string }) =>
    | Promise<
        | { ok: true; taskId: string; title: string; reused: boolean }
        | {
            ok: false
            reason:
              | "self_claim_disabled"
              | "not_found"
              | "cancelled"
              | "already_terminal"
              | "already_active"
              | "assigned_to_other"
              | "dependencies_unmet"
            detail?: string
          }
      >
    | { ok: true; taskId: string; title: string; reused: boolean }
    | {
        ok: false
        reason:
          | "self_claim_disabled"
          | "not_found"
          | "cancelled"
          | "already_terminal"
          | "already_active"
          | "assigned_to_other"
          | "dependencies_unmet"
        detail?: string
      }
  publishEntry: (input: {
    teamId: string
    key: string
    value: unknown
    writer: { id: string; name: string }
    tags?: string[]
    readableBy?: string[]
  }) => SharedMemoryEntry
  listMemory: (teamId: string, readerId: string) => SharedMemoryEntry[]
  createConsensus: (input: CreateConsensusInput) => ConsensusRequest
  castVote: (input: CastVoteInput) => ConsensusRequest
  delegate: (
    input: {
      target: "background" | "external" | "team" | "twin"
      sourceTeamId: string
      sourceTaskId: string
      reason: string
      prompt?: string
      systemPrompt?: string
      targetAgentId?: string
      targetTeamId?: string
      /** Employee Digital Twin id (required for `twin`). */
      twinId?: string
      ultracode?: boolean
      metadata?: Record<string, unknown>
    },
    executionRunId?: string
  ) => { id: string; status: string }
  getDelegationStatus?: (
    teamId: string,
    delegationId?: string
  ) => Promise<
    Array<{
      id: string
      targetType: string
      targetId?: string
      status: string
      runStatus?: string
      reason: string
      hasResult: boolean
      error?: string
      executionRunId?: string
      createdAt: string
      completedAt?: string
    }>
  >
  collectDelegation?: (
    teamId: string,
    delegationId: string
  ) => Promise<
    | {
        found: true
        id: string
        status: string
        runStatus?: string
        result?: string
        error?: string
        executionRunId?: string
      }
    | { found: false }
  >
  listMembers: (teamId: string) => Array<{ id: string; name: string; role: string }>
  /** Recent team messages (epoch-ms `createdAt`), windowed by the default impl. */
  recentMessages: (teamId: string) => RecentMessage[]
  addTaskComment: (input: {
    teamId?: string
    taskId: string
    authorId: string
    text: string
    attachments?: Array<{
      name: string
      kind: "artifact" | "file" | "link"
      ref: string
      mimeType?: string
      sizeBytes?: number
    }>
  }) => { id: string } | null
  getTask: (
    taskId: string,
    teamId?: string
  ) => {
    id: string
    title: string
    status: string
    description: string
    comments: Array<{ authorName: string; text: string; createdAt: string }>
  } | null
  /**
   * On-demand RAG over an Employee Digital Twin's knowledge base (ADR-0003).
   * Resolves + authorizes the target twin against the team's `knowledgeTwinIds`
   * plus its members' own `twinId`s, then returns REDACTED hits only. Returns an
   * `error` string (not throw) on missing config / unauthorized twin / runtime
   * unavailable.
   */
  searchTwinKnowledge: (input: {
    teamId: string
    query: string
    twinId?: string
    topK?: number
    personalContext?: { sessionId?: string; executionRunId?: string }
  }) => Promise<
    { ok: true; twinId: string; hits: TwinKnowledgeHit[] } | { ok: false; error: string }
  >
  // ── team_post_to_chat (W5 multi-bot same-group) ────────────────────────────
  /**
   * Resolve the IM conversation this team run originated from: the run's
   * `triggeredFrom` binding on its registered `TeamRunContext` (keyed by
   * `caller.runId`). `null` when the run was not IM-triggered.
   */
  resolveOriginConversation: (
    caller: TeamToolCaller
  ) => Promise<{ adapterId: string; conversationKey: string } | null>
  /** Sibling conversations of the origin (same remote chat, other adapters). */
  listSiblingConversations: (
    conversationKey: string
  ) => Promise<Array<{ adapterId: string; conversationKey: string; sessionId: string }>>
  /** PII gate — `true` when the message is safe to leave the device. */
  messagePassesPiiGate: (message: string) => Promise<boolean>
  /**
   * Enqueue one outbound text message on the durable outbound queue.
   * `drafted`: the outbound policy (ADR-0239) held it for a person to approve.
   */
  postToConversation: (input: {
    personalContext: PersonalSinkContext
    adapterId: string
    conversationKey: string
    text: string
    authorization: OutboundAuthorization
  }) => Promise<"queued" | "drafted">
  /**
   * Append an audit row to the conversation's channel (best-effort; failures
   * must not throw). Every team audit row names the conversation it is about.
   */
  appendAuditEntry: (entry: {
    adapterId: string
    kind: AuditKind
    conversationKey: string
    reason?: string
    fields?: Record<string, unknown>
  }) => Promise<void>
  proposeDecision?: (input: {
    runId: string
    teamId: string
    authorId: string
    title: string
    detail: string
    evidenceIds: string[]
    impacts?: Array<"mechanical" | "public_api" | "migration" | "security" | "user_constraint">
    compatibilityScopes?: string[]
  }) => Promise<{ id: string; version: number; conflict?: unknown }>
}

const SEND_MESSAGE_SCHEMA = {
  type: "object",
  properties: {
    content: { type: "string", description: "The message body." },
    to: {
      type: "string",
      description:
        "Recipient teammate id (use team_list_members). Omit to broadcast to the whole team.",
    },
  },
  required: ["content"],
} as const

const PUBLISH_MEMORY_SCHEMA = {
  type: "object",
  properties: {
    key: { type: "string", description: "Blackboard key, e.g. `decision:db-choice`." },
    value: { type: "string", description: "The value to share (PII-gated)." },
    tags: { type: "array", items: { type: "string" }, description: "Optional filter tags." },
  },
  required: ["key", "value"],
} as const

const READ_MEMORY_SCHEMA = {
  type: "object",
  properties: {
    keys: {
      type: "array",
      items: { type: "string" },
      description: "Optional key filter. Omit to read every entry you may access.",
    },
  },
} as const

const REQUEST_CONSENSUS_SCHEMA = {
  type: "object",
  properties: {
    question: { type: "string", description: "The decision to put to the team." },
    options: {
      type: "array",
      items: { type: "string" },
      description: "Two or more options the team votes between.",
    },
    type: {
      type: "string",
      enum: ["majority", "supermajority", "unanimous", "weighted", "lead_override"],
      description: "Voting rule (default majority).",
    },
  },
  required: ["question", "options"],
} as const

const VOTE_SCHEMA = {
  type: "object",
  properties: {
    consensusId: { type: "string", description: "The open consensus id." },
    optionIndex: { type: "number", description: "Zero-based index of your chosen option." },
    reasoning: { type: "string", description: "Optional short rationale." },
  },
  required: ["consensusId", "optionIndex"],
} as const

const DELEGATE_SCHEMA = {
  type: "object",
  properties: {
    target: {
      type: "string",
      enum: ["background", "external", "team", "twin"],
      description:
        "Where to delegate: a background agent, an external CLI agent, another team, or a digital employee (twin) that answers with its own knowledge + persona.",
    },
    reason: { type: "string", description: "Why this work is being delegated." },
    prompt: { type: "string", description: "Task prompt (required for `background` / `twin`)." },
    targetAgentId: { type: "string", description: "External agent id (required for `external`)." },
    targetTeamId: { type: "string", description: "Target team id (required for `team`)." },
    twinId: { type: "string", description: "Digital employee id (required for `twin`)." },
    ultracode: { type: "boolean", description: "Force ultracode on a `team` delegation." },
  },
  required: ["target", "reason"],
} as const

const DELEGATION_STATUS_SCHEMA = {
  type: "object",
  properties: {
    delegationId: {
      type: "string",
      description: "Optional delegation id. Omit to list every delegation in this Squad.",
    },
  },
} as const

const COLLECT_DELEGATION_SCHEMA = {
  type: "object",
  properties: {
    delegationId: {
      type: "string",
      description: "The delegation id returned by team_delegate.",
    },
  },
  required: ["delegationId"],
} as const

const LIST_MEMBERS_SCHEMA = { type: "object", properties: {} } as const

const ADD_TASK_COMMENT_SCHEMA = {
  type: "object",
  properties: {
    taskId: { type: "string", description: "The task to comment on." },
    content: {
      type: "string",
      description:
        "Your finding, decision, blocker, or result (markdown). This is the durable, board-visible record.",
    },
    attachments: {
      type: "array",
      description: "Optional references the operator can open.",
      items: {
        type: "object",
        properties: {
          name: { type: "string", description: "Display name." },
          kind: {
            type: "string",
            enum: ["artifact", "file", "link"],
            description: "What `ref` points at.",
          },
          ref: { type: "string", description: "Artifact id, workspace-relative path, or URL." },
        },
        required: ["name", "kind", "ref"],
      },
    },
  },
  required: ["taskId", "content"],
} as const

const GET_TASK_SCHEMA = {
  type: "object",
  properties: {
    taskId: { type: "string", description: "The task id to fetch (includes its comment thread)." },
  },
  required: ["taskId"],
} as const

const LIST_TASKS_SCHEMA = {
  type: "object",
  properties: {
    claimableOnly: {
      type: "boolean",
      description: "When true, return only tasks currently eligible for task_claim.",
    },
  },
} as const

const CLAIM_TASK_SCHEMA = {
  type: "object",
  properties: {
    taskId: {
      type: "string",
      description: "The unassigned, dependency-ready task id to atomically claim.",
    },
  },
  required: ["taskId"],
} as const

const POST_TO_CHAT_SCHEMA = {
  type: "object",
  properties: {
    conversationKey: {
      type: "string",
      description:
        "Target conversation key (platform:adapterId:chatId). Must be this run's own bound conversation or a sibling conversation of it (another of our bots in the same group).",
    },
    message: { type: "string", description: "Text message to post (PII-gated)." },
  },
  required: ["conversationKey", "message"],
} as const

const TWIN_KNOWLEDGE_SEARCH_SCHEMA = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description: "What to look up in the digital employee's knowledge base.",
    },
    twinId: {
      type: "string",
      description:
        "Which digital employee to consult. Omit to use the team's first configured knowledge source.",
    },
    topK: { type: "number", description: "How many passages to return (default 5, max 12)." },
  },
  required: ["query"],
} as const

const PROPOSE_DECISION_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string", description: "Short decision title." },
    detail: { type: "string", description: "Concrete proposed decision and rationale." },
    evidenceIds: {
      type: "array",
      items: { type: "string" },
      description: "One or more durable evidence ids from this run.",
    },
    impacts: {
      type: "array",
      items: {
        type: "string",
        enum: ["mechanical", "public_api", "migration", "security", "user_constraint"],
      },
    },
    compatibilityScopes: { type: "array", items: { type: "string" } },
  },
  required: ["title", "detail", "evidenceIds"],
} as const

export interface BuildTeamToolEntriesOptions {
  /**
   * Append the `twin_knowledge_search` tool. Only true when the team exposes at
   * least one knowledge twin (team `knowledgeTwinIds` or a member's `twinId`),
   * so the tool is never offered as a dead capability
   * ({@link teamHasKnowledgeTwins}).
   */
  includeTwinKnowledgeSearch?: boolean
  /**
   * Append `task_list` and atomic `task_claim` when the Squad operator enabled
   * `config.allowTaskSelfClaim === true`.
   */
  includeTaskSelfClaim?: boolean
}

/** The collaboration tools a team dispatch session is offered. */
export function buildTeamToolEntries(opts: BuildTeamToolEntriesOptions = {}): ModuleToolEntry[] {
  const entry = (
    name: string,
    description: string,
    jsonSchema: Record<string, unknown>
  ): ModuleToolEntry => ({ name, description, jsonSchema })
  return [
    entry(
      TEAM_TOOL_NAMES.sendMessage,
      "Send a message to a teammate (or broadcast to the whole team).",
      SEND_MESSAGE_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.publishMemory,
      "Publish a value to the team's shared-memory blackboard so teammates can read it.",
      PUBLISH_MEMORY_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.readMemory,
      "Read entries from the team's shared-memory blackboard.",
      READ_MEMORY_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.requestConsensus,
      "Open a consensus vote so the team can decide between options.",
      REQUEST_CONSENSUS_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.vote,
      "Cast your vote on an open consensus.",
      VOTE_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.delegate,
      "Delegate a sub-task to a background agent, an external agent, or another team.",
      DELEGATE_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.delegationStatus,
      "Check the status (including waiting/running/settled) of one delegation or all delegations in this Squad.",
      DELEGATION_STATUS_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.collectDelegation,
      "Collect the full result (or current waiting/error state) of a delegation started with team_delegate.",
      COLLECT_DELEGATION_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.listMembers,
      "List the teammates on your team (id, name, role) — use before messaging or delegating.",
      LIST_MEMBERS_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.addTaskComment,
      "Record a finding, decision, blocker, or result on a task. This is the durable, board-visible delivery channel — prefer it over ephemeral direct messages for anything the operator should see.",
      ADD_TASK_COMMENT_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.getTask,
      "Fetch a task by id, including its full comment thread.",
      GET_TASK_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.postToChat,
      "Post a message into this run's IM conversation, or into a SIBLING conversation (another of our bot instances in the same group chat) so it is delivered under that bot's identity. Only available for IM-triggered runs; use im_broadcast for arbitrary fan-out.",
      POST_TO_CHAT_SCHEMA as unknown as Record<string, unknown>
    ),
    entry(
      TEAM_TOOL_NAMES.proposeDecision,
      "Submit an evidence-backed durable decision proposal for Lead review.",
      PROPOSE_DECISION_SCHEMA as unknown as Record<string, unknown>
    ),
    ...(opts.includeTaskSelfClaim
      ? [
          entry(
            TEAM_TOOL_NAMES.listTasks,
            "List Squad tasks and their claimability status before calling task_claim.",
            LIST_TASKS_SCHEMA as unknown as Record<string, unknown>
          ),
          entry(
            TEAM_TOOL_NAMES.claimTask,
            "Atomically claim an unassigned, dependency-ready task on this Squad.",
            CLAIM_TASK_SCHEMA as unknown as Record<string, unknown>
          ),
        ]
      : []),
    ...(opts.includeTwinKnowledgeSearch
      ? [
          entry(
            TEAM_TOOL_NAMES.twinKnowledgeSearch,
            "Search a digital employee's (Employee Digital Twin) knowledge base and get back relevant passages — use when the answer depends on a teammate's or the team's bound domain knowledge.",
            TWIN_KNOWLEDGE_SEARCH_SCHEMA as unknown as Record<string, unknown>
          ),
        ]
      : []),
  ]
}

/** Lazy default deps wiring the real store-backed orchestrators. */
export async function defaultTeamToolDeps(): Promise<TeamToolDeps> {
  const [{ useAgentTeamStore }, sharedMemory, consensus, delegation] = await Promise.all([
    import("@/stores/squads/agent-team-store/store"),
    import("@/lib/squads/memory/shared-memory-orchestrator"),
    import("@/lib/squads/consensus-orchestrator"),
    import("@/lib/squads/delegation-orchestrator"),
  ])
  return {
    verifyCaller: async (caller) => {
      const state = useAgentTeamStore.getState()
      const team = state.teams[caller.teamId]
      const teammate = state.teammates[caller.teammateId]
      if (
        !team ||
        !teammate ||
        teammate.teamId !== caller.teamId ||
        teammate.status === "shutdown"
      ) {
        return { ok: false, error: "caller is no longer an active member of this squad." }
      }
      if (caller.runId) {
        const [{ getAgentTeamRun }, { isTerminalTeamStatus }] = await Promise.all([
          import("@/lib/db/agent-team-runtime"),
          import("@cognia/agent-orchestration/rules"),
        ])
        const run = await getAgentTeamRun(caller.runId).catch(() => undefined)
        if (
          run &&
          (run.teamId !== caller.teamId ||
            isTerminalTeamStatus(run.status) ||
            run.stop?.state === "requested")
        ) {
          return { ok: false, error: "squad run is no longer active." }
        }
      }
      if (caller.executionRunId) {
        const [{ getExecutionRun }, { isTerminalRunStatus }] = await Promise.all([
          import("@/lib/db/execution-runs"),
          import("@cognia/plugin-contract/types/execution/run"),
        ])
        const execRun = await getExecutionRun(caller.executionRunId).catch(() => undefined)
        if (execRun && isTerminalRunStatus(execRun.status)) {
          return { ok: false, error: "squad run is no longer active." }
        }
      }
      return { ok: true }
    },
    addMessage: (input) => {
      const created = useAgentTeamStore.getState().addMessage({
        teamId: input.teamId,
        senderId: input.senderId,
        type: input.type,
        content: input.content,
        ...(input.recipientId ? { recipientId: input.recipientId } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      })
      return { id: created.id }
    },
    deliverPeerMessage: async (input) => {
      if (input.messageId) {
        const prior = useAgentTeamStore.getState().messages[input.messageId]?.metadata?.delivery as
          | {
              runId?: string
              status?: "delivered" | "queued" | "partial" | "no_active_target" | "pii_blocked"
              receipts?: Array<{ id: string; recipientId: string; status: "delivered" | "queued" }>
            }
          | undefined
        if (
          prior &&
          prior.runId === input.runId &&
          prior.status &&
          Array.isArray(prior.receipts) &&
          prior.receipts.length > 0
        ) {
          return { status: prior.status, receipts: prior.receipts }
        }
      }

      const [
        { listAgentTeamChildRuns },
        { getDurableTeamCoordinator },
        { redactTeamTextForPersistence },
        { isChildSettled },
        { isTerminalTeamStatus },
      ] = await Promise.all([
        import("@/lib/db/agent-team-runtime"),
        import("@/lib/squads/durable/durable-runtime"),
        import("@/lib/squads/persisted-text"),
        import("@cognia/agent-orchestration/replay"),
        import("@cognia/agent-orchestration/rules"),
      ])
      if (redactTeamTextForPersistence(input.content) === undefined) {
        if (input.messageId) {
          useAgentTeamStore.setState((state) => {
            const existing = state.messages[input.messageId!]
            if (!existing) return state
            return {
              messages: {
                ...state.messages,
                [input.messageId!]: {
                  ...existing,
                  metadata: {
                    ...(existing.metadata ?? {}),
                    delivery: { runId: input.runId, status: "pii_blocked", receipts: [] },
                  },
                },
              },
            }
          })
        }
        return { status: "pii_blocked", receipts: [] }
      }

      const children = await listAgentTeamChildRuns(input.runId)
      const latestActiveByTeammate = new Map<string, (typeof children)[number]>()
      for (const child of children) {
        if (isChildSettled(child) || isTerminalTeamStatus(child.status)) continue
        if (input.recipientId) {
          if (child.teammateId !== input.recipientId) continue
        } else if (child.teammateId === input.senderId) {
          continue
        }
        const prev = latestActiveByTeammate.get(child.teammateId)
        if (!prev || (child.dispatchEpoch ?? 0) >= (prev.dispatchEpoch ?? 0)) {
          latestActiveByTeammate.set(child.teammateId, child)
        }
      }

      if (latestActiveByTeammate.size === 0) {
        if (input.messageId) {
          useAgentTeamStore.setState((state) => {
            const existing = state.messages[input.messageId!]
            if (!existing) return state
            return {
              messages: {
                ...state.messages,
                [input.messageId!]: {
                  ...existing,
                  metadata: {
                    ...(existing.metadata ?? {}),
                    delivery: { runId: input.runId, status: "no_active_target", receipts: [] },
                  },
                },
              },
            }
          })
        }
        return { status: "no_active_target", receipts: [] }
      }

      const coordinator = getDurableTeamCoordinator()
      const framed = `[Teammate message from ${input.senderName} (${input.senderId})]: ${input.content}`
      const receipts: Array<{ id: string; recipientId: string; status: "delivered" | "queued" }> =
        []
      for (const [recipientId, child] of latestActiveByTeammate.entries()) {
        try {
          const receipt = await coordinator.steer(child.id, framed)
          if (receipt.status === "delivered" || receipt.status === "queued") {
            receipts.push({ id: receipt.id, recipientId, status: receipt.status })
          }
        } catch {
          // Settled/refused child between read and steer: omit from receipts so
          // partial or zero-receipt outcomes are reported honestly.
        }
      }

      const deliveredCount = receipts.filter((r) => r.status === "delivered").length
      const status: "delivered" | "queued" | "partial" | "no_active_target" =
        receipts.length === 0
          ? "no_active_target"
          : deliveredCount === receipts.length && receipts.length === latestActiveByTeammate.size
            ? "delivered"
            : deliveredCount === 0 && receipts.length === latestActiveByTeammate.size
              ? "queued"
              : "partial"

      if (input.messageId) {
        useAgentTeamStore.setState((state) => {
          const existing = state.messages[input.messageId!]
          if (!existing) return state
          return {
            messages: {
              ...state.messages,
              [input.messageId!]: {
                ...existing,
                read: deliveredCount > 0,
                metadata: {
                  ...(existing.metadata ?? {}),
                  delivery: { runId: input.runId, status, receipts },
                },
              },
            },
          }
        })
      }
      return { status, receipts }
    },
    listClaimableTasks: (teamId, claimantId) => {
      const state = useAgentTeamStore.getState()
      const team = state.teams[teamId]
      const selfClaimEnabled = team?.config.allowTaskSelfClaim === true
      return Object.values(state.tasks)
        .filter((t) => t.teamId === teamId)
        .map((t) => {
          const depsReady = (t.dependencies ?? []).every(
            (depId) => state.tasks[depId]?.status === "completed"
          )
          const assigneeOk = !t.assignedTo || t.assignedTo === claimantId
          const claimable =
            selfClaimEnabled &&
            (t.status === "pending" ||
              ((t.status === "in_progress" || t.status === "claimed") &&
                t.claimedBy === claimantId)) &&
            assigneeOk &&
            depsReady
          return {
            id: t.id,
            title: t.title,
            status: t.status,
            ...(t.assignedTo ? { assignedTo: t.assignedTo } : {}),
            ...(t.claimedBy ? { claimedBy: t.claimedBy } : {}),
            dependencies: t.dependencies ?? [],
            claimable,
          }
        })
    },
    claimTask: ({ teamId, taskId, claimantId }) => {
      const state = useAgentTeamStore.getState()
      const team = state.teams[teamId]
      if (!team || team.config.allowTaskSelfClaim !== true) {
        return { ok: false, reason: "self_claim_disabled" }
      }
      const task = state.tasks[taskId]
      if (!task || task.teamId !== teamId) {
        return { ok: false, reason: "not_found" }
      }
      if (
        (task.status === "in_progress" || task.status === "claimed") &&
        task.claimedBy === claimantId
      ) {
        return { ok: true, taskId: task.id, title: task.title, reused: true }
      }
      if (task.assignedTo && task.assignedTo !== claimantId) {
        return {
          ok: false,
          reason: "assigned_to_other",
          detail: `assigned to ${task.assignedTo}`,
        }
      }
      const unmet = (task.dependencies ?? []).filter(
        (depId) => state.tasks[depId]?.status !== "completed"
      )
      if (unmet.length > 0) {
        return {
          ok: false,
          reason: "dependencies_unmet",
          detail: `waiting on ${unmet.join(", ")}`,
        }
      }
      const claimed = state.claimTaskForDispatch(teamId, taskId, {
        claimantId,
        allowSameClaimant: true,
      })
      if (!claimed.ok) {
        return {
          ok: false,
          reason: claimed.reason,
          ...(claimed.status ? { detail: `status=${claimed.status}` } : {}),
        }
      }
      return { ok: true, taskId: claimed.task.id, title: claimed.task.title, reused: false }
    },
    publishEntry: (input) => sharedMemory.publishEntry(input),
    listMemory: (teamId, readerId) =>
      sharedMemory.selectSharedMemoryEntriesForReader(
        teamId,
        readerId
      )(useAgentTeamStore.getState()),
    createConsensus: (input) => consensus.createConsensus(input),
    castVote: (input) => consensus.castVote(input),
    delegate: (input, executionRunId) => {
      if (input.target === "external") {
        const { delegation: rec } = delegation.delegateToExternal(
          {
            sourceTeamId: input.sourceTeamId,
            sourceTaskId: input.sourceTaskId,
            targetAgentId: input.targetAgentId ?? "",
            prompt: input.prompt ?? input.reason,
            ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
            reason: input.reason,
            ...(input.metadata ? { metadata: input.metadata } : {}),
          },
          { executionRunId }
        )
        return { id: rec.id, status: rec.status }
      }
      if (input.target === "team") {
        const { delegation: rec } = delegation.delegateToTeam({
          sourceTeamId: input.sourceTeamId,
          sourceTaskId: input.sourceTaskId,
          targetTeamId: input.targetTeamId ?? "",
          reason: input.reason,
          ...(input.ultracode !== undefined ? { ultracode: input.ultracode } : {}),
          ...(input.metadata ? { metadata: input.metadata } : {}),
        })
        return { id: rec.id, status: rec.status }
      }
      if (input.target === "twin") {
        const { delegation: rec } = delegation.delegateToTwin(
          {
            sourceTeamId: input.sourceTeamId,
            sourceTaskId: input.sourceTaskId,
            twinId: input.twinId ?? "",
            prompt: input.prompt ?? input.reason,
            ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
            reason: input.reason,
            ...(input.metadata ? { metadata: input.metadata } : {}),
          },
          { executionRunId }
        )
        return { id: rec.id, status: rec.status }
      }
      const { delegation: rec } = delegation.delegateToBackground(
        {
          sourceTeamId: input.sourceTeamId,
          sourceTaskId: input.sourceTaskId,
          prompt: input.prompt ?? input.reason,
          ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
          reason: input.reason,
          ...(input.metadata ? { metadata: input.metadata } : {}),
        },
        { executionRunId }
      )
      return { id: rec.id, status: rec.status }
    },
    getDelegationStatus: async (teamId, delegationId) => {
      const [
        { delegationExecutionRunId, projectDelegation },
        { getExecutionRun },
        { listSquadDelegations },
        { getDb },
      ] = await Promise.all([
        import("./delegation-view"),
        import("@/lib/db/execution-runs"),
        import("@/lib/db/squad-delegations"),
        import("@/lib/db/schema"),
      ])
      const byId = new Map<
        string,
        import("@cognia/plugin-contract/types/agent/agent-team").TeamDelegationRecord
      >()
      try {
        for (const row of await listSquadDelegations(getDb(), teamId)) {
          if (delegationId && row.id !== delegationId) continue
          byId.set(row.id, {
            id: row.id,
            sourceTeamId: row.sourceTeamId,
            sourceTaskId: row.sourceTaskId,
            targetType: row.targetType,
            ...(row.targetId ? { targetId: row.targetId } : {}),
            status: row.status,
            reason: row.reason,
            manual: row.manual,
            ...(row.result !== undefined ? { result: row.result } : {}),
            ...(row.error !== undefined ? { error: row.error } : {}),
            createdAt: new Date(row.createdAt),
            updatedAt: new Date(row.updatedAt),
            ...(row.completedAt !== undefined ? { completedAt: new Date(row.completedAt) } : {}),
            metadata: {
              ...(row.metadata ?? {}),
              ...(row.executionRunId ? { executionRunId: row.executionRunId } : {}),
            },
          })
        }
      } catch {
        // Dexie may be unavailable in pure store tests.
      }
      for (const record of Object.values(useAgentTeamStore.getState().delegations)) {
        if (record.sourceTeamId !== teamId) continue
        if (delegationId && record.id !== delegationId) continue
        byId.set(record.id, record)
      }
      const records = [...byId.values()]
      return Promise.all(
        records.map(async (record) => {
          const runId = delegationExecutionRunId(record)
          const run = runId ? await getExecutionRun(runId).catch(() => undefined) : undefined
          const view = projectDelegation(record, run)
          return {
            id: view.id,
            targetType: view.targetType,
            ...(view.targetId ? { targetId: view.targetId } : {}),
            status: view.status,
            ...(view.runStatus ? { runStatus: view.runStatus } : {}),
            reason: view.reason,
            hasResult: Boolean(view.result?.trim()),
            ...(view.error ? { error: view.error } : {}),
            ...(runId ? { executionRunId: runId } : {}),
            createdAt:
              view.createdAt instanceof Date
                ? view.createdAt.toISOString()
                : String(view.createdAt),
            ...(view.completedAt
              ? {
                  completedAt:
                    view.completedAt instanceof Date
                      ? view.completedAt.toISOString()
                      : String(view.completedAt),
                }
              : {}),
          }
        })
      )
    },
    collectDelegation: async (teamId, delegationId) => {
      const [
        { delegationExecutionRunId, projectDelegation },
        { getExecutionRun },
        { getSquadDelegation },
        { getDb },
      ] = await Promise.all([
        import("./delegation-view"),
        import("@/lib/db/execution-runs"),
        import("@/lib/db/squad-delegations"),
        import("@/lib/db/schema"),
      ])
      let record = useAgentTeamStore.getState().delegations[delegationId]
      if (!record) {
        try {
          const row = await getSquadDelegation(getDb(), delegationId)
          if (row && row.sourceTeamId === teamId) {
            record = {
              id: row.id,
              sourceTeamId: row.sourceTeamId,
              sourceTaskId: row.sourceTaskId,
              targetType: row.targetType,
              ...(row.targetId ? { targetId: row.targetId } : {}),
              status: row.status,
              reason: row.reason,
              manual: row.manual,
              ...(row.result !== undefined ? { result: row.result } : {}),
              ...(row.error !== undefined ? { error: row.error } : {}),
              createdAt: new Date(row.createdAt),
              updatedAt: new Date(row.updatedAt),
              ...(row.completedAt !== undefined ? { completedAt: new Date(row.completedAt) } : {}),
              metadata: {
                ...(row.metadata ?? {}),
                ...(row.executionRunId ? { executionRunId: row.executionRunId } : {}),
              },
            }
          }
        } catch {
          // Dexie may be unavailable in pure store tests.
        }
      }
      if (!record || record.sourceTeamId !== teamId) return { found: false }
      const runId = delegationExecutionRunId(record)
      const run = runId ? await getExecutionRun(runId).catch(() => undefined) : undefined
      const view = projectDelegation(record, run)
      return {
        found: true,
        id: view.id,
        status: view.status,
        ...(view.runStatus ? { runStatus: view.runStatus } : {}),
        ...(view.result !== undefined ? { result: view.result } : {}),
        ...(view.error ? { error: view.error } : {}),
        ...(runId ? { executionRunId: runId } : {}),
      }
    },
    listMembers: (teamId) =>
      Object.values(useAgentTeamStore.getState().teammates)
        .filter((t) => t.teamId === teamId)
        .map((t) => ({ id: t.id, name: t.name, role: t.role })),
    recentMessages: (teamId) => {
      const cutoff = Date.now() - MESSAGE_GUARD_WINDOW_MS
      return useAgentTeamStore
        .getState()
        .getTeamMessages(teamId)
        .filter((m) => m.type === "direct" || m.type === "broadcast")
        .map((m) => ({
          senderId: m.senderId,
          ...(m.recipientId ? { recipientId: m.recipientId } : {}),
          content: m.content,
          createdAt: m.timestamp instanceof Date ? m.timestamp.getTime() : Number(m.timestamp) || 0,
        }))
        .filter((m) => m.createdAt >= cutoff)
    },
    addTaskComment: (input) => {
      const comment = useAgentTeamStore.getState().addTaskComment({
        ...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
        taskId: input.taskId,
        authorId: input.authorId,
        text: input.text,
        ...(input.attachments && input.attachments.length > 0
          ? { attachments: input.attachments }
          : {}),
      })
      return comment ? { id: comment.id } : null
    },
    getTask: (taskId, teamId) => {
      const task = useAgentTeamStore.getState().tasks[taskId]
      if (!task || (teamId !== undefined && task.teamId !== teamId)) return null
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        description: task.description,
        comments: (task.comments ?? []).map((c) => ({
          authorName: c.authorName,
          text: c.text,
          createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : String(c.createdAt),
        })),
      }
    },
    proposeDecision: async (input) => {
      const team = useAgentTeamStore.getState().teams[input.teamId]
      if (!team) throw new Error(`Unknown Squad: ${input.teamId}`)
      const [{ createDecisionLedger }, { getDurableTeamCoordinator }] = await Promise.all([
        import("@cognia/agent-orchestration/decision-ledger"),
        import("@/lib/squads/durable/durable-runtime"),
      ])
      return createDecisionLedger({
        store: getDurableTeamCoordinator().store,
        runId: input.runId,
        leadId: team.leadId,
      }).propose(input)
    },
    searchTwinKnowledge: async (input) => {
      const state = useAgentTeamStore.getState()
      const team = state.teams[input.teamId]
      // Authorized set = team-level knowledge twins ∪ every member's bound twin.
      const memberTwinIds = Object.values(state.teammates)
        .filter((t) => t.teamId === input.teamId)
        .map((t) => t.config?.twinId)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
      const allowed = new Set<string>([...(team?.config.knowledgeTwinIds ?? []), ...memberTwinIds])
      if (allowed.size === 0) {
        return {
          ok: false,
          error: "no digital-employee knowledge sources are configured for this team",
        }
      }
      let target = input.twinId?.trim()
      if (target && !allowed.has(target)) {
        return {
          ok: false,
          error: `twin "${target}" is not an authorized knowledge source for this team`,
        }
      }
      if (!target) target = [...allowed][0]
      // The shared vector search path when one is configured; keyword search otherwise.
      const { tryBuildRetrievalVectorDeps } = await import("@/lib/retrieval/runtime")
      const twinDeps = await tryBuildRetrievalVectorDeps()
      const { searchTwinKnowledge: runSearch } = await import("@/lib/squads/teammate/twin-context")
      const res = await runSearch({
        twinId: target,
        query: input.query,
        ...(typeof input.topK === "number" ? { topK: input.topK } : {}),
        ...(twinDeps ? { twinDeps } : {}),
        personalContext: input.personalContext,
      })
      return { ok: true, twinId: target, hits: res.hits }
    },
    // ── team_post_to_chat (W5) — origin/sibling resolution + delivery ────────
    resolveOriginConversation: async (c) => {
      if (!c.runId) return null
      const { getTeamRunContext } = await import("@/lib/squads/team-run-context")
      const tf = getTeamRunContext(c.runId)?.triggeredFrom
      return tf?.adapterId && tf?.conversationKey
        ? { adapterId: tf.adapterId, conversationKey: tf.conversationKey }
        : null
    },
    // The run's conversation channel (`conversation-channel` port) lists its
    // siblings, delivers the post through its durable outbound queue and
    // keeps the audit row; a run whose conversation no active channel claims
    // has none to post to.
    listSiblingConversations: async (conversationKey) => {
      const channel = await conversationChannelFor({ conversationKey })
      return channel ? [...(await channel.listSiblingConversations({ conversationKey }))] : []
    },
    messagePassesPiiGate: async (message) => {
      const { hasNoLeakingPiiDeep } = await import("@cognia/redact")
      return hasNoLeakingPiiDeep(message)
    },
    postToConversation: async (input) => {
      const binding = { adapterId: input.adapterId, conversationKey: input.conversationKey }
      const channel = await conversationChannelFor(binding)
      if (!channel) throw new Error("no channel delivers to this conversation")
      return channel.postText({
        personalContext: input.personalContext,
        binding,
        text: input.text,
        authorization: input.authorization,
      })
    },
    appendAuditEntry: async (entry) => {
      const channel = await conversationChannelFor({
        adapterId: entry.adapterId,
        conversationKey: entry.conversationKey,
      })
      await channel?.appendAudit(entry)
    },
  }
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : ""
}

/** Stored tool results have no trustworthy provenance in their plugin fields. */
async function visibleTeamToolResult(caller: TeamToolCaller, value: unknown): Promise<unknown> {
  const content = JSON.stringify(value)
  const history = await preparePersonalDerivedHistory(
    caller.toolCall?.sessionId,
    [{ id: `team-tool:${caller.teamId}`, content }],
    { executionRunId: caller.executionRunId }
  )
  return history.messages[0].content === content ? value : history.messages[0].content
}

/**
 * Execute a team-collaboration tool host-side. `caller` binds the call to the
 * teammate that issued it (resolved from the session registry by
 * {@link teamToolFamily}). Returns a JSON-safe value / string the model reads
 * back. Never throws — every failure is returned as an `Error: …` string so a
 * tool mishap can't abort the teammate's turn.
 */
export async function runTeamTool(
  name: string,
  args: Record<string, unknown>,
  caller: TeamToolCaller,
  deps?: TeamToolDeps
): Promise<unknown> {
  if (!isTeamTool(name)) return `Error: unknown team tool: ${name}`
  const d = deps ?? (await defaultTeamToolDeps())
  if (d.verifyCaller) {
    const auth = await d.verifyCaller(caller)
    if (!auth.ok) return `Error: ${auth.error}`
  }
  const writer = { id: caller.teammateId, name: caller.teammateName }
  try {
    switch (name) {
      case TEAM_TOOL_NAMES.sendMessage: {
        const content = asString(args.content).trim()
        if (!content) return "Error: team_send_message requires non-empty `content`."
        const to = asString(args.to).trim()
        if (to && !d.listMembers(caller.teamId).some((m) => m.id === to)) {
          return `Error: teammate ${to} not found.`
        }
        // Anti-storm guard: drop idle/ack-only chatter, duplicates, ping-pong, and
        // rate-floods before they reach the mailbox. The store is the source of truth
        // for the recent-message window. result_share deliverables never come here.
        const decision = canSendMessage({
          senderId: caller.teammateId,
          ...(to ? { recipientId: to } : {}),
          content,
          now: Date.now(),
          recentMessages: d.recentMessages(caller.teamId),
        })
        if (!decision.allow) {
          return describeSuppressedMessage(decision.reason as Exclude<typeof decision.reason, "ok">)
        }
        const stored = d.addMessage({
          teamId: caller.teamId,
          senderId: caller.teammateId,
          type: to ? "direct" : "broadcast",
          content,
          ...(to ? { recipientId: to } : {}),
        })
        if (caller.runId && d.deliverPeerMessage) {
          const delivery = await d.deliverPeerMessage({
            runId: caller.runId,
            teamId: caller.teamId,
            senderId: caller.teammateId,
            senderName: caller.teammateName,
            ...(stored && typeof stored === "object" && "id" in stored
              ? { messageId: stored.id }
              : {}),
            ...(to ? { recipientId: to } : {}),
            content,
          })
          if (delivery.status === "pii_blocked") {
            return "Error: teammate message blocked by the PII redaction gate before delivery."
          }
          if (delivery.status === "no_active_target") {
            return to
              ? `Message stored for ${to} (status=no_active_target — recipient has no active turn in this run; use task_add_comment for durable board handoff).`
              : "Message broadcast stored on board (status=no_active_target — no active peer turns in this run)."
          }
          const receiptIds = delivery.receipts.map((r) => r.id).join(",")
          return to
            ? `Message sent to ${to} (status=${delivery.status}, receipt=${receiptIds}).`
            : `Message broadcast to the team (status=${delivery.status}, receipts=${delivery.receipts.length}).`
        }
        return to ? `Message sent to ${to}.` : "Message broadcast to the team."
      }
      case TEAM_TOOL_NAMES.publishMemory: {
        const key = asString(args.key).trim()
        if (!key) return "Error: team_publish_memory requires a `key`."
        try {
          const entry = d.publishEntry({
            teamId: caller.teamId,
            key,
            value: args.value,
            writer,
            ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
          })
          return `Published "${key}" (v${entry.version}).`
        } catch (err) {
          return `Error: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      case TEAM_TOOL_NAMES.readMemory: {
        const entries = d.listMemory(caller.teamId, caller.teammateId)
        const filter = Array.isArray(args.keys) ? new Set(args.keys.map(String)) : undefined
        const picked = (filter ? entries.filter((e) => filter.has(e.key)) : entries).map((e) => ({
          key: e.key,
          value: e.value,
          writerName: e.writerName,
        }))
        return picked.length > 0
          ? await filterSharedMemoryEntriesForRun(caller.teamId, picked, {
              sessionId: caller.toolCall?.sessionId,
              executionRunId: caller.executionRunId,
            })
          : "No readable shared-memory entries."
      }
      case TEAM_TOOL_NAMES.requestConsensus: {
        const question = asString(args.question).trim()
        const options = Array.isArray(args.options) ? args.options.map(String) : []
        if (!question || options.length < 2) {
          return "Error: team_request_consensus requires a `question` and at least two `options`."
        }
        const created = d.createConsensus({
          teamId: caller.teamId,
          initiatorId: caller.teammateId,
          question,
          options,
          ...(typeof args.type === "string" ? { type: args.type as ConsensusType } : {}),
        })
        return `Consensus opened (id=${created.id}). Teammates can vote with team_vote.`
      }
      case TEAM_TOOL_NAMES.vote: {
        const consensusId = asString(args.consensusId).trim()
        const optionIndex = Number(args.optionIndex)
        if (!consensusId || !Number.isInteger(optionIndex)) {
          return "Error: team_vote requires `consensusId` and an integer `optionIndex`."
        }
        const after = d.castVote({
          teamId: caller.teamId,
          consensusId,
          voterId: caller.teammateId,
          optionIndex,
          ...(typeof args.reasoning === "string" ? { reasoning: args.reasoning } : {}),
        })
        return after.status === "resolved"
          ? `Vote recorded — consensus resolved (option ${(after.winningOption ?? 0) + 1}).`
          : "Vote recorded — consensus still open."
      }
      case TEAM_TOOL_NAMES.delegate: {
        const target = asString(args.target)
        if (
          target !== "background" &&
          target !== "external" &&
          target !== "team" &&
          target !== "twin"
        ) {
          return "Error: team_delegate `target` must be background | external | team | twin."
        }
        if (target === "twin" && !asString(args.twinId).trim()) {
          return "Error: team_delegate target=twin requires a `twinId`."
        }
        const reason = asString(args.reason).trim() || "delegated by teammate"
        const rec = d.delegate(
          {
            target,
            sourceTeamId: caller.teamId,
            sourceTaskId: caller.taskId ?? caller.runId ?? `adhoc:${caller.teammateId}`,
            reason,
            ...(typeof args.prompt === "string" ? { prompt: args.prompt } : {}),
            ...(typeof args.systemPrompt === "string" ? { systemPrompt: args.systemPrompt } : {}),
            ...(typeof args.targetAgentId === "string"
              ? { targetAgentId: args.targetAgentId }
              : {}),
            ...(typeof args.targetTeamId === "string" ? { targetTeamId: args.targetTeamId } : {}),
            ...(typeof args.twinId === "string" ? { twinId: args.twinId } : {}),
            ...(typeof args.ultracode === "boolean" ? { ultracode: args.ultracode } : {}),
            metadata: {
              sourceTeammateId: caller.teammateId,
              ...(caller.runId ? { sourceRunId: caller.runId } : {}),
            },
          },
          caller.executionRunId
        )
        return `Delegated to ${target} (id=${rec.id}, status=${rec.status}). Use team_delegation_status or team_collect_delegation to inspect or collect the result.`
      }
      case TEAM_TOOL_NAMES.delegationStatus: {
        if (!d.getDelegationStatus) return "Error: team_delegation_status is unavailable."
        const delegationId = asString(args.delegationId).trim() || undefined
        const rows = await d.getDelegationStatus(caller.teamId, delegationId)
        return await visibleTeamToolResult(caller, rows)
      }
      case TEAM_TOOL_NAMES.collectDelegation: {
        const delegationId = asString(args.delegationId).trim()
        if (!delegationId) return "Error: team_collect_delegation requires a `delegationId`."
        if (!d.collectDelegation) return "Error: team_collect_delegation is unavailable."
        const collected = await d.collectDelegation(caller.teamId, delegationId)
        if (!collected.found) return `Error: delegation ${delegationId} not found.`
        return await visibleTeamToolResult(caller, collected)
      }
      case TEAM_TOOL_NAMES.proposeDecision: {
        if (!caller.runId) return "Error: team_propose_decision requires a durable run context."
        if (!d.proposeDecision) return "Error: durable decision proposals are unavailable."
        const title = asString(args.title).trim()
        const detail = asString(args.detail).trim()
        const evidenceIds = Array.isArray(args.evidenceIds)
          ? args.evidenceIds.map(String).filter(Boolean)
          : []
        if (!title || !detail || evidenceIds.length === 0) {
          return "Error: team_propose_decision requires title, detail, and evidenceIds."
        }
        const impacts = Array.isArray(args.impacts)
          ? (args.impacts.map(String) as Array<
              "mechanical" | "public_api" | "migration" | "security" | "user_constraint"
            >)
          : undefined
        const compatibilityScopes = Array.isArray(args.compatibilityScopes)
          ? args.compatibilityScopes.map(String)
          : undefined
        const proposal = await d.proposeDecision({
          runId: caller.runId,
          teamId: caller.teamId,
          authorId: caller.teammateId,
          title,
          detail,
          evidenceIds,
          ...(impacts ? { impacts } : {}),
          ...(compatibilityScopes ? { compatibilityScopes } : {}),
        })
        return await visibleTeamToolResult(caller, {
          id: proposal.id,
          version: proposal.version,
          status: "proposed",
          ...(proposal.conflict ? { conflict: proposal.conflict } : {}),
        })
      }
      case TEAM_TOOL_NAMES.listMembers: {
        return d.listMembers(caller.teamId)
      }
      case TEAM_TOOL_NAMES.addTaskComment: {
        const taskId = asString(args.taskId).trim()
        const content = asString(args.content).trim()
        if (!taskId) return "Error: task_add_comment requires a `taskId`."
        if (!content) return "Error: task_add_comment requires non-empty `content`."
        const attachments = Array.isArray(args.attachments)
          ? args.attachments
              .filter((a): a is Record<string, unknown> => !!a && typeof a === "object")
              .map((a): { name: string; kind: "artifact" | "file" | "link"; ref: string } => ({
                name: asString(a.name).trim() || "attachment",
                kind: a.kind === "artifact" || a.kind === "link" ? a.kind : "file",
                ref: asString(a.ref).trim(),
              }))
              .filter((a) => a.ref)
          : undefined
        const res = d.addTaskComment({
          teamId: caller.teamId,
          taskId,
          authorId: caller.teammateId,
          text: content,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
        })
        return res
          ? `Comment added to ${taskId} (id=${res.id}).`
          : `Error: could not add comment — task ${taskId} not found.`
      }
      case TEAM_TOOL_NAMES.getTask: {
        const taskId = asString(args.taskId).trim()
        if (!taskId) return "Error: task_get requires a `taskId`."
        const task = d.getTask(taskId, caller.teamId)
        return task ? await visibleTeamToolResult(caller, task) : `Error: task ${taskId} not found.`
      }
      case TEAM_TOOL_NAMES.listTasks: {
        if (!d.listClaimableTasks) return "Error: task_list is unavailable."
        const rows = d.listClaimableTasks(caller.teamId, caller.teammateId)
        const filtered = args.claimableOnly === true ? rows.filter((r) => r.claimable) : rows
        return await visibleTeamToolResult(caller, filtered)
      }
      case TEAM_TOOL_NAMES.claimTask: {
        const taskId = asString(args.taskId).trim()
        if (!taskId) return "Error: task_claim requires a `taskId`."
        if (!d.claimTask) return "Error: task_claim is unavailable."
        const outcome = await d.claimTask({
          teamId: caller.teamId,
          taskId,
          claimantId: caller.teammateId,
          ...(caller.runId ? { runId: caller.runId } : {}),
        })
        if (!outcome.ok) {
          return `Error: cannot claim task ${taskId} (${outcome.reason}${outcome.detail ? `: ${outcome.detail}` : ""}).`
        }
        return await visibleTeamToolResult(caller, {
          taskId: outcome.taskId,
          title: outcome.title,
          claimedBy: caller.teammateId,
          reused: outcome.reused,
          status: "in_progress",
        })
      }
      case TEAM_TOOL_NAMES.postToChat: {
        const conversationKey = asString(args.conversationKey).trim()
        const message = asString(args.message).trim()
        if (!conversationKey) return "Error: team_post_to_chat requires a `conversationKey`."
        if (!message) return "Error: team_post_to_chat requires non-empty `message`."
        // 1. Origin — the IM conversation this team run was triggered from.
        const origin = await d.resolveOriginConversation(caller)
        if (!origin) {
          return "Error: this team run is not bound to an IM conversation — team_post_to_chat is only available for IM-triggered runs."
        }
        // 2. Target must be the origin itself or one of its siblings (same
        //    remote group chat via ANOTHER of our bot instances).
        let target: { adapterId: string; conversationKey: string }
        if (conversationKey === origin.conversationKey) {
          target = origin
        } else {
          const siblings = await d.listSiblingConversations(origin.conversationKey)
          const hit = siblings.find((s) => s.conversationKey === conversationKey)
          if (!hit) {
            return "Error: target is not this run's conversation or a sibling — use im_broadcast for arbitrary fan-out."
          }
          target = hit
        }
        // 3. PII gate before anything leaves the device.
        if (!(await d.messagePassesPiiGate(message))) {
          await d.appendAuditEntry({
            adapterId: target.adapterId,
            kind: "adapter.error",
            conversationKey,
            reason: "pii_blocked",
            fields: { tool: TEAM_TOOL_NAMES.postToChat, teamId: caller.teamId },
          })
          return "Error: message rejected by the PII gate — redact identifiers and retry."
        }
        // 4. Deliver via the durable outbound queue + audit the identity used.
        //    The call's own authorization covers it (ADR-0239); without one
        //    (a direct host call) it is a reply into the run's own chat.
        const delivered = await d.postToConversation({
          personalContext: personalSinkContextForRun(
            { executionRunId: caller.executionRunId, sessionId: caller.toolCall?.sessionId },
            "team producer unavailable"
          ),
          adapterId: target.adapterId,
          conversationKey,
          text: message,
          authorization: caller.toolCall ?? {
            kind: "origin-reply",
            inboundConversationKey: origin.conversationKey,
          },
        })
        if (delivered === "drafted") {
          return "Held as a draft: a person approves it before it is posted. Do not post it again."
        }
        await d.appendAuditEntry({
          adapterId: target.adapterId,
          kind: "team.posted_as_bot",
          conversationKey,
          fields: {
            fromAdapterId: origin.adapterId,
            targetAdapterId: target.adapterId,
            teamId: caller.teamId,
            teammateId: caller.teammateId,
          },
        })
        return target.adapterId === origin.adapterId
          ? "Posted to this run's conversation."
          : `Posted to sibling conversation ${conversationKey} under adapter ${target.adapterId}'s identity.`
      }
      case TEAM_TOOL_NAMES.twinKnowledgeSearch: {
        const query = asString(args.query).trim()
        if (!query) return "Error: twin_knowledge_search requires a non-empty `query`."
        const twinId = asString(args.twinId).trim()
        const topKRaw = Number(args.topK)
        const res = await d.searchTwinKnowledge({
          teamId: caller.teamId,
          query,
          ...(twinId ? { twinId } : {}),
          ...(Number.isInteger(topKRaw) && topKRaw > 0 ? { topK: topKRaw } : {}),
          personalContext: {
            sessionId: caller.toolCall?.sessionId,
            executionRunId: caller.executionRunId,
          },
        })
        if (!res.ok) return await visibleTeamToolResult(caller, `Error: ${res.error}`)
        if (res.hits.length === 0) {
          return await visibleTeamToolResult(
            caller,
            `No knowledge found in twin "${res.twinId}" for that query.`
          )
        }
        return await visibleTeamToolResult(caller, { twinId: res.twinId, hits: res.hits })
      }
      /* istanbul ignore next -- unreachable: isTeamTool() filters non-team names before the switch */
      default:
        return `Error: unhandled team tool: ${name}`
    }
  } catch (err) {
    if (
      name === TEAM_TOOL_NAMES.readMemory ||
      name === TEAM_TOOL_NAMES.getTask ||
      name === TEAM_TOOL_NAMES.proposeDecision ||
      name === TEAM_TOOL_NAMES.twinKnowledgeSearch
    )
      return "Error: team history is unavailable."
    return `Error: ${err instanceof Error ? err.message : String(err)}`
  }
}

/**
 * Whether the dispatching teammate's team has a digital-employee (Employee
 * Digital Twin) knowledge source: a member's bound `twinId` or a team-level
 * `knowledgeTwinIds`. Gates `twin_knowledge_search` so it is never offered as
 * a dead capability. Best-effort — a twin-bound current teammate is a
 * sufficient signal even if the store lookup fails.
 */
export async function teamHasKnowledgeTwins(
  sessionId: string,
  currentTwinId: string | undefined
): Promise<boolean> {
  if (currentTwinId) return true
  try {
    const teamId = getTeamDispatchContext(sessionId)?.teamId
    if (!teamId) return false
    const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
    const state = useAgentTeamStore.getState()
    if ((state.teams[teamId]?.config.knowledgeTwinIds?.length ?? 0) > 0) return true
    return Object.values(state.teammates).some(
      (t) => t.teamId === teamId && Boolean(t.config?.twinId)
    )
  } catch {
    return false
  }
}

export async function teamAllowsTaskSelfClaim(sessionId: string): Promise<boolean> {
  try {
    const teamId = getTeamDispatchContext(sessionId)?.teamId
    if (!teamId) return false
    const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
    return useAgentTeamStore.getState().teams[teamId]?.config.allowTaskSelfClaim === true
  } catch {
    return false
  }
}

let depsOverride: (() => Promise<TeamToolDeps> | TeamToolDeps) | null = null

/** Inject collaboration-tool deps (tests). Pass `null` to restore the default. */
export function __setTeamToolDepsForTesting(
  fn: (() => Promise<TeamToolDeps> | TeamToolDeps) | null
): void {
  depsOverride = fn
}

/**
 * The collaboration tools as one half of the squads module's tool family.
 * Offered to a team dispatch session (a teammate's own turn) once the user
 * turned `selfInvokeTools.teamCollaboration` on. A call is bound to the
 * teammate the session was dispatched as; from any other session it is
 * refused rather than mis-attributed.
 *
 * A character-team room is a `kind: "team"` session too, but no teammate is
 * dispatched in it, so it is offered none of them (ADR-0252 §4): every call
 * would be refused. A room member hands work over with
 * `room_handoff_to_squad` instead.
 */
export const teamToolFamily: ModuleToolFamily = {
  async surface(ctx: ToolSurfaceContext) {
    if (ctx.session?.kind !== "team") return null
    if (ctx.settings?.selfInvokeTools?.teamCollaboration !== true) return null
    // Registered by `dispatchTeammate` before it resolves the run's options.
    if (!getTeamDispatchContext(ctx.session.id)) return null
    const [includeTwinKnowledgeSearch, includeTaskSelfClaim] = await Promise.all([
      teamHasKnowledgeTwins(ctx.session.id, ctx.agent?.twinId),
      teamAllowsTaskSelfClaim(ctx.session.id),
    ])
    return {
      tools: buildTeamToolEntries({ includeTwinKnowledgeSearch, includeTaskSelfClaim }),
      instructions: TEAM_MESSAGING_PROTOCOL,
    }
  },
  async run(name: string, args: Record<string, unknown>, call: ToolCallContext) {
    const caller = getTeamDispatchContext(call.sessionId)
    if (!caller) return `Error: ${name} is only available to a teammate during a team run.`
    return runTeamTool(
      name,
      args,
      { ...caller, executionRunId: call.executionRunId, toolCall: call.outboundAuthorization },
      depsOverride ? await depsOverride() : undefined
    )
  },
}
