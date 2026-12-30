/** @jest-environment jsdom */
/**
 * Decision matrix for the unified callback authorization guard
 * (plan 2026-07-24 Phase 2).
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import ts from "typescript"
import { createSlackRunPresentationDriver } from "./run-presentation/slack-driver"
import { parseSlackInteractivePayload } from "./adapters/slack/parse"
import type { RunProjectionSnapshot } from "@cognia/plugin-contract/types/execution/run"
import { getDb } from "@/lib/db/schema"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import type {
  ConnectorCallbackBindingRow,
  ConnectorCallbackEvent,
} from "@cognia/plugin-contract/types/connectors/interaction"
import {
  authorizeConnectorCallback,
  resolveLarkCallbackConversation,
  normalizeRequestedAction,
  notifyCallbackDenied,
  notifyRunControlRejected,
  isHostRunControlCard,
} from "./callback-authorization"

const T0 = 1_753_000_000_000

it.each(["off", "audit", "enforce"])(
  "strict marked-person disclosure ignores operators and mode %s",
  async (mode) => {
    const person = {
      kind: "platform" as const,
      platform: "lark",
      adapterId: "lk-1",
      remoteUserId: "ou_person",
    }
    for (const remoteUserId of ["ou_operator", "ou_alice", "ou_member", "ou_person"]) {
      const result = await authorize({
        adapterRow: adapterRow({
          larkStrictCallbackAuthorization: mode,
          runOperatorUserIds: ["ou_operator"],
        }),
        binding: binding({
          kind: "personal_disclosure",
          actorScope: { mode: "marked-person", persons: [person] },
        }),
        event: callbackEvent({
          user: { id: remoteUserId, platform: "lark", adapterId: "lk-1", remoteUserId },
        }),
        kindClass: "personal_disclosure",
      })
      expect(result.allowed).toBe(remoteUserId === "ou_person")
    }
  }
)

it("admits the verified connected owner for a local-person mark and requires every marked person", async () => {
  await getDb().adapterInstances.put(adapterRow({ connectedUser: { openId: "ou_alice" } }))
  const scope = { mode: "marked-person" as const, persons: [{ kind: "local-person" as const }] }
  expect(
    (await authorize({ binding: binding({ kind: "personal_disclosure", actorScope: scope }) }))
      .allowed
  ).toBe(true)
  expect(
    (
      await authorize({
        binding: binding({
          kind: "personal_disclosure",
          actorScope: {
            ...scope,
            persons: [
              ...scope.persons,
              { kind: "platform", platform: "lark", adapterId: "lk-1", remoteUserId: "ou_other" },
            ],
          },
        }),
      })
    ).allowed
  ).toBe(false)
  expect(
    (
      await authorize({
        binding: binding({
          kind: "personal_disclosure",
          actorScope: { mode: "marked-person", persons: [] },
        }),
      })
    ).allowed
  ).toBe(false)
})

it("requires a host message, adapter and enabled binding for run controls", async () => {
  const callback = {
    adapterId: "a",
    conversationKey: "lark:a:chat",
    originatingMessageId: "message",
  } as ConnectorCallbackEvent
  expect(await isHostRunControlCard(callback, "run")).toBe(false)
  await getDb().executionRunBindings.put({
    id: "unpublished",
    runId: "run",
    adapterId: "a",
    conversationKey: "lark:a:chat",
    status: "active",
    deliveryMode: "native",
    createdAt: 1,
    updatedAt: 1,
  } as never)
  expect(await isHostRunControlCard(callback, "run")).toBe(false)
  await getDb().executionRunBindings.put({
    id: "host-card",
    runId: "run",
    adapterId: "a",
    conversationKey: "lark:a:chat",
    platformMessageId: "message",
    lastProjectedRevision: 7,
    status: "active",
    deliveryMode: "native",
    createdAt: 1,
    updatedAt: 1,
  })
  expect(await isHostRunControlCard(callback, "run")).toBe(true)
  expect(await isHostRunControlCard({ ...callback, adapterId: "other" }, "run")).toBe(false)
  expect(
    await isHostRunControlCard({ ...callback, originatingMessageId: "model-card" }, "run")
  ).toBe(false)
  await getDb().executionRunBindings.update("host-card", { status: "disabled" })
  expect(await isHostRunControlCard(callback, "run")).toBe(false)
})

it("matches a host Slack driver's message reference to the real interactive callback codec", async () => {
  const driver = createSlackRunPresentationDriver(async () => ({ ok: true, ts: "123.4" }))
  const ref = await driver.open(
    {
      adapterId: "slack-1",
      conversationKey: "slack:slack-1:C1",
      sourceMessageId: "111.2",
      deliveryTarget: {
        address: {
          platform: "slack",
          adapterId: "slack-1",
          conversationKey: "slack:slack-1:C1",
          scopeKind: "thread",
          containerId: "C1",
        },
        sourceMessageId: "111.2",
      },
    } as never,
    {
      runId: "run",
      kind: "agent-turn",
      title: "Chat",
      status: "running",
      revision: 1,
      startedAt: 1,
      updatedAt: 1,
      progress: { completed: 0, total: 0, trustworthy: false },
      activeSteps: [],
      recentSteps: [],
      pendingSteps: [],
      pendingStepCount: 0,
      elapsedMs: 0,
      artifacts: [],
      allowedActions: ["stop"],
    } as RunProjectionSnapshot
  )
  await getDb().executionRunBindings.put({
    id: "slack-card",
    runId: "run",
    adapterId: "slack-1",
    conversationKey: "slack:slack-1:C1",
    platformMessageId: ref.platformMessageId,
    status: "active",
    deliveryMode: "native",
    createdAt: 1,
    updatedAt: 1,
  } as never)
  const callback = parseSlackInteractivePayload("slack-1", "bot", {
    type: "block_actions",
    user: { id: "person" },
    channel: { id: "C1" },
    container: { message_ts: "123.4", channel_id: "C1" },
    actions: [{ action_id: "control", type: "button", value: "stop" }],
  })!
  expect(ref.platformMessageId).toBe("C1:123.4")
  expect(callback.originatingMessageId).toBe("123.4")
  expect(await isHostRunControlCard(callback, "run")).toBe(true)
  expect(await isHostRunControlCard({ ...callback, originatingMessageId: "456.7" }, "run")).toBe(
    false
  )
})

function adapterRow(settings: Record<string, unknown> = {}): AdapterInstanceRow {
  return {
    id: "lk-1",
    type: "lark",
    displayName: "Bot",
    enabled: true,
    transportMode: "stub",
    // The registry check has its own case below; the rest of the matrix keeps
    // it off so a deny here always names the check under test.
    settings: {
      larkStrictCallbackAuthorization: "enforce",
      larkPrincipalRegistry: false,
      ...settings,
    },
    credentialsRef: { keyringService: "test", accounts: [] },
    trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
    defaultMode: "auto",
    mediaModelPolicy: "local_extract_only",
  } as unknown as AdapterInstanceRow
}

function callbackEvent(overrides: Partial<ConnectorCallbackEvent> = {}): ConnectorCallbackEvent {
  return {
    platform: "lark",
    adapterId: "lk-1",
    selfId: "ou_bot",
    triggerId: "act_1",
    surfaceId: "sfc_1",
    actionType: "button",
    value: "approve",
    payload: { action: "approve" },
    conversationKey: "lark:lk-1:oc_1",
    user: { id: "lark:ou_alice", platform: "lark", adapterId: "lk-1", remoteUserId: "ou_alice" },
    timestamp: T0,
    raw: {},
    ...overrides,
  }
}

function binding(
  overrides: Partial<ConnectorCallbackBindingRow> = {}
): ConnectorCallbackBindingRow {
  return {
    id: "lk-1:act_1",
    adapterId: "lk-1",
    actionId: "act_1",
    kind: "wf_approve",
    surfaceId: "sfc_1",
    conversationKey: "lark:lk-1:oc_1",
    createdAt: T0,
    expiresAt: T0 + 1_000_000,
    ...overrides,
  }
}

async function authorize(
  overrides: Partial<Parameters<typeof authorizeConnectorCallback>[0]> = {}
) {
  return authorizeConnectorCallback({
    event: callbackEvent(),
    binding: binding(),
    adapterRow: adapterRow(),
    resolvedConversationKey: "lark:lk-1:oc_1",
    kindClass: "wf_approve",
    now: T0 + 1,
    ...overrides,
  })
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

describe("authorizeConnectorCallback", () => {
  it.each([
    { bindingKey: "lark:lk-1:oc_1", eventKey: undefined },
    { bindingKey: undefined, eventKey: "lark:lk-1:oc_1" },
    { bindingKey: undefined, eventKey: undefined },
    { bindingKey: "", eventKey: "" },
  ])("requires conversation evidence on both sides: %j", async ({ bindingKey, eventKey }) => {
    const decision = await authorize({
      binding: binding({
        kind: "callback_query",
        conversationKey: bindingKey,
        actorScope: { mode: "conversation" },
      }),
      event: callbackEvent({ conversationKey: eventKey }),
    })
    expect(decision).toMatchObject({ allowed: false, reason: "conversation_mismatch" })
  })

  it("mode off: allows everything without evaluation", async () => {
    const decision = await authorize({
      adapterRow: adapterRow({ larkStrictCallbackAuthorization: "off" }),
      binding: binding({ adapterId: "someone-else", consumedAt: T0 }),
    })
    expect(decision).toEqual({ allowed: true, mode: "off" })
  })

  it("denies adapter mismatch", async () => {
    const decision = await authorize({ binding: binding({ adapterId: "lk-2" }) })
    expect(decision).toMatchObject({ allowed: false, reason: "adapter_mismatch", mode: "enforce" })
  })

  it("re-checks binding expiry", async () => {
    const decision = await authorize({ binding: binding({ expiresAt: T0 }), now: T0 + 1 })
    expect(decision).toMatchObject({ allowed: false, reason: "binding_expired" })
  })

  it("denies consumed consume-once bindings but not reusable kinds", async () => {
    const consumed = await authorize({ binding: binding({ consumedAt: T0 }) })
    expect(consumed).toMatchObject({ allowed: false, reason: "binding_consumed" })

    const help = await authorize({
      binding: binding({ kind: "help_quick_command", consumedAt: T0 }),
      kindClass: "help_quick_command",
    })
    expect(help.allowed).toBe(true)
  })

  it("matches conversations at chat level (topic binding vs chat-scoped callback)", async () => {
    // Lark callbacks come back chat-scoped; a binding written inside a topic
    // carries the thread suffix — same chat must still match.
    const topicBound = await authorize({
      binding: binding({ conversationKey: "lark:lk-1:oc_1:omt_9", actorScope: { mode: "anyone" } }),
    })
    expect(topicBound.allowed).toBe(true)

    const otherChat = await authorize({
      binding: binding({ conversationKey: "lark:lk-1:oc_OTHER" }),
    })
    expect(otherChat).toMatchObject({ allowed: false, reason: "conversation_mismatch" })

    const otherThreadSameChat = await authorize({
      event: callbackEvent({ conversationKey: "lark:lk-1:oc_1:omt_2" }),
      binding: binding({ conversationKey: "lark:lk-1:oc_1:omt_9", actorScope: { mode: "anyone" } }),
    })
    expect(otherThreadSameChat).toMatchObject({ allowed: false, reason: "conversation_mismatch" })
  })

  it("fails closed through the principal registry when enabled", async () => {
    const decision = await authorize({
      adapterRow: adapterRow({ larkPrincipalRegistry: true }),
      event: callbackEvent({ identityScope: { tenantKey: "tk_a", appId: "cli_1" } }),
      binding: binding({ actorScope: { mode: "anyone" } }),
    })
    expect(decision).toMatchObject({ allowed: false, reason: "principal_unbound" })
  })

  it("enforces allowedActions only when the event carries an action signal", async () => {
    const forbidden = await authorize({
      binding: binding({ allowedActions: ["cancel"], actorScope: { mode: "anyone" } }),
    })
    expect(forbidden).toMatchObject({ allowed: false, reason: "action_not_allowed" })

    const noSignal = await authorize({
      event: callbackEvent({ value: "", payload: undefined }),
      binding: binding({ allowedActions: ["cancel"], actorScope: { mode: "anyone" } }),
    })
    expect(noSignal.allowed).toBe(true)
  })

  it("actor scope: initiator allows the initiator and configured operators only", async () => {
    const scoped = binding({
      actorScope: { mode: "initiator", allowedUserIds: ["ou_alice"] },
    })
    expect((await authorize({ binding: scoped })).allowed).toBe(true)

    const bystander = callbackEvent({
      user: { id: "lark:ou_bob", platform: "lark", adapterId: "lk-1", remoteUserId: "ou_bob" },
    })
    expect(await authorize({ binding: scoped, event: bystander })).toMatchObject({
      allowed: false,
      reason: "actor_forbidden",
    })

    const operator = await authorize({
      binding: scoped,
      event: bystander,
      adapterRow: adapterRow({ runOperatorUserIds: ["ou_bob"] }),
    })
    expect(operator.allowed).toBe(true)
  })

  it("legacy wf_approve rows fall back to the payload initiator", async () => {
    const legacy = binding({
      payload: { triggeredFrom: { initiator: { remoteUserId: "ou_carol" } } },
    })
    const denied = await authorize({ binding: legacy })
    expect(denied).toMatchObject({ allowed: false, reason: "actor_forbidden" })
    expect((denied as { auditFields: Record<string, unknown> }).auditFields.legacyActorScope).toBe(
      true
    )

    const carol = await authorize({
      binding: legacy,
      event: callbackEvent({
        user: {
          id: "lark:ou_carol",
          platform: "lark",
          adapterId: "lk-1",
          remoteUserId: "ou_carol",
        },
      }),
    })
    expect(carol.allowed).toBe(true)
  })

  it("legacy rows of other kinds fall back to conversation scope", async () => {
    const legacyTool = binding({ kind: "tool_approve", payload: { decision: "allow" } })
    const sameConversation = await authorize({
      binding: legacyTool,
      event: callbackEvent({ value: "", payload: undefined }),
    })
    expect(sameConversation.allowed).toBe(true)
  })

  it("run_control: the conversation must be bound to the claimed run", async () => {
    await getDb().executionRunBindings.put({
      id: "erb_1",
      runId: "run_1",
      adapterId: "lk-1",
      conversationKey: "lark:lk-1:oc_1",
      status: "active",
      createdAt: T0,
      updatedAt: T0,
    } as never)

    const ok = await authorize({
      binding: undefined,
      kindClass: "run_control",
      runId: "run_1",
      event: callbackEvent({ payload: { runId: "run_1", action: "stop", revision: 1 } }),
    })
    expect(ok.allowed).toBe(true)

    const wrongRun = await authorize({
      binding: undefined,
      kindClass: "run_control",
      runId: "run_FORGED",
      event: callbackEvent({ payload: { runId: "run_FORGED", action: "stop", revision: 1 } }),
    })
    expect(wrongRun).toMatchObject({ allowed: false, reason: "run_conversation_mismatch" })
  })

  it("audit mode reports the deny but the caller may proceed", async () => {
    const decision = await authorize({
      adapterRow: adapterRow({ larkStrictCallbackAuthorization: "audit" }),
      binding: binding({ actorScope: { mode: "initiator", allowedUserIds: ["ou_zed"] } }),
    })
    expect(decision).toMatchObject({ allowed: false, mode: "audit", reason: "actor_forbidden" })
  })

  it("audit fields never contain the raw actor id", async () => {
    const decision = await authorize({
      binding: binding({ actorScope: { mode: "initiator", allowedUserIds: ["ou_zed"] } }),
    })
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) {
      expect(JSON.stringify(decision.auditFields)).not.toContain("ou_alice")
      expect(decision.auditFields.actorHash).toMatch(/^[0-9a-f]{12}$/)
    }
  })

  it("enforce-mode allow on a consume-once kind exposes consume() that marks the row", async () => {
    const row = binding({ actorScope: { mode: "anyone" } })
    await getDb().connectorCallbackBindings.put(row)
    const decision = await authorize({ binding: row })
    expect(decision.allowed).toBe(true)
    if (decision.allowed) {
      expect(decision.consume).toBeDefined()
      await decision.consume!()
      const stored = await getDb().connectorCallbackBindings.get(row.id)
      expect(stored?.consumedAt).toBe(T0 + 1)
    }
  })

  it.each(["enforce", "audit", "off"])(
    "T130 consumes opposite choices on a scheduler skill card atomically in %s mode",
    async (mode) => {
      const adapter = adapterRow({ larkStrictCallbackAuthorization: mode })
      const choices = (["approve", "cancel"] as const).map((action) =>
        binding({
          id: `lk-1:${action}`,
          actionId: action,
          kind: "skill_invoke",
          payload: { skillId: "schedule.update" },
          actorScope: { mode: "initiator", allowedUserIds: ["ou_alice"] },
          allowedActions: [action],
        })
      )
      await getDb().connectorCallbackBindings.bulkPut(choices)
      const decisions = await Promise.all(
        choices.map((row) =>
          authorize({
            event: callbackEvent({ value: row.actionId, payload: { action: row.actionId } }),
            adapterRow: adapter,
            binding: row,
            kindClass: "skill_invoke",
          })
        )
      )
      const attempts = decisions.map((decision) => {
        if (!decision.allowed || !decision.consume) throw new Error("Expected a one-time choice")
        return decision.consume()
      })
      const outcomes = await Promise.allSettled(attempts)
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1)
      expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1)
      const saved = await getDb().connectorCallbackBindings.toArray()
      expect(saved.map((row) => row.consumedAt)).toEqual([T0 + 1, T0 + 1])
    }
  )

  it.each(["audit", "off"])(
    "T130 keeps %s mode for unrelated skills even when the event names a scheduler skill",
    async (mode) => {
      const result = await authorize({
        adapterRow: adapterRow({ larkStrictCallbackAuthorization: mode }),
        event: callbackEvent({ payload: { skillId: "schedule.run_now" } }),
        binding: binding({
          kind: "skill_invoke",
          payload: { skillId: "calendar.create" },
          actorScope: { mode: "anyone" },
        }),
        kindClass: "skill_invoke",
      })
      expect(result).toEqual({ allowed: true, mode })
    }
  )

  it("atomically compare-and-consumes concurrent approval clicks", async () => {
    const row = binding({
      actorScope: { mode: "initiator", allowedUserIds: ["ou_alice"] },
      payload: { sessionId: "session_1", runId: "run_1", action: "approve" },
    })
    const sibling = { ...row, id: "sibling", actionId: "sibling-action" }
    await getDb().connectorCallbackBindings.bulkPut([row, sibling])
    const [first, second] = await Promise.all([
      authorize({ binding: row }),
      authorize({ binding: sibling }),
    ])
    if (!first.allowed || !second.allowed || !first.consume || !second.consume) {
      throw new Error("expected two pre-consumption authorization decisions")
    }
    const results = await Promise.allSettled([first.consume(), second.consume()])
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
  })

  it("persists a recoverable workflow dispatch in the same transaction as approval consumption", async () => {
    const row = binding({ kind: "wf_approve" })
    await getDb().connectorCallbackBindings.put(row)
    const decision = await authorize({ binding: row })
    if (!decision.allowed || !decision.consume) throw new Error("expected authorized approval")
    await decision.consume()
    expect(await getDb().connectorCallbackBindings.get(row.id)).toMatchObject({
      consumedAt: T0 + 1,
      workflowDispatch: { status: "pending", decision: "approve", acceptedAt: T0 + 1 },
    })
  })

  it("audit-mode allow never consumes (shadow mode must not change behavior)", async () => {
    const decision = await authorize({
      adapterRow: adapterRow({ larkStrictCallbackAuthorization: "audit" }),
      binding: binding({ actorScope: { mode: "anyone" } }),
    })
    expect(decision.allowed).toBe(true)
    if (decision.allowed) expect(decision.consume).toBeUndefined()
  })
})

describe("normalizeRequestedAction", () => {
  it("prefers payload.action, lowercases, and maps dismiss to cancel", () => {
    expect(normalizeRequestedAction(callbackEvent())).toBe("approve")
    expect(normalizeRequestedAction(callbackEvent({ payload: undefined, value: "CANCEL" }))).toBe(
      "cancel"
    )
    expect(
      normalizeRequestedAction(
        callbackEvent({ payload: undefined, value: "", actionType: "dismiss" })
      )
    ).toBe("cancel")
    expect(normalizeRequestedAction(callbackEvent({ payload: undefined, value: "" }))).toBe("")
  })
})

describe("notifyCallbackDenied", () => {
  it("enqueues one bilingual notice keyed to the trigger", async () => {
    const enqueue = jest.fn(async (_input: unknown) => ({}) as never)
    await notifyCallbackDenied(callbackEvent(), "lark:lk-1:oc_1:omt_5", "actor_forbidden", {
      enqueue,
    })
    const input = enqueue.mock.calls[0][0] as {
      authorization: unknown
      request: {
        conversationRef: { channelId: string; threadTs?: string }
        metadata: { idempotencyKey: string }
      }
    }
    // ADR-0239: a notice into the conversation the click came from.
    expect(input.authorization).toEqual({
      kind: "system-notice",
      inboundConversationKey: "lark:lk-1:oc_1",
    })
    expect(input.request.metadata.idempotencyKey).toBe("cb-denied:act_1")
    expect(input.request.conversationRef.channelId).toBe("oc_1")
    expect(input.request.conversationRef.threadTs).toBe("omt_5")
  })

  it("explains each terminal reason instead of leaving a dead button", async () => {
    // Only actor_forbidden used to get a notice; the other ten reasons left
    // the clicker with a button that did nothing at all.
    const cases: Array<[Parameters<typeof notifyCallbackDenied>[2], string]> = [
      ["binding_consumed", "only once"],
      ["binding_expired", "expired"],
      ["principal_unbound", "not linked"],
      ["tenant_disabled", "workspace"],
      ["conversation_mismatch", "another conversation"],
    ]
    for (const [reason, needle] of cases) {
      const enqueue = jest.fn(async (_input: unknown) => ({}) as never)
      await notifyCallbackDenied(callbackEvent(), "lark:lk-1:oc_1", reason, { enqueue })
      const input = enqueue.mock.calls[0][0] as {
        request: { segments: Array<{ text: string }> }
      }
      expect(input.request.segments[0].text).toContain(needle)
    }
  })

  it("falls back to the actor notice for an unrecognized reason", async () => {
    const enqueue = jest.fn(async (_input: unknown) => ({}) as never)
    await notifyCallbackDenied(callbackEvent(), "lark:lk-1:oc_1", "not_a_reason" as never, {
      enqueue,
    })
    const input = enqueue.mock.calls[0][0] as { request: { segments: Array<{ text: string }> } }
    expect(input.request.segments[0].text).toContain("not authorized")
  })
})

/**
 * Structural guard over the binding WRITERS, not the reader.
 *
 * `legacyActorScope` exists for rows written before this guard shipped and
 * returns `{mode:"conversation"}` for most kinds — which the guard has already
 * satisfied by the time it runs, i.e. a no-op. That is correct for the old
 * rows it was written for, and wrong for anything new: a high-privilege
 * binding that forgets `actorScope` silently degrades to "anyone who can see
 * the card". This pins every consume-once writer to an explicit scope so the
 * degradation cannot come back by omission.
 */
