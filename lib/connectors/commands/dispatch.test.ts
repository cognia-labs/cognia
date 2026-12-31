/**
 * Tests for lib/connectors/commands/dispatch.ts — in-chat control commands.
 * All Dexie / enqueue deps are injected so the dispatcher runs in isolation.
 */

import {
  __resetCrossChannelSessionSnapshotsForTesting,
  maybeHandleControlCommand,
  isCommandAllowed,
  type ControlCommandDeps,
} from "./dispatch"
import type {
  NormalizedInboundEvent,
  ChannelKind,
} from "@cognia/plugin-contract/types/connectors/event"
import type { AdapterInstanceRow, ConversationOverrideRow } from "@/lib/db/connector-types"
import type { ResolvedBinding } from "../policy-resolve"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import {
  registerProviderDefinition,
  unregisterProvider,
} from "@cognia/provider-core/providers/provider-loader"
import { parseLarkEventEnvelope } from "../adapters/lark/parse"
import {
  grantSessionBypass,
  hasSessionBypass,
  __resetApprovalRegistryForTesting,
} from "@/lib/ai/agent/execution/hitl/approval-registry"

function makeEvent(over: Partial<NormalizedInboundEvent> = {}): NormalizedInboundEvent {
  return {
    platform: "telegram",
    adapterId: "tg-1",
    selfId: "bot",
    messageId: "m1",
    conversationRef: { platform: "telegram", adapterId: "tg-1" },
    conversationKey: "telegram:tg-1:42",
    sender: { id: "u1", remoteUserId: "u1", displayName: "Alice" },
    channel: { id: "c1", kind: "private" as ChannelKind, name: "Alice" },
    segments: [],
    plainText: "",
    mentions: { selfMentioned: false, users: [] } as NormalizedInboundEvent["mentions"],
    timestamp: 0,
    raw: {},
    ...over,
  } as NormalizedInboundEvent
}

function makeAdapter(over: Partial<AdapterInstanceRow> = {}): AdapterInstanceRow {
  return { id: "tg-1", controlCommands: undefined, ...over } as AdapterInstanceRow
}

function privateThreadEvent(text: string, rootId?: string): NormalizedInboundEvent {
  return parseLarkEventEnvelope(
    "lark-1",
    "bot",
    {
      header: { event_type: "im.message.receive_v1", event_id: "evt-command" },
      event: {
        sender: { sender_id: { open_id: "u1" }, sender_type: "user" },
        message: {
          message_id: "om-command",
          chat_id: "oc-private",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text }),
          ...(rootId ? { thread_id: "omt-thread", root_id: rootId, parent_id: rootId } : {}),
        },
      },
    },
    { replyInThread: true }
  )!
}

const RESOLVED: ResolvedBinding = {
  modeSource: "adapter-default",
  mode: "auto",
  characterId: undefined,
  trigger: {} as ResolvedBinding["trigger"],
}

function session(id: string, title = id, workingDir?: string): ChatSession {
  return { id, title, kind: "direct", workingDir, createdAt: 0, updatedAt: 0 }
}

interface Harness {
  enqueued: Array<{ text: string; authorization?: unknown; personalContext?: unknown }>
  audits: Array<{ kind: string; command?: unknown }>
  patches: Array<{ patch: Record<string, unknown>; sessionId?: string }>
  created: ChatSession[]
  goalCalls: Array<{ arg: string }>
  closedTopics: string[]
  adapterPatches: Array<Record<string, unknown>>
  deps: ControlCommandDeps
}

function harness(
  opts: {
    sessions?: ChatSession[]
    active?: ChatSession
    agentStatus?: Awaited<ReturnType<NonNullable<ControlCommandDeps["getAgentTopicStatus"]>>>
  } = {}
): Harness {
  const enqueued: Harness["enqueued"] = []
  const audits: Harness["audits"] = []
  const patches: Harness["patches"] = []
  const created: ChatSession[] = []
  const goalCalls: Harness["goalCalls"] = []
  const closedTopics: string[] = []
  const adapterPatches: Array<Record<string, unknown>> = []
  const sessions = opts.sessions ?? []
  const deps: ControlCommandDeps = {
    loadAppSettings: async () => ({}) as AppSettings,
    handleGoal: (async (inp: {
      arg: string
      reply: (t: string, k: "applied" | "denied" | "unknown") => Promise<void>
    }) => {
      goalCalls.push({ arg: inp.arg })
      await inp.reply("goal-ok", "applied")
    }) as unknown as ControlCommandDeps["handleGoal"],
    enqueue: (async (job: {
      request: { segments: Array<{ text?: string; card?: { payload: unknown } }> }
      authorization?: unknown
      personalContext?: unknown
    }) => {
      enqueued.push({
        authorization: job.authorization,
        personalContext: job.personalContext,
        text: job.request.segments
          .map((s) => s.text ?? (s.card ? JSON.stringify(s.card.payload) : ""))
          .join(""),
      })
    }) as unknown as ControlCommandDeps["enqueue"],
    audit: (async (e: { kind: string; fields?: { command?: unknown } }) => {
      audits.push({ kind: e.kind, command: e.fields?.command })
    }) as unknown as ControlCommandDeps["audit"],
    now: () => 1000,
    isVerifiedHostOwner: async () => false,
    hasUnmovedContinuity: async () => false,
    patchOverride: (async (_key: string, patch: Record<string, unknown>, sessionId?: string) => {
      patches.push({ patch, sessionId })
      return {} as ConversationOverrideRow
    }) as unknown as ControlCommandDeps["patchOverride"],
    listSessions: (async () => sessions) as unknown as ControlCommandDeps["listSessions"],
    findActiveSession: (async () =>
      opts.active) as unknown as ControlCommandDeps["findActiveSession"],
    createSession: (async () => {
      const s = session(`new-${created.length}`, "New chat")
      created.push(s)
      return s
    }) as unknown as ControlCommandDeps["createSession"],
    getCharacterById: (async (id: string) =>
      id === "char_known"
        ? { id: "char_known", name: "Helper" }
        : undefined) as unknown as ControlCommandDeps["getCharacterById"],
    listAllCharacters: (async () => [
      { id: "char_known", name: "Helper" },
    ]) as unknown as ControlCommandDeps["listAllCharacters"],
    resolveTeam: (async (nameOrId: string) =>
      nameOrId === "Researchers" || nameOrId === "team_r"
        ? { id: "team_r", name: "Researchers" }
        : undefined) as unknown as ControlCommandDeps["resolveTeam"],
    resolveWorkflow: (async (nameOrId: string) => {
      if (nameOrId === "Nightly" || nameOrId === "wf_n")
        return { ok: true, workflowId: "wf_n", name: "Nightly" }
      if (nameOrId === "Many")
        return {
          ok: false,
          reason: "ambiguous",
          candidates: [
            { id: "wf_a", name: "Many A" },
            { id: "wf_b", name: "Many B" },
          ],
        }
      return { ok: false, reason: "not-found" }
    }) as unknown as ControlCommandDeps["resolveWorkflow"],
    isWorkflowExecutable: async () => true,
    getAgentTopicStatus: async () =>
      opts.agentStatus ?? {
        policy: "mention_activates",
        active: true,
        activatedBy: "activator",
        expiresAt: 86_401_000,
        queueDepth: 2,
        activeRunId: "run-1",
        dispatchMode: "queue",
        readiness: "mentions_only",
        recoveryCount: 1,
      },
    closeAgentTopic: (async (conversationKey: string) => {
      closedTopics.push(conversationKey)
      return undefined
    }) as ControlCommandDeps["closeAgentTopic"],
    updateAdapter: (async (_adapterId: string, patch: Record<string, unknown>) => {
      adapterPatches.push(patch)
    }) as ControlCommandDeps["updateAdapter"],
  }
  return { enqueued, audits, patches, created, goalCalls, closedTopics, adapterPatches, deps }
}

