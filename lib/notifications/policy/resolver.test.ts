/**
 * Tests for lib/notifications/policy/resolver.ts — the DB→planner bridge.
 * Covers input gathering (enabled subscriptions, referenced targets, open
 * incidents, prior intents), the decision it returns, and the commit-time
 * route revalidation (a moved target/subscription version refuses the send).
 */

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createExecutionRun, createExecutionRunBinding } from "@/lib/db/execution-runs"
import { upsertNotificationTarget } from "@/lib/db/notification-targets"
import { upsertNotificationSubscription } from "@/lib/db/notification-subscriptions"
import { resolveNotificationPlan, resolveOriginConversationKeys } from "./resolver"
import type { NotificationPolicyContext } from "@cognia/plugin-contract/types/notifications/decision"
import type { NotificationScope } from "@cognia/plugin-contract/types/notifications/scope"
import { scopeKeyOf } from "@cognia/plugin-contract/types/notifications/scope"
import type { PlannerFact } from "./planner"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => await dbFixture.restore())
afterAll(async () => await dbFixture.dispose())

const scope: NotificationScope = { namespaceId: "ns", accountId: "a", authorityHostId: "h" }
const SCOPE_KEY = scopeKeyOf(scope) // the stored scopeKey the subscription rows index on

const policy: NotificationPolicyContext = {
  policyVersion: 1,
  timezone: "UTC",
  quietHoursEnabled: false,
  quietHoursStart: "22:00",
  quietHoursEnd: "07:00",
  quietHoursAllowCritical: false,
  osThreshold: "info",
  pushThreshold: "info",
}

function fact(over: Partial<PlannerFact> = {}): PlannerFact {
  return {
    factKey: "fact-1",
    category: "run.terminal",
    purpose: "terminal-state",
    level: "info",
    source: "execution",
    ...over,
  }
}

async function connectorTarget() {
  return upsertNotificationTarget({
    scope,
    label: "conn",
    address: {
      kind: "connector",
      adapterId: "feishu",
      deliveryTarget: { conversationRef: "c1", address: { conversationKey: "ck" } } as never,
      conversationKey: "ck",
    },
    enabled: true,
    consent: { mode: "proactive", grantRef: "g", grantedBy: "a", grantedAt: 0 },
    disclosureProfileId: "public",
    locale: "en",
    timezone: "UTC",
  })
}

async function scopeSubscription(targetIds: string[]) {
  return upsertNotificationSubscription({
    scope,
    principalId: "a",
    binding: { kind: "scope" },
    targetIds,
    maxDisclosureProfileId: "public",
    minLevel: "info",
    enabled: true,
    createdBy: "a",
  })
}

describe("resolveNotificationPlan", () => {
  it("routes a fact to a scope-bound subscription's target", async () => {
    const t = await connectorTarget()
    await scopeSubscription([t.id])
    const decision = await resolveNotificationPlan({
      fact: fact(),
      scopeKey: SCOPE_KEY,
      policy,
      now: Date.now(),
    })
    expect(decision.outcome).toBe("notified")
    expect(decision.routes.some((r) => r.kind === "notified" && r.targetId === t.id)).toBe(true)
  })

  it("returns route-missing when no subscription binds the fact", async () => {
    const decision = await resolveNotificationPlan({
      fact: fact(),
      scopeKey: SCOPE_KEY,
      policy,
      now: Date.now(),
    })
    expect(decision.routes.every((r) => r.kind !== "notified")).toBe(true)
  })

  it("excludes disabled subscriptions from the plan", async () => {
    const t = await connectorTarget()
    await upsertNotificationSubscription({
      scope,
      principalId: "a",
      binding: { kind: "scope" },
      targetIds: [t.id],
      maxDisclosureProfileId: "public",
      minLevel: "info",
      enabled: false, // disabled → not gathered
      createdBy: "a",
    })
    const decision = await resolveNotificationPlan({
      fact: fact(),
      scopeKey: SCOPE_KEY,
      policy,
      now: Date.now(),
    })
    expect(decision.routes.every((r) => r.kind !== "notified")).toBe(true)
  })

  it("honors pre-resolved target overrides (batch callers)", async () => {
    const t = await connectorTarget()
    await scopeSubscription([t.id])
    const overrides = new Map([[t.id, t]])
    const decision = await resolveNotificationPlan({
      fact: fact(),
      scopeKey: SCOPE_KEY,
      policy,
      targetOverrides: overrides,
      now: Date.now(),
    })
    expect(decision.outcome).toBe("notified")
  })
  it("matches an account-scoped subscription when resolving a workspace-scoped fact (A03)", async () => {
    const t = await connectorTarget()
    await scopeSubscription([t.id])
    const wsScopeKey = scopeKeyOf({ ...scope, workspaceId: "ws-42" })
    const decision = await resolveNotificationPlan({
      fact: fact(),
      scopeKey: wsScopeKey,
      policy,
      now: Date.now(),
    })
    expect(decision.outcome).toBe("notified")
  })
})

describe("resolveOriginConversationKeys", () => {
  it("collects inbound conversation keys bound to a run (N09)", async () => {
    await createExecutionRun({
      id: "r-origin",
      kind: "agent-turn",
      sourceId: "s",
      title: "Chat",
      status: "waiting",
      currentRevision: 0,
      startedAt: 0,
      updatedAt: 0,
    })
    await createExecutionRunBinding({
      id: "b-origin",
      runId: "r-origin",
      platform: "feishu",
      adapterId: "feishu",
      conversationKey: "ck-origin-1",
      createdAt: 0,
      updatedAt: 0,
    } as never)
    await createExecutionRunBinding({
      id: "b-left",
      runId: "r-origin",
      platform: "slack",
      adapterId: "slack",
      conversationKey: "ck-left",
      status: "disabled",
      createdAt: 0,
      updatedAt: 1,
    } as never)
    const keys = await resolveOriginConversationKeys("r-origin")
    // The channel the run moved away from is no origin any more.
    expect(keys).toEqual(["ck-origin-1"])
  })
})