describe("high-privilege binding writers", () => {
  const CONSUME_ONCE_SOURCES: Array<{ kind: string; file: string }> = [
    { kind: "tool_approve", file: "lib/connectors/hitl/tool-approval.ts" },
    { kind: "skill_invoke", file: "lib/connectors/hitl/skill-confirmation.ts" },
    { kind: "wf_approve", file: "lib/connectors/hitl/workflow-run-approval.ts" },
    { kind: "wf_cancel", file: "lib/connectors/hitl/workflow-run-approval.ts" },
    { kind: "wf_fanout_approve", file: "lib/connectors/hitl/workflow-approval-cards.ts" },
    { kind: "wf_fanout_cancel", file: "lib/connectors/hitl/workflow-approval-cards.ts" },
  ]

  it.each(CONSUME_ONCE_SOURCES)(
    "$kind is recorded with an explicit actorScope",
    async ({ kind, file }) => {
      const fs = await import("node:fs/promises")
      const path = await import("node:path")
      const source = await fs.readFile(path.join(__dirname, "..", "..", file), "utf8")

      // Parse complete argument objects: nested execution snapshots can contain
      // `})` before actorScope, and loop-based writers bind kind dynamically.
      const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
      const bindings: ts.ObjectLiteralExpression[] = []
      const dynamicKind =
        file.endsWith("workflow-run-approval.ts") || file.endsWith("workflow-approval-cards.ts")
      expect(source).toContain(`"${kind}"`)
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          ["recordCallbackBinding", "recordBinding"].includes(node.expression.text)
        ) {
          const argument = node.arguments[0]
          if (argument && ts.isObjectLiteralExpression(argument)) {
            const kindProperty = argument.properties.find(
              (property) => property.name?.getText(ast) === "kind"
            )
            if (
              kindProperty &&
              (dynamicKind ||
                (ts.isPropertyAssignment(kindProperty) &&
                  ts.isStringLiteral(kindProperty.initializer) &&
                  kindProperty.initializer.text === kind))
            )
              bindings.push(argument)
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(ast)
      expect(bindings.length).toBeGreaterThan(0)
      for (const object of bindings)
        expect(
          object.properties.some((property) => property.name?.getText(ast) === "actorScope")
        ).toBe(true)
    }
  )

  it("the guard's consume-once set matches the kinds those writers produce", async () => {
    const fs = await import("node:fs/promises")
    const path = await import("node:path")
    const guard = await fs.readFile(
      path.join(process.cwd(), "lib/connectors/callback-authorization.ts"),
      "utf8"
    )
    for (const { kind } of CONSUME_ONCE_SOURCES) {
      expect(guard).toContain(`"${kind}"`)
    }
  })
})

it("recovers a topic only for the exact persisted run-card receipt", async () => {
  const event = callbackEvent({
    originatingMessageId: "om-card",
    conversationKey: "lark:lk-1:oc-chat",
  })
  await getDb().executionRunBindings.put({
    id: "topic-binding",
    runId: "run-topic",
    adapterId: "lk-1",
    conversationKey: "lark:lk-1:oc-chat:om-root",
    platformMessageId: "om-card",
    status: "active",
    deliveryMode: "native",
    lastProjectedRevision: 1,
    createdAt: 1,
    updatedAt: 1,
  })
  expect(await resolveLarkCallbackConversation(event, "run-topic")).toBe(
    "lark:lk-1:oc-chat:om-root"
  )
  expect(
    await resolveLarkCallbackConversation(
      { ...event, originatingMessageId: "another-card" },
      "run-topic"
    )
  ).toBeUndefined()
  expect(
    await resolveLarkCallbackConversation(
      { ...event, conversationKey: "lark:lk-1:other-chat" },
      "run-topic"
    )
  ).toBeUndefined()
})
it("T130 keeps an unconfirmed manual run notice fixed, bilingual and scoped to the original topic", async () => {
  const enqueue = jest.fn(async () => undefined as never)
  const key = "lark:lk-1:oc-chat:om-root"
  const event = callbackEvent({
    conversationKey: key,
    originatingMessageId: "om-card",
    payload: { error: "private history", taskName: "private task" },
  })
  await notifyRunControlRejected(event, key, "schedule_run_unconfirmed", { enqueue })
  expect(enqueue).toHaveBeenCalledTimes(1)
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      conversationKey: key,
      authorization: { kind: "system-notice", inboundConversationKey: key },
      request: expect.objectContaining({
        conversationRef: expect.objectContaining({
          threadId: "om-root",
          threadRootMessageId: "om-card",
        }),
        segments: [
          {
            type: "text",
            text: "Could not confirm the outcome of this manual run. Check the task history before requesting another run.\n无法确认本次手动执行的结果。请先查看任务历史，再决定是否重新发起。",
          },
        ],
        metadata: { idempotencyKey: "cb-run-rejected:act_1" },
      }),
    })
  )
})