describe("isCommandAllowed", () => {
  it("everyone mode allows any sender/channel", () => {
    const e = makeEvent({
      channel: { id: "g", kind: "group" } as NormalizedInboundEvent["channel"],
    })
    expect(isCommandAllowed(e, { mode: "everyone" })).toBe(true)
  })
  it("private-only allows DMs, denies un-allowlisted group", () => {
    expect(isCommandAllowed(makeEvent(), { mode: "private-only" })).toBe(true)
    const g = makeEvent({
      channel: { id: "g", kind: "group" } as NormalizedInboundEvent["channel"],
    })
    expect(isCommandAllowed(g, { mode: "private-only" })).toBe(false)
    expect(isCommandAllowed(g, { mode: "private-only", allowedUserIds: ["u1"] })).toBe(true)
  })
  it("allowlist requires membership regardless of channel", () => {
    expect(isCommandAllowed(makeEvent(), { mode: "allowlist" })).toBe(false)
    expect(isCommandAllowed(makeEvent(), { mode: "allowlist", allowedUserIds: ["u1"] })).toBe(true)
  })
  it("defaults to private-only when no policy given", () => {
    expect(isCommandAllowed(makeEvent(), undefined)).toBe(true)
  })

  it("allows private Lark thread commands without allowing group threads", () => {
    const event = privateThreadEvent("/new", "om-root")
    expect(isCommandAllowed(event, undefined)).toBe(true)
    event.channel.kind = "thread"
    expect(isCommandAllowed(event, undefined)).toBe(true)
    event.conversationAddress!.scopeKind = "thread"
    delete event.conversationRef.channelKind
    expect(isCommandAllowed(event, undefined)).toBe(false)
    expect(isCommandAllowed(event, { mode: "allowlist" })).toBe(false)
  })
})

describe("maybeHandleControlCommand", () => {
  it("requires explicit allowlist membership for /schedule even in everyone mode", async () => {
    const h = harness()
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/schedule 5m summarize" }),
      makeAdapter({ controlCommands: { mode: "everyone" } }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.enqueued[0].text).toMatch(/not allowed/)
    // ADR-0239: a notice into the conversation the command came from.
    expect(h.enqueued[0].authorization).toEqual({
      kind: "system-notice",
      inboundConversationKey: "telegram:tg-1:42",
    })
    expect(h.audits[0]).toEqual(
      expect.objectContaining({ kind: "command.denied", command: "schedule" })
    )
  })

  it("/schedule belongs to the chat it was typed in", async () => {
    const active = { ...session("chat-1"), projectId: "p-1" }
    const h = harness({ active })
    const createTask = jest.fn(async (input: object) => ({ id: "t1", ...input }))
    h.deps.scheduler = { getAllTasks: async () => [], createTask } as never
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/schedule 5m summarize" }),
      makeAdapter({ controlCommands: { mode: "allowlist", allowedUserIds: ["u1"] } }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ sessionId: "chat-1", projectId: "p-1" }),
      }),
      expect.anything()
    )
  })

  it("/agent status is readable by an ordinary topic participant", async () => {
    const h = harness()
    await maybeHandleControlCommand(
      makeEvent({
        platform: "lark",
        plainText: "/agent status",
        channel: { id: "oc-1", kind: "group" },
      }),
      makeAdapter({ controlCommands: { mode: "private-only" } }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.enqueued[0].text).toContain("mention&#95;activates")
    expect(h.enqueued[0].text).toContain("<font color='grey'>队列</font>")
    expect(h.enqueued[0].text).toMatch(/run-1/)
  })

  it("/agent off allows the activator but denies an unrelated participant", async () => {
    const allowed = harness({
      agentStatus: {
        policy: "mention_activates",
        active: true,
        activatedBy: "u1",
        queueDepth: 0,
        dispatchMode: "queue",
        readiness: "mentions_only",
        recoveryCount: 0,
      },
    })
    const event = makeEvent({
      platform: "lark",
      plainText: "/agent off",
      channel: { id: "oc-1", kind: "group" },
    })
    await maybeHandleControlCommand(event, makeAdapter(), undefined, RESOLVED, allowed.deps)
    expect(allowed.closedTopics).toEqual([event.conversationKey])

    const denied = harness()
    await maybeHandleControlCommand(event, makeAdapter(), undefined, RESOLVED, denied.deps)
    expect(denied.closedTopics).toHaveLength(0)
    expect(denied.enqueued[0].text).toContain("你没有权限在此会话执行该命令")
  })

  it("/agent verify starts a bounded Lark probe without pre-verifying readiness", async () => {
    const h = harness()
    await maybeHandleControlCommand(
      makeEvent({
        platform: "lark",
        plainText: "/agent verify",
        channel: { id: "oc-1", kind: "group" },
      }),
      makeAdapter({ controlCommands: { mode: "allowlist", allowedUserIds: ["u1"] } }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.adapterPatches[0]).toMatchObject({
      deliveryReadiness: "mentions_only",
      settings: {
        unmentionedDeliveryProbe: {
          consoleConfirmed: true,
          startedAt: 1000,
          expiresAt: 601000,
        },
      },
    })
  })

  it("returns false for a non-command message", async () => {
    const h = harness()
    const handled = await maybeHandleControlCommand(
      makeEvent({ plainText: "hello" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(handled).toBe(false)
    expect(h.enqueued).toHaveLength(0)
  })

  it("returns false (no intercept) when controlCommands disabled", async () => {
    const h = harness()
    const handled = await maybeHandleControlCommand(
      makeEvent({ plainText: "/help" }),
      makeAdapter({ controlCommands: { enabled: false } }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(handled).toBe(false)
    expect(h.enqueued).toHaveLength(0)
  })

  it("replies to an unknown command", async () => {
    const h = harness()
    const handled = await maybeHandleControlCommand(
      makeEvent({ plainText: "/frobnicate" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(handled).toBe(true)
    expect(h.enqueued[0].text).toMatch(/Unknown command/)
    expect(h.audits[0]).toEqual({ kind: "command.unknown", command: "frobnicate" })
  })

  it("defers /help to the rich help-card dispatcher (returns false)", async () => {
    const h = harness()
    const handled = await maybeHandleControlCommand(
      makeEvent({ plainText: "/help" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(handled).toBe(false)
    expect(h.enqueued).toHaveLength(0)
  })

  it("serves /commands without a permission gate", async () => {
    const h = harness()
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/commands" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.enqueued[0].text).toMatch(/Available commands/)
    expect(h.audits[0].kind).toBe("command.applied")
  })

  it("applies /model in a private chat and persists modelOverride", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/model gpt-5" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual({ providerOverride: undefined, modelOverride: "gpt-5" })
    expect(h.enqueued[0].text).toMatch(/Model set: gpt-5/)
  })

  describe("/model on a chat that already runs on another provider", () => {
    const settings = {
      providerSettings: { anthropic: { enabled: true }, openai: { enabled: true, apiKey: "k" } },
      customProviders: [
        {
          id: "box",
          name: "Box",
          enabled: true,
          baseURL: "http://127.0.0.1:1",
          models: ["llama3:8b"],
        },
      ],
      modelMappings: [{ id: "m", alias: "fast", enabled: true, providers: [] }],
    } as never
    const run = async (arg: string) => {
      const h = harness({ active: session("s1") })
      h.deps.loadAppSettings = async () => settings
      await maybeHandleControlCommand(
        makeEvent({ plainText: `/model ${arg}` }),
        makeAdapter(),
        { providerOverride: "anthropic", modelOverride: "claude-opus-4-8" } as never,
        RESOLVED,
        h.deps
      )
      return { patch: h.patches[0]?.patch, text: h.enqueued[0].text }
    }

    it("moves to the provider that offers the model and says so", async () => {
      const { patch, text } = await run("gpt-4o")
      expect(patch).toEqual({ providerOverride: "openai", modelOverride: "gpt-4o" })
      expect(text).toMatch(/openai\/gpt-4o/)
    })

    it("accepts a model id that holds a colon", async () => {
      const { patch } = await run("llama3:8b")
      expect(patch).toEqual({ providerOverride: "box", modelOverride: "llama3:8b" })
    })

    it("leaves an alias to routing", async () => {
      const { patch } = await run("fast")
      expect(patch).toEqual({ providerOverride: undefined, modelOverride: "fast" })
    })

    it("keeps an id nobody lists on the chat's provider", async () => {
      const { patch } = await run("claude-next")
      expect(patch).toEqual({ providerOverride: "anthropic", modelOverride: "claude-next" })
    })
  })

  it("routes /goal (subcommand + arg) to the connector goal handler", async () => {
    const h = harness({ active: session("s1") })
    const handled = await maybeHandleControlCommand(
      makeEvent({ plainText: "/goal write a haiku" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(handled).toBe(true)
    // The `/goal ` prefix is stripped; the remainder is the handler's arg.
    expect(h.goalCalls).toEqual([{ arg: "write a haiku" }])
    expect(h.enqueued.map((e) => e.text)).toContain("goal-ok")
  })

  it("denies /goal to an un-allowlisted group sender (state-changing gate)", async () => {
    const h = harness({ active: session("s1") })
    const handled = await maybeHandleControlCommand(
      makeEvent({
        plainText: "/goal do it",
        channel: { id: "c1", kind: "group" as ChannelKind, name: "Group" },
      }),
      makeAdapter({ controlCommands: { enabled: true, mode: "allowlist", allowedUserIds: [] } }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(handled).toBe(true)
    expect(h.goalCalls).toEqual([]) // never reached the goal handler
    expect(h.enqueued[0].text).toMatch(/not allowed|不允许|没有权限/)
  })

  it("splits provider/model for /model", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/model anthropic/claude-opus-4-8" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-4-8",
    })
  })

  it("denies /model with an unknown provider and does not persist", async () => {
    const h = harness({ active: session("s1") })
    const handled = await maybeHandleControlCommand(
      makeEvent({ plainText: "/model anthrpic/claude-x" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(handled).toBe(true)
    expect(h.enqueued[0].text).toMatch(/Unknown provider/)
    expect(h.audits[0].kind).toBe("command.denied")
    expect(h.patches).toHaveLength(0)
  })

  it.each([
    ["my-local-llm/llama3", "my-local-llm", "llama3"],
    ["my-local-llm:llama3:8b", "my-local-llm", "llama3:8b"],
    ["acme-plugin:relay/fast", "acme-plugin:relay", "fast"],
    ["acme-plugin:relay:vendor/fast", "acme-plugin:relay", "vendor/fast"],
  ])(
    "accepts a configured custom or plugin provider in /model %s",
    async (arg, provider, model) => {
      registerProviderDefinition(
        {
          id: "acme-plugin:relay",
          name: "Relay",
          type: "cloud",
          protocol: "openai",
          apiKeyRequired: false,
          baseURLRequired: false,
          defaultModel: "",
          defaultEnabled: true,
          category: "specialized",
          models: [],
        },
        "plugin"
      )
      const h = harness({ active: session("s1") })
      h.deps.loadAppSettings = async () =>
        ({ customProviders: [{ id: "my-local-llm" }] }) as AppSettings
      await maybeHandleControlCommand(
        makeEvent({ plainText: `/model ${arg}` }),
        makeAdapter(),
        undefined,
        RESOLVED,
        h.deps
      )
      expect(h.patches[0].patch).toEqual({ providerOverride: provider, modelOverride: model })
      expect(h.enqueued[0].text).toMatch(/Model set/)
      unregisterProvider("acme-plugin:relay")
    }
  )

  it("refuses to guess when provider/model would repoint an already-bound channel", async () => {
    // `/model anthropic/claude-sonnet-4` on an OpenRouter-bound channel used to
    // pass the known-provider check and silently switch the whole channel to a
    // different vendor. Two readings, both plausible; on a connector channel a
    // silent misroute costs money in a currency nobody notices for a week.
    const h = harness({ active: session("s1") })
    const handled = await maybeHandleControlCommand(
      makeEvent({ plainText: "/model anthropic/claude-sonnet-4" }),
      makeAdapter({ defaultProvider: "openrouter" }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(handled).toBe(true)
    expect(h.patches).toHaveLength(0)
    expect(h.enqueued[0].text).toMatch(/Ambiguous argument/)
    expect(h.audits[0].kind).toBe("command.denied")
  })

  it("accepts the unambiguous provider:model form", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/model anthropic:claude-sonnet-4" }),
      makeAdapter({ defaultProvider: "openrouter" }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual({
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-4",
    })
  })

  it("still sets provider/model when the channel is not bound to another provider", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/model anthropic/claude-opus-4-8" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-4-8",
    })
  })

  it("denies a state-changing command from an un-allowlisted group sender", async () => {
    const h = harness({ active: session("s1") })
    const handled = await maybeHandleControlCommand(
      makeEvent({
        plainText: "/model gpt-5",
        channel: { id: "g", kind: "group" } as NormalizedInboundEvent["channel"],
      }),
      makeAdapter({ controlCommands: { mode: "private-only" } }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(handled).toBe(true)
    expect(h.enqueued[0].text).toMatch(/not allowed/)
    expect(h.audits[0].kind).toBe("command.denied")
    expect(h.patches).toHaveLength(0)
  })

  // The named presets are the vocabulary now. The legacy spellings stay as
  // aliases because they are what end users type into a group chat, and each
  // writes the SAME patch as the preset it aliases: the axes plus the mirror.
  it.each([
    ["/mode silent", { autonomy: "observe", engagement: "human", mode: "manual" }],
    ["/mode manual", { autonomy: "observe", engagement: "human", mode: "manual" }],
    ["/mode assistant", { autonomy: "act", engagement: undefined, mode: "auto" }],
    ["/mode auto", { autonomy: "act", engagement: undefined, mode: "auto" }],
    ["/mode draft", { autonomy: "suggest", engagement: undefined, mode: "draft" }],
  ])("%s writes the preset's axes and the legacy mirror", async (text, expected) => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: text }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual(expect.objectContaining(expected))
  })

  // `assistant` leaves engagement DERIVED, which means clearing a frozen
  // `background` a previous `delegate` wrote. `toEqual` ignores undefined
  // values, so assert the key is present rather than that it equals undefined.
  it("clears a frozen engagement when switching away from delegate", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/mode assistant" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(Object.keys(h.patches[0].patch)).toContain("engagement")
    expect(h.patches[0].patch.engagement).toBeUndefined()
  })

  it("allows /mode delegate on a direct-target single-agent conversation (F5)", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/mode delegate" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches).toHaveLength(1)
    expect(h.patches[0].patch).toEqual(
      expect.objectContaining({ autonomy: "act", engagement: "background", mode: "auto" })
    )
    expect(h.enqueued[0].text).toContain("delegate")
  })

  it("refuses /mode assistant when a team or workflow is bound (F5)", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/mode assistant" }),
      makeAdapter({ defaultTeamId: "team-1" }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches).toHaveLength(0)
    expect(h.audits[0]).toEqual(
      expect.objectContaining({ kind: "command.denied", command: "mode" })
    )
    expect(h.enqueued[0].text).toContain("/team off")
  })

  it("aborts registered conversation run controllers when /mode tightens to silent or draft (F1)", async () => {
    const { __resetConversationRunControllersForTesting, registerConversationRunController } =
      await import("@/lib/connectors/live-steer")
    __resetConversationRunControllersForTesting()
    const controller = new AbortController()
    const ev = makeEvent({ plainText: "/mode silent" })
    const unregister = registerConversationRunController(ev.conversationKey, controller)
    const h = harness({ active: session("s1") })

    await maybeHandleControlCommand(ev, makeAdapter(), undefined, RESOLVED, h.deps)
    expect(controller.signal.aborted).toBe(true)
    unregister()
  })

  // `/auth` reaches its handler (ADR-0243 phase 4); a platform without
  // per-person authorizations refuses with the reason (Lark: `auth.test.ts`).
  it("routes /auth to the sender's own authorization", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/auth" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches).toHaveLength(0)
    expect(h.enqueued[0].text).toContain("no per-person authorization")
  })

  it("sets approvalMode via /mode yolo", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/mode yolo" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    // `approvalMode` is the legacy mirror of the Authority axis: both are
    // written so a client predating the axis reads the same answer.
    expect(h.patches[0].patch).toEqual({
      authority: "bypassPermissions",
      approvalMode: "yolo",
    })
  })

  it("rejects an invalid /mode with a usage hint and no mutation", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/mode bogus" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches).toHaveLength(0)
    expect(h.enqueued[0].text).toMatch(/Usage/)
  })

  it("sets reasoning via /reasoning high; rejects invalid", async () => {
    const ok = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/reasoning high" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      ok.deps
    )
    expect(ok.patches[0].patch).toEqual({ reasoningOverride: "high" })

    const bad = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/reasoning ultra" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      bad.deps
    )
    expect(bad.patches).toHaveLength(0)
  })

  it("switches character by name and clears higher-priority responders (A05)", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/character Helper" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toMatchObject({
      characterId: "char_known",
      characterDisabled: undefined,
      squadId: undefined,
      squadDisabled: true,
      workflowId: undefined,
      workflowDisabled: true,
      characterTeamId: undefined,
    })
    expect(h.enqueued[0].text).toMatch(/Character set: Helper/)
  })

  it("rejects an unknown character with a usage hint", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/character Ghost" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches).toHaveLength(0)
    expect(h.enqueued[0].text).toMatch(/Usage/)
  })

  it("supports Character None and Inherit without changing Adapter defaults", async () => {
    const none = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/character none" }),
      makeAdapter({ defaultCharacterId: "char_known" }),
      undefined,
      RESOLVED,
      none.deps
    )
    expect(none.patches[0].patch).toEqual({ characterId: undefined, characterDisabled: true })

    const inherit = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/character inherit" }),
      makeAdapter({ defaultCharacterId: "char_known" }),
      { characterDisabled: true } as ConversationOverrideRow,
      RESOLVED,
      inherit.deps
    )
    expect(inherit.patches[0].patch).toEqual({
      characterId: undefined,
      characterDisabled: undefined,
    })
  })

  it("/new creates a session and points activeSessionId at it", async () => {
    const h = harness()
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/new" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.created).toHaveLength(1)
    expect(h.patches[0].patch).toEqual({ activeSessionId: h.created[0].id })
    expect(h.enqueued[0].text).toMatch(/New session/)
  })

  it.each([undefined, "om-root"])(
    "/new binds a fresh session to its private thread (root %s)",
    async (rootId) => {
      const h = harness()
      const event = privateThreadEvent("/new", rootId)
      const create = jest.fn(h.deps.createSession!)
      const patch = jest.fn(h.deps.patchOverride!)
      await maybeHandleControlCommand(event, makeAdapter(), undefined, RESOLVED, {
        ...h.deps,
        createSession: create,
        patchOverride: patch,
      })
      expect(event.conversationKey).toBe(`lark:lark-1:oc-private:${rootId ?? "om-command"}`)
      expect(create).toHaveBeenCalledWith(event, undefined)
      expect(patch).toHaveBeenCalledWith(
        event.conversationKey,
        { activeSessionId: h.created[0].id },
        h.created[0].id
      )
      expect(h.enqueued[0].text).toContain("当前话题")
      expect(h.enqueued[0].text).toContain("每条新的顶层消息都会新建独立会话")
    }
  )

  it("/sessions in a private thread lists the chat's threads and legacy sessions", async () => {
    const current = session("current1", "Current thread")
    const h = harness({ active: current })
    const exact = jest.fn(h.deps.listSessions!)
    const chat = jest.fn(async () => [
      current,
      session("other1", "Other thread"),
      session("legacy1", "Legacy"),
    ])
    const event = privateThreadEvent("/sessions", "om-root")
    await maybeHandleControlCommand(event, makeAdapter(), undefined, RESOLVED, {
      ...h.deps,
      listSessions: exact,
      listChatSessions: chat,
    })
    expect(chat).toHaveBeenCalledWith(event.conversationKey)
    expect(exact).not.toHaveBeenCalled()
    expect(h.enqueued[0].text).toContain("本私聊的会话")
    expect(h.enqueued[0].text).toContain("Current thread")
    expect(h.enqueued[0].text).toContain("Other thread")
    expect(h.enqueued[0].text).toContain("Legacy")
    expect(h.enqueued[0].text).toContain("当前")
  })

  it.each(["switch", "resume"])(
    "/%s in a private thread refreshes and binds the selected same-chat session",
    async (command) => {
      const target = session("legacy123", "Legacy")
      const h = harness()
      const event = privateThreadEvent(`/${command} legacy`, "om-root")
      const refresh = jest.fn(async () => target)
      const patch = jest.fn(h.deps.patchOverride!)
      await maybeHandleControlCommand(event, makeAdapter(), undefined, RESOLVED, {
        ...h.deps,
        listChatSessions: async () => [target],
        refreshSession: refresh,
        patchOverride: patch,
      })
      expect(refresh).toHaveBeenCalledWith(target, event)
      expect(patch).toHaveBeenCalledWith(
        event.conversationKey,
        { activeSessionId: target.id },
        target.id
      )
      expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(patch.mock.invocationCallOrder[0])
      expect(h.enqueued[0].text).toContain("当前话题已切换会话")
      expect(h.created).toHaveLength(0)
    }
  )

  it("/sessions from a fresh private menu conversation queries the same chat", async () => {
    const h = harness()
    const chat = jest.fn(async () => [session("old1", "Previous thread")])
    const event = makeEvent({
      platform: "lark",
      conversationKey: "lark:lark-1:oc-private:menu-evt1",
      plainText: "/sessions",
      channelData: { larkMenuConversation: true },
    })
    await maybeHandleControlCommand(event, makeAdapter(), undefined, RESOLVED, {
      ...h.deps,
      listChatSessions: chat,
    })
    expect(chat).toHaveBeenCalledWith(event.conversationKey)
    expect(h.enqueued[0].text).toContain("Previous thread")
  })

  it.each(["telegram", "lark"] as const)(
    "%s flat private commands keep exact-conversation session lookup",
    async (platform) => {
      const h = harness({ sessions: [session("flat1", "Flat session")] })
      const exact = jest.fn(h.deps.listSessions!)
      const chat = jest.fn(async () => [])
      const event = makeEvent({ platform, plainText: "/sessions" })
      await maybeHandleControlCommand(event, makeAdapter(), undefined, RESOLVED, {
        ...h.deps,
        listSessions: exact,
        listChatSessions: chat,
      })
      expect(exact).toHaveBeenCalledWith(event.conversationKey)
      expect(chat).not.toHaveBeenCalled()
      expect(h.enqueued[0].text).toContain("Flat session")
    }
  )

  it("/switch <id-prefix> sets the active session", async () => {
    const h = harness({ sessions: [session("abc12345", "Old"), session("def67890", "Newer")] })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/switch def67890" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual({ activeSessionId: "def67890" })
    expect(h.enqueued[0].text).toMatch(/Switched to: Newer/)
  })

  it("/switch with no match returns a usage hint", async () => {
    const h = harness({ sessions: [session("abc12345", "Old")] })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/switch zzz" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches).toHaveLength(0)
    expect(h.enqueued[0].text).toMatch(/Usage/)
  })

  it("/sessions lists bound sessions and marks the active one", async () => {
    const sessions = [session("abc12345", "First"), session("def67890", "Second")]
    const h = harness({ sessions, active: sessions[1] })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/sessions" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.enqueued[0].text).toMatch(/First/)
    expect(h.enqueued[0].text).toMatch(/Second/)
    expect(h.enqueued[0].text).toMatch(/active/)
  })

  it("/status reports effective settings from the override", async () => {
    const h = harness({ active: session("s1", "Main") })
    const override = {
      modelOverride: "gpt-5",
      reasoningOverride: "high",
      approvalMode: "yolo",
      mode: "manual",
    } as ConversationOverrideRow
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/status" }),
      makeAdapter(),
      override,
      RESOLVED,
      h.deps
    )
    const text = h.enqueued[0].text
    expect(text).toMatch(/gpt-5/)
    expect(text).toMatch(/high/)
    expect(text).toMatch(/yolo/)
    expect(text).toMatch(/Main/)
  })

  it("/status says a group's character team answers it, and the model is not the Squad's", async () => {
    const h = harness({ active: session("s1", "Main") })
    const override = { squadId: "squad_x", characterTeamId: "ct_launch" } as ConversationOverrideRow
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/status", channel: { id: "g", kind: "group", name: "Room" } }),
      makeAdapter(),
      override,
      RESOLVED,
      h.deps
    )
    const text = h.enqueued[0].text
    expect(text).toMatch(/character team: ct_launch（会话覆盖 \/ conversation override）/)
    expect(text).not.toMatch(/managed by Agent Team/)

    // The same row in a one-to-one chat: the Squad answers, the team does not apply.
    const dm = harness({ active: session("s1", "Main") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/status" }),
      makeAdapter(),
      override,
      RESOLVED,
      dm.deps
    )
    expect(dm.enqueued[0].text).toMatch(/character team: ct_launch（一对一聊天不适用/)
    expect(dm.enqueued[0].text).toMatch(/managed by Agent Team/)
  })

  it("/status shows the assignee and labels assignment-written routing (slice 1A)", async () => {
    const h = harness({ active: session("s1", "Main") })
    const override = {
      squadId: "team_r",
      characterId: "char_known",
      routingSource: "assignment",
      assignee: { kind: "team", id: "team_r", label: "Researchers" },
      assigneeKind: "team",
    } as ConversationOverrideRow
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/status" }),
      makeAdapter(),
      override,
      RESOLVED,
      h.deps
    )
    const text = h.enqueued[0].text
    expect(text).toMatch(/source: 会话分配 \/ assignment/)
    expect(text).toMatch(/team: team_r（会话分配 \/ assignment）/)
    expect(text).toMatch(/character: Helper（会话分配 \/ assignment）/)
    expect(text).toMatch(/assignee: 团队 \/ team: Researchers/)
  })

  it("/character, /team and /mode drop the assignment routing marker (slice 1A)", async () => {
    const marker = {
      routingSource: undefined,
      assignmentPreviousMode: undefined,
      assignmentPreviousRouting: undefined,
    }
    const cases: Array<[string, Record<string, unknown>]> = [
      [
        "/character Helper",
        {
          characterId: "char_known",
          characterDisabled: undefined,
          squadId: undefined,
          squadDisabled: true,
          workflowId: undefined,
          workflowDisabled: true,
          characterTeamId: undefined,
        },
      ],
      ["/character off", { characterId: undefined, characterDisabled: true }],
      ["/character inherit", { characterId: undefined, characterDisabled: undefined }],
      [
        "/team Researchers",
        {
          squadId: "team_r",
          squadDisabled: undefined,
          workflowId: undefined,
          workflowDisabled: true,
          characterTeamId: undefined,
        },
      ],
      ["/team off", { squadId: undefined, squadDisabled: true }],
      // An explicit mode edit writes the preset's axes alongside the mirror,
      // so a stale `autonomy` left by an assignment cannot swallow it.
      ["/mode draft", { mode: "draft", autonomy: "suggest", engagement: undefined }],
    ]
    for (const [text, expected] of cases) {
      const h = harness({ active: session("s1") })
      await maybeHandleControlCommand(
        makeEvent({ plainText: text }),
        makeAdapter(),
        undefined,
        RESOLVED,
        h.deps
      )
      expect(h.patches).toHaveLength(1)
      // The marker keys are present (explicitly undefined) so the merge in
      // `updateConversationConfigSection` overwrites a stale marker.
      expect(Object.keys(h.patches[0].patch)).toEqual(expect.arrayContaining(Object.keys(marker)))
      expect(h.patches[0].patch).toEqual({ ...expected, ...marker })
    }
    // `/mode yolo` edits approval, not routing — no marker.
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/mode yolo" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(Object.keys(h.patches[0].patch).sort()).toEqual(["approvalMode", "authority"])
  })

  it("/status surfaces bot-instance defaults (annotated) when no override is set", async () => {
    const h = harness({ active: session("s1", "Main") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/status" }),
      makeAdapter({
        defaultTeamId: "team_bot",
        defaultModel: "claude-fable-5",
        defaultProvider: "anthropic",
        defaultReasoning: "high",
      }),
      undefined,
      RESOLVED,
      h.deps
    )
    const text = h.enqueued[0].text
    expect(text).toMatch(/model: 由 Agent Team 管理 \/ managed by Agent Team/)
    expect(text).toMatch(/provider: 由 Agent Team 管理 \/ managed by Agent Team/)
    expect(text).toMatch(/reasoning: high（bot 默认 \/ bot default）/)
    expect(text).toMatch(/team: team_bot（bot 默认 \/ bot default）/)
  })

  it("/status annotates direct model bindings with their effective source", async () => {
    const h = harness({ active: session("s1", "Main") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/status" }),
      makeAdapter({ defaultModel: "bot-model", defaultProvider: "openai" }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.enqueued[0].text).toMatch(/model: bot-model（bot 默认 \/ bot default）/)
    expect(h.enqueued[0].text).toMatch(/provider: openai（bot 默认 \/ bot default）/)
  })

  it("/status shows team off (not the bot default) when squadDisabled is set", async () => {
    const h = harness({ active: session("s1", "Main") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/status" }),
      makeAdapter({ defaultTeamId: "team_bot" }),
      { squadDisabled: true } as ConversationOverrideRow,
      RESOLVED,
      h.deps
    )
    expect(h.enqueued[0].text).toMatch(/team: 已关闭 \/ off/)
  })

  it("/status prefers the conversation override over the bot default", async () => {
    const h = harness({ active: session("s1", "Main") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/status" }),
      makeAdapter({ defaultModel: "bot-model", defaultTeamId: "team_bot" }),
      { modelOverride: "gpt-5", squadId: "team_chat" } as ConversationOverrideRow,
      RESOLVED,
      h.deps
    )
    const text = h.enqueued[0].text
    expect(text).toMatch(/model: 由 Agent Team 管理 \/ managed by Agent Team/)
    expect(text).toMatch(/team: team_chat\n/)
    expect(text).not.toMatch(/bot-model|gpt-5/)
  })

  it("/status reports the rule matched by the current event and enabled rule priority", async () => {
    const h = harness({ active: session("s1", "Main") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/status" }),
      makeAdapter({
        defaultModel: "bot-model",
        dispatchRules: [
          {
            id: "rule-status",
            name: "Status route",
            match: { keywords: ["/status"] },
            action: { teamId: "team_status", respondViaAdapterId: "tg-reply" },
          },
          {
            id: "rule-future",
            name: "Future route",
            match: { keywords: ["urgent"] },
            action: { workflowId: "wf_future" },
          },
          {
            id: "rule-disabled",
            enabled: false,
            name: "Disabled route",
            match: {},
            action: { characterId: "char_known" },
          },
        ],
      }),
      undefined,
      RESOLVED,
      h.deps
    )

    const text = h.enqueued[0].text
    expect(text).toMatch(/matched rule: Status route \(rule-status\)/)
    expect(text).toMatch(/source: 路由规则 \/ dispatch rule/)
    expect(text).toMatch(/team: team_status（路由规则 \/ dispatch rule）/)
    expect(text).toMatch(/response adapter: tg-reply（路由规则 \/ dispatch rule）/)
    expect(text).toMatch(/model: 由 Agent Team 管理 \/ managed by Agent Team/)
    expect(text).not.toMatch(/bot-model/)
    expect(text.indexOf("Status route")).toBeLessThan(text.indexOf("Future route"))
    expect(text).not.toMatch(/Disabled route/)
    expect(text).toMatch(/Future messages are matched again/)
  })

  it("/status says no rule matched when enabled rules do not match /status", async () => {
    const h = harness({ active: session("s1", "Main") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/status" }),
      makeAdapter({
        dispatchRules: [
          {
            id: "rule-urgent",
            name: "Urgent route",
            match: { keywords: ["urgent"] },
            action: { characterId: "char_known" },
          },
        ],
      }),
      undefined,
      RESOLVED,
      h.deps
    )

    expect(h.enqueued[0].text).toMatch(/matched rule: 无 \/ none/)
    expect(h.enqueued[0].text).toMatch(/response adapter: tg-1/)
    expect(h.enqueued[0].text).toMatch(/Urgent route/)
  })

  it("/team <name> binds the team", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/team Researchers" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual({
      squadId: "team_r",
      squadDisabled: undefined,
      workflowId: undefined,
      workflowDisabled: true,
    })
    expect(h.enqueued[0].text).toMatch(/Team bound: Researchers/)
  })

  it("/team off clears the binding and sets the squadDisabled sentinel", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/team off" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual({ squadId: undefined, squadDisabled: true })
    expect(h.enqueued[0].text).toMatch(/Team unbound/)
  })

  it("/team off on a bot with a defaultTeamId announces that the bot default is also off", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/team off" }),
      makeAdapter({ defaultTeamId: "team_bot" }),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual({ squadId: undefined, squadDisabled: true })
    expect(h.enqueued[0].text).toMatch(/包括机器人默认团队|including the bot default/)
  })

  it("/dir reports the working-context summary", async () => {
    const h = harness({ active: session("s1", "Main", "/work/repo") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/dir" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.enqueued[0].text).toMatch(/\/work\/repo/)
    expect(h.audits[0].kind).toBe("command.applied")
  })

  it("/dir notes when no host directory is bound", async () => {
    const h = harness({ active: session("s1", "Main") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/dir" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.enqueued[0].text).toMatch(/no host directory/)
  })

  it("/team with an unknown name returns a usage hint", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/team Ghosts" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches).toHaveLength(0)
    expect(h.enqueued[0].text).toMatch(/Usage/)
  })

  it("/workflow <name> binds the workflow", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/workflow Nightly" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual({
      workflowId: "wf_n",
      workflowDisabled: undefined,
      squadId: undefined,
      squadDisabled: true,
    })
    expect(h.enqueued[0].text).toMatch(/Workflow bound: Nightly/)
    expect(h.audits[0].kind).toBe("command.applied")
  })

  it("/workflow <id> binds by id", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/workflow wf_n" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual({
      workflowId: "wf_n",
      workflowDisabled: undefined,
      squadId: undefined,
      squadDisabled: true,
    })
  })

  it("/workflow off clears the binding", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/workflow off" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches[0].patch).toEqual({ workflowId: undefined, workflowDisabled: true })
    expect(h.enqueued[0].text).toMatch(/Workflow disabled/)
  })

  it("/workflow with an ambiguous name lists candidates", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/workflow Many" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches).toHaveLength(0)
    expect(h.enqueued[0].text).toMatch(/Many A/)
    expect(h.enqueued[0].text).toMatch(/Many B/)
  })

  it("/workflow with an unknown name returns a usage hint", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/workflow Ghost" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches).toHaveLength(0)
    expect(h.enqueued[0].text).toMatch(/Usage/)
  })

  it("rejects a Workflow without an active production deployment", async () => {
    const h = harness({ active: session("s1") })
    h.deps.isWorkflowExecutable = async () => false
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/workflow Nightly" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(h.patches).toHaveLength(0)
    expect(h.enqueued[0].text).toMatch(/no active production deployment/)
    expect(h.audits[0]).toMatchObject({ kind: "command.denied" })
  })

  it("/status shows the bound workflow", async () => {
    const h = harness({ active: session("s1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/status" }),
      makeAdapter(),
      { workflowId: "wf_n" } as ConversationOverrideRow,
      RESOLVED,
      h.deps
    )
    expect(h.enqueued[0].text).toMatch(/workflow: wf_n/)
  })

  it("does not intercept edit/delete/system events", async () => {
    const h = harness()
    const handled = await maybeHandleControlCommand(
      makeEvent({ plainText: "/help", kind: "edit" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(handled).toBe(false)
  })
})

describe("session rotation drops HITL session bypasses", () => {
  beforeEach(() => {
    __resetApprovalRegistryForTesting()
  })

  it("/new clears the prior active session's bypass set", async () => {
    grantSessionBypass("old-1", "Bash")
    const h = harness({ active: session("old-1") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/new" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(hasSessionBypass("old-1", "Bash")).toBe(false)
  })

  it("/new with no prior session clears nothing (no rotation happened)", async () => {
    grantSessionBypass("unrelated", "Bash")
    const h = harness()
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/new" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(hasSessionBypass("unrelated", "Bash")).toBe(true)
  })

  it("/switch clears the previously active session's bypass but keeps the target's", async () => {
    grantSessionBypass("abc12345", "Bash")
    grantSessionBypass("def67890", "Bash")
    const h = harness({
      sessions: [session("abc12345", "Old"), session("def67890", "Newer")],
      active: session("abc12345", "Old"),
    })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/switch def67890" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(hasSessionBypass("abc12345", "Bash")).toBe(false)
    expect(hasSessionBypass("def67890", "Bash")).toBe(true)
  })

  it("/switch to the already-active session keeps its bypass (no rotation)", async () => {
    grantSessionBypass("abc12345", "Bash")
    const h = harness({
      sessions: [session("abc12345", "Only")],
      active: session("abc12345", "Only"),
    })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/switch abc12345" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      h.deps
    )
    expect(hasSessionBypass("abc12345", "Bash")).toBe(true)
  })
})

describe("conversation automation commands", () => {
  it.each(["pause", "resume", "cancel"])(
    "applies %s independently of responder mode",
    async (action) => {
      const h = harness({ active: session("s") })
      h.deps.cancelAutomations = jest.fn().mockResolvedValue(undefined)
      h.deps.retainAutomations = jest.fn().mockResolvedValue(undefined)
      h.deps.resumeAutomations = jest.fn().mockResolvedValue(undefined)
      await maybeHandleControlCommand(
        makeEvent({ plainText: `/automation ${action}` }),
        makeAdapter(),
        undefined,
        RESOLVED,
        h.deps
      )
      const patch = h.patches[0]?.patch
      expect(patch).not.toHaveProperty("mode")
      if (action === "cancel") {
        expect(patch).toEqual({ automationCancelledBefore: 1000 })
        expect(h.deps.cancelAutomations).toHaveBeenCalledWith("tg-1", "telegram:tg-1:42", 1000)
      } else expect(patch).toEqual({ automationPaused: action === "pause" })
      if (action === "resume") expect(h.deps.resumeAutomations).toHaveBeenCalled()
    }
  )
})

it("classifies fixed command replies separately from retained generated titles", async () => {
  const h = harness({ sessions: [session("s", "Retained private title")] })
  await maybeHandleControlCommand(
    makeEvent({ plainText: "/commands" }),
    makeAdapter(),
    undefined,
    RESOLVED,
    h.deps
  )
  expect(h.enqueued[0].personalContext).toEqual({ hostOrigin: "fixed-notice" })
  await maybeHandleControlCommand(
    makeEvent({ plainText: "/sessions" }),
    makeAdapter(),
    undefined,
    RESOLVED,
    h.deps
  )
  expect(h.enqueued[1].personalContext).toEqual({
    personalSources: [{ hostOrigin: "fixed-notice" }, { sessionId: "s", sessionDerived: true }],
    receiptAttemptId: undefined,
  })
})

describe("verified Host-owner cross-channel continuation (F8)", () => {
  it("redeems /bind <code> in a private DM and denies /bind in group chats", async () => {
    const redeem = jest.fn(async () => ({
      ok: true as const,
      identity: { id: "pid_owner" } as never,
    }))
    const groupHarness = harness()
    await maybeHandleControlCommand(
      makeEvent({
        plainText: "/bind BIND-2345-6789-ABCD",
        channel: { id: "g1", kind: "group", name: "Team" },
      }),
      makeAdapter(),
      undefined,
      RESOLVED,
      { ...groupHarness.deps, redeemBindCode: redeem }
    )
    expect(redeem).not.toHaveBeenCalled()
    expect(groupHarness.audits[0].kind).toBe("command.denied")
    expect(groupHarness.enqueued[0].text).toMatch(/private direct chat|私聊/)

    const dmHarness = harness()
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/bind BIND-2345-6789-ABCD" }),
      makeAdapter({ controlCommands: { enabled: true, mode: "allowlist", allowedUserIds: [] } }),
      undefined,
      RESOLVED,
      { ...dmHarness.deps, redeemBindCode: redeem }
    )
    expect(redeem).toHaveBeenCalledTimes(1)
    expect(dmHarness.audits.map((a) => a.kind)).toContain("identity.host_owner_bound")
    expect(dmHarness.enqueued[0].text).toMatch(/Verified as Host-owner/)
  })

  it("denies /sessions all and cross-channel /resume in group chats and to unverified contacts without leaking sessions", async () => {
    const secretDesktop = session("desk_secret_99", "Confidential Payroll")
    const listContinuable = jest.fn(async () => [
      {
        session: secretDesktop,
        originKind: "desktop" as const,
        originLabel: "Desktop",
        continuityState: "goal:running",
      },
    ])

    // 1. Group chat (even if sender WERE Host owner) -> denied, zero query
    const groupH = harness()
    await maybeHandleControlCommand(
      makeEvent({
        plainText: "/sessions all",
        channel: { id: "g1", kind: "group", name: "Public Room" },
      }),
      makeAdapter(),
      undefined,
      RESOLVED,
      {
        ...groupH.deps,
        isVerifiedHostOwner: async () => true,
        listContinuableSessions: listContinuable,
      }
    )
    expect(listContinuable).not.toHaveBeenCalled()
    expect(groupH.audits[0].kind).toBe("command.denied")
    expect(groupH.enqueued[0].text).not.toContain("Confidential Payroll")

    // 2. Private DM from an external contact (not Host owner) -> denied, zero query
    const extH = harness()
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/sessions all" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      {
        ...extH.deps,
        isVerifiedHostOwner: async () => false,
        listContinuableSessions: listContinuable,
      }
    )
    expect(listContinuable).not.toHaveBeenCalled()
    expect(extH.audits[0].kind).toBe("command.denied")
    expect(extH.enqueued[0].text).toMatch(/Only verified Host-owner/)
    expect(extH.enqueued[0].text).not.toContain("Confidential Payroll")

    // 3. External contact guessing `/resume #1` or `/resume desk_secret_99` -> denied, zero query
    const extResumeH = harness()
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/resume desk_secret_99" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      {
        ...extResumeH.deps,
        isVerifiedHostOwner: async () => false,
        listContinuableSessions: listContinuable,
      }
    )
    expect(listContinuable).not.toHaveBeenCalled()
    expect(extResumeH.audits[0].kind).toBe("command.denied")
    expect(extResumeH.patches).toHaveLength(0)
  })

  it("allows a verified Host owner in a private DM to list /sessions all and /resume #1 across channels", async () => {
    const desktopTarget = session("desk_q4_plan", "Q4 Roadmap")
    const rebind = jest.fn(async (_ev, target: ChatSession) => target)
    const listContinuable = jest.fn(async () => [
      {
        session: desktopTarget,
        originKind: "desktop" as const,
        originLabel: "Desktop",
        continuityState: "goal:running",
      },
    ])

    const listH = harness()
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/sessions all" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      {
        ...listH.deps,
        isVerifiedHostOwner: async () => true,
        listContinuableSessions: listContinuable,
      }
    )
    expect(listH.enqueued[0].text).toContain("#1. [Desktop] Q4 Roadmap (desk_q4_) [goal:running]")

    const resumeH = harness({ active: session("old_dm_session") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/resume #1" }),
      makeAdapter({ controlCommands: { enabled: true, mode: "allowlist", allowedUserIds: [] } }),
      undefined,
      RESOLVED,
      {
        ...resumeH.deps,
        isVerifiedHostOwner: async () => true,
        listContinuableSessions: listContinuable,
        rebindCrossChannelSession: rebind,
      }
    )
    expect(rebind).toHaveBeenCalledWith(expect.anything(), desktopTarget)
    expect(resumeH.patches[0]).toEqual({
      patch: { activeSessionId: "desk_q4_plan" },
      sessionId: "desk_q4_plan",
    })
    expect(resumeH.audits.map((a) => a.kind)).toContain("session.cross_channel_resumed")
    expect(resumeH.enqueued[0].text).toContain("[Desktop] Q4 Roadmap")
  })

  it("refuses to continue a conversation in a lightweight SSH workspace, writing nothing", async () => {
    const remote: ChatSession = {
      ...session("ssh_remote", "srv app"),
      executionContext: {
        location: "local",
        workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
        projectId: "",
        projectRoot: "",
        taskWorkspace: { taskId: "task-workspace:1", workspaceKey: "ssh:ssh-1:/srv/app" },
      },
    }
    const migrateContinuity = jest.fn()
    const h = harness({ active: session("old_dm_session") })
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/resume ssh_remote" }),
      makeAdapter({ controlCommands: { enabled: true, mode: "allowlist", allowedUserIds: [] } }),
      undefined,
      RESOLVED,
      {
        ...h.deps,
        isVerifiedHostOwner: async () => true,
        listContinuableSessions: async () => [
          { session: remote, originKind: "desktop" as const, originLabel: "Desktop" },
        ],
        // The real rebind: the refusal is its own, not the dispatcher's.
        migrateCrossChannelContinuity: migrateContinuity,
      }
    )
    expect(h.enqueued[0].text).toContain("Cognia Host")
    expect(h.enqueued[0].text).toContain("srv app")
    expect(h.patches).toHaveLength(0)
    expect(migrateContinuity).not.toHaveBeenCalled()
    expect(h.audits.map((a) => a.kind)).toContain("command.denied")
    expect(h.audits.map((a) => a.kind)).not.toContain("session.cross_channel_resumed")
  })

  it("pins /resume #1 to the exact session shown by /sessions all even after live list reordering (F8)", async () => {
    __resetCrossChannelSessionSnapshotsForTesting()
    const shownFirst = session("shown_first", "Shown first")
    const movedToTop = session("now_first", "New first")
    const entry = (s: ChatSession) => ({
      session: s,
      originKind: "desktop" as const,
      originLabel: "Desktop",
    })
    const list = jest
      .fn()
      .mockResolvedValueOnce([entry(shownFirst), entry(movedToTop)])
      .mockResolvedValueOnce([entry(movedToTop), entry(shownFirst)])
    const rebind = jest.fn(async (_ev, target: ChatSession) => target)
    const migrateContinuity = jest.fn(async () => ({
      migratedRunIds: ["execution:goal:g1"],
      retargetedGoalDriverCount: 1,
      migratedApprovalCount: 1,
    }))
    const auditEntries: Array<{ kind: string; fields?: Record<string, unknown> }> = []
    const h = harness()
    const deps = {
      ...h.deps,
      audit: jest.fn(async (entry) => {
        auditEntries.push({ kind: entry.kind, fields: entry.fields })
        return h.deps.audit!(entry)
      }),
      isVerifiedHostOwner: async () => true,
      listContinuableSessions: list,
      rebindCrossChannelSession: rebind,
      migrateCrossChannelContinuity: migrateContinuity,
    }
    const adapter = makeAdapter()

    await maybeHandleControlCommand(
      makeEvent({ plainText: "/sessions all" }),
      adapter,
      undefined,
      RESOLVED,
      deps
    )
    expect(h.enqueued[0].text).toContain("#1. [Desktop] Shown first")

    await maybeHandleControlCommand(
      makeEvent({ plainText: "/resume #1" }),
      adapter,
      undefined,
      RESOLVED,
      deps
    )
    expect(rebind).toHaveBeenCalledWith(expect.anything(), shownFirst)
    expect(migrateContinuity).toHaveBeenCalledWith(expect.anything(), shownFirst)
    expect(
      auditEntries.find((a) => a.kind === "session.cross_channel_resumed")?.fields
    ).toMatchObject({
      sessionId: "shown_first",
      migratedRunCount: 1,
      retargetedGoalDriverCount: 1,
      migratedApprovalCount: 1,
    })
    expect(h.patches[0]).toEqual({
      patch: { activeSessionId: "shown_first" },
      sessionId: "shown_first",
    })
  })

  it("W05: refuses /resume #1 when the /sessions all snapshot is missing or expired", async () => {
    __resetCrossChannelSessionSnapshotsForTesting()
    const rebind = jest.fn()
    const h = harness()
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/resume #1" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      {
        ...h.deps,
        isVerifiedHostOwner: async () => true,
        listContinuableSessions: async () => [
          {
            session: session("moved_top", "Wrong session"),
            originKind: "desktop",
            originLabel: "Desktop",
          },
        ],
        rebindCrossChannelSession: rebind,
      }
    )
    expect(rebind).not.toHaveBeenCalled()
    expect(h.patches).toHaveLength(0)
    expect(h.enqueued[0].text).toContain("/sessions all")
  })

  it("finishes a move that left an approval behind when the same session is resumed again", async () => {
    const moved = session("sess_moved", "Ops Deploy")
    const migrate = jest.fn(async () => ({
      migratedRunIds: [],
      retargetedGoalDriverCount: 0,
      migratedApprovalCount: 1,
      failedApprovalCount: 0,
    }))
    const resume = async (deps: Partial<ControlCommandDeps>) => {
      const h = harness({ sessions: [moved], active: moved })
      await maybeHandleControlCommand(
        makeEvent({ plainText: "/resume sess_moved" }),
        makeAdapter(),
        undefined,
        RESOLVED,
        {
          ...h.deps,
          listContinuableSessions: async () => [],
          rebindCrossChannelSession: async (_event, target) => target,
          migrateCrossChannelContinuity: migrate,
          ...deps,
        }
      )
      return h
    }

    await resume({ isVerifiedHostOwner: async () => true, hasUnmovedContinuity: async () => true })
    expect(migrate).toHaveBeenCalledTimes(1)

    // Nothing left behind, or somebody else asking: an ordinary switch.
    await resume({ isVerifiedHostOwner: async () => true })
    const other = await resume({
      isVerifiedHostOwner: async () => false,
      hasUnmovedContinuity: async () => true,
    })
    expect(migrate).toHaveBeenCalledTimes(1)
    expect(other.patches).toEqual([
      { patch: { activeSessionId: "sess_moved" }, sessionId: "sess_moved" },
    ])
  })

  it("D12-06: surfaces a visible degraded warning when continuity migration throws or fails approvals", async () => {
    __resetCrossChannelSessionSnapshotsForTesting()
    const target = session("sess_d1206", "Ops Deploy")
    const listContinuable = jest.fn(async () => [
      { session: target, originKind: "desktop" as const, originLabel: "Desktop" },
    ])
    const rebind = jest.fn(async (_ev, s: ChatSession) => s)

    const h1 = harness()
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/sessions all" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      {
        ...h1.deps,
        isVerifiedHostOwner: async () => true,
        listContinuableSessions: listContinuable,
      }
    )
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/resume #1" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      {
        ...h1.deps,
        isVerifiedHostOwner: async () => true,
        listContinuableSessions: listContinuable,
        rebindCrossChannelSession: rebind,
        migrateCrossChannelContinuity: async () => {
          throw new Error("dexie write failed")
        },
      }
    )
    expect(h1.enqueued.at(-1)?.text).toContain("⚠️")
    expect(h1.audits.some((a) => a.kind === "adapter.error")).toBe(true)

    const h2 = harness()
    await maybeHandleControlCommand(
      makeEvent({ plainText: "/resume #1" }),
      makeAdapter(),
      undefined,
      RESOLVED,
      {
        ...h2.deps,
        isVerifiedHostOwner: async () => true,
        listContinuableSessions: listContinuable,
        rebindCrossChannelSession: rebind,
        migrateCrossChannelContinuity: async () => ({
          migratedRunIds: ["r1"],
          retargetedGoalDriverCount: 0,
          migratedApprovalCount: 0,
          failedApprovalCount: 2,
        }),
      }
    )
    expect(h2.enqueued.at(-1)?.text).toContain("2")
    expect(h2.enqueued.at(-1)?.text).toContain("⚠️")
  })
})

it("correlates a new session and its durable reply to the inbound occurrence", async () => {
  const h = harness()
  const enqueue = jest.fn(h.deps.enqueue!)
  const audit = jest.fn(h.deps.audit!)
  await maybeHandleControlCommand(
    makeEvent({ plainText: "/new" }),
    makeAdapter(),
    undefined,
    RESOLVED,
    { ...h.deps, enqueue, audit, inboundJobId: "job" }
  )
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      request: expect.objectContaining({ metadata: { idempotencyKey: "command:job:0" } }),
    })
  )
  expect(audit).toHaveBeenCalledWith(
    expect.objectContaining({
      fields: expect.objectContaining({ inboundJobId: "job", sessionId: "new-0" }),
    })
  )
})