it("anchors a topic denial to the originating message", async () => {
  const enqueue = jest.fn<
    ReturnType<typeof import("@/lib/connectors/delivery-gateway").enqueueGoverned>,
    Parameters<typeof import("@/lib/connectors/delivery-gateway").enqueueGoverned>
  >(async (input) => ({
    id: "job-1",
    adapterId: input.adapterId,
    conversationKey: input.conversationKey,
    request: input.request,
    status: "pending",
    attempts: 0,
    createdAt: 0,
    nextAttemptAt: 0,
    idempotencyKey: "denial-1",
    source: input.source ?? "ai-run",
  }))
  await notifyCallbackDenied(
    callbackEvent({ originatingMessageId: "om-card" }),
    "lark:lk-1:oc-chat:om-root",
    "binding_consumed",
    { enqueue }
  )
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      request: expect.objectContaining({
        conversationRef: expect.objectContaining({
          threadRootMessageId: "om-card",
          threadId: "om-root",
        }),
      }),
    })
  )
})

it("uses the captured QQ target for a denied callback notice", async () => {
  const conversationKey = "qq-official:qq:chat"
  const deliveryTarget = {
    address: {
      platform: "qq-official" as const,
      adapterId: "qq",
      conversationKey,
      scopeKind: "group" as const,
      containerId: "chat",
    },
    conversationRef: {
      platform: "qq-official" as const,
      adapterId: "qq",
      scene: "group",
      sceneId: "chat",
      eventId: "press",
      receivedAt: Date.now(),
    },
    refreshedAt: Date.now(),
  }
  const enqueue = jest.fn(async () => undefined as never)
  await notifyCallbackDenied(
    {
      ...callbackEvent(),
      platform: "qq-official",
      adapterId: "qq",
      conversationKey,
      deliveryTarget,
    },
    conversationKey,
    "actor_forbidden",
    { enqueue }
  )
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      request: expect.objectContaining({
        conversationRef: deliveryTarget.conversationRef,
        deliveryTarget,
      }),
    })
  )
})
