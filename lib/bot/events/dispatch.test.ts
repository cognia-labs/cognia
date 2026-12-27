/** @jest-environment jsdom */

import "fake-indexeddb/auto"

import type {
  PluginBotDef,
  PluginBotTriggerDef,
} from "@cognia/plugin-contract/types/plugin/plugin-bot"

import {
  installBot,
  setBotInstallationPaused,
  updateBotInstallation,
} from "@/lib/db/bot-installations"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { __resetBotsForTesting, registerBot } from "@/lib/plugin/registries/bot-registry"
import { buildBotEventEnvelope } from "./envelope"

import { bindingsForInstalledBot, dispatchBotEvent, resolveBotEventRecipients } from "./dispatch"
import { resolveInstalledBot } from "@/lib/bot/installed-bot"

const NOW = 1_700_000_000_000

const OPENED: PluginBotTriggerDef = {
  id: "opened",
  kind: "event",
  source: "integration",
  types: ["pull_request.opened"],
}

function def(overrides: Partial<PluginBotDef> = {}): PluginBotDef {
  return {
    id: "digest",
    name: "Digest",
    version: "1.0.0",
    executor: "handler",
    triggers: [OPENED],
    ...overrides,
  } as PluginBotDef
}

async function install(
  botId: string,
  definition: PluginBotDef,
  overrides: Record<string, unknown> = {}
) {
  registerBot(botId, { id: `acme:${botId}`, definition, handler: jest.fn() }, { pluginId: "acme" })
  return installBot({
    definitionId: `acme:${botId}`,
    definitionSource: "plugin",
    pinnedVersion: definition.version,
    scope: { kind: "account" },
    now: NOW,
    ...overrides,
  })
}

function envelope(overrides: Record<string, unknown> = {}) {
  const built = buildBotEventEnvelope({
    source: "integration",
    sourceRecordId: "delivery-7",
    type: "pull_request.opened",
    installationId: "placeholder",
    triggerId: "placeholder",
    occurredAt: NOW,
    receivedAt: NOW,
    payload: {},
    resource: { kind: "pull_request", id: "42", scope: "acme/web" },
    ...overrides,
  })
  const { installationId: _i, triggerId: _t, deliveryId: _d, ...routable } = built
  return routable
}

const QUERY = { source: "integration" as const, type: "pull_request.opened" }

beforeEach(async () => {
  __resetDbForTesting()
  __resetBotsForTesting()
  await getDb().botInstallations.clear()
  await getDb().botEventDeliveries.clear()
}, 15_000)

describe("bindingsForInstalledBot", () => {
  it("routes each trigger through its input slot and refuses ambiguous or unbound input", async () => {
    const installation = await install(
      "digest",
      def({
        triggers: [
          { ...OPENED, inputCredentialSlot: "in" },
          { ...OPENED, id: "other", inputCredentialSlot: "other" },
        ],
        requires: {
          credentials: [
            { id: "in", label: "Input" },
            { id: "out", label: "Output" },
            { id: "other", label: "Other" },
          ],
        },
      }),
      {
        credentialBindings: {
          in: { integrationAccountId: "a" },
          out: { integrationAccountId: "b" },
        },
      }
    )
    const resolved = await resolveInstalledBot(installation)
    const bindings = bindingsForInstalledBot(resolved!)
    expect(bindings).toHaveLength(1)
    expect(bindings[0]).toMatchObject({ integrationAccountId: "a", trigger: { id: "opened" } })
    const ambiguous = await install("legacy", def(), {
      credentialBindings: {
        one: { integrationAccountId: "a" },
        two: { integrationAccountId: "b" },
      },
    })
    expect(bindingsForInstalledBot((await resolveInstalledBot(ambiguous))!)).toEqual([])
  })

  it("skips a disarmed trigger rather than letting the router reject it", async () => {
    const installation = await install(
      "digest",
      def({ triggers: [OPENED, { id: "off", kind: "manual", enabledByDefault: false }] })
    )
    const resolved = await resolveInstalledBot(installation)

    // A disarmed trigger must never reach the rejection list, where it would
    // read as a loop guard firing.
    expect(bindingsForInstalledBot(resolved!).map((b) => b.trigger.id)).toEqual(["opened"])
  })

  it("honours an installation override that arms a disarmed trigger", async () => {
    const installation = await install(
      "digest",
      def({ triggers: [{ id: "off", kind: "manual", enabledByDefault: false }] }),
      { triggerOverrides: { off: true } }
    )
    const resolved = await resolveInstalledBot(installation)
    expect(bindingsForInstalledBot(resolved!).map((b) => b.trigger.id)).toEqual(["off"])
  })

  it("carries the installation's bound integration account onto every binding", async () => {
    const installation = await install("digest", def(), {
      credentialBindings: { repo: { integrationAccountId: "acct_a" } },
    })
    const resolved = await resolveInstalledBot(installation)
    expect(bindingsForInstalledBot(resolved!)[0].integrationAccountId).toBe("acct_a")
  })

  it("carries a connector adapter binding", async () => {
    const installation = await install(
      "digest",
      def({ triggers: [{ id: "chat", kind: "interaction" }] }),
      {
        credentialBindings: { chat: { adapterId: "lark_1" } },
      }
    )
    const resolved = await resolveInstalledBot(installation)
    expect(bindingsForInstalledBot(resolved!)[0].adapterId).toBe("lark_1")
  })
})

describe("dispatchBotEvent", () => {
  it("routes both ingress sources for a mixed integration and IM installation", async () => {
    await install("mixed", def({ triggers: [OPENED, { id: "chat", kind: "interaction" }] }), {
      credentialBindings: {
        repo: { integrationAccountId: "github" },
        chat: { adapterId: "slack" },
      },
    })
    expect(
      (
        await dispatchBotEvent({
          envelope: envelope(),
          query: { ...QUERY, integrationAccountId: "github" },
        })
      ).enqueued
    ).toHaveLength(1)
    expect(
      (
        await dispatchBotEvent({
          envelope: envelope({ source: "connector", sourceRecordId: "chat", type: "message" }),
          query: { source: "connector", type: "message", adapterId: "slack" },
        })
      ).enqueued
    ).toHaveLength(1)
    expect(
      (
        await dispatchBotEvent({
          envelope: envelope({ sourceRecordId: "wrong" }),
          query: { ...QUERY, integrationAccountId: "other" },
        })
      ).enqueued
    ).toHaveLength(0)
  })

  it("persists latest policy through routing and keeps only the newest resource event runnable", async () => {
    await install(
      "latest",
      def({ triggers: [{ ...OPENED, debounceMs: 5000, coalesce: "latest" }] })
    )
    await dispatchBotEvent({
      envelope: envelope({ sourceRecordId: "old" }),
      query: QUERY,
      now: NOW,
    })
    const latest = await dispatchBotEvent({
      envelope: envelope({ sourceRecordId: "new" }),
      query: QUERY,
      now: NOW + 1,
    })
    const rows = await getDb().botEventDeliveries.toArray()
    expect(rows.filter((row) => row.status === "pending").map((row) => row.id)).toEqual([
      latest.enqueued[0].id,
    ])
    expect(rows.find((row) => row.status === "dismissed")).toBeDefined()
  })

  it("delivers once to each matching trigger and redelivers neither", async () => {
    await install("multi", def({ triggers: [OPENED, { ...OPENED, id: "also-opened" }] }))
    const first = await dispatchBotEvent({ envelope: envelope(), query: QUERY, now: NOW })
    expect(first.enqueued.map((row) => row.triggerId)).toEqual(["opened", "also-opened"])
    expect(new Set(first.enqueued.map((row) => row.id)).size).toBe(2)
    const retry = await dispatchBotEvent({ envelope: envelope(), query: QUERY, now: NOW + 1 })
    expect(retry.enqueued.map((row) => row.id)).toEqual(first.enqueued.map((row) => row.id))
    expect(await getDb().botEventDeliveries.count()).toBe(2)
  })

  it("enqueues one delivery per matching installation", async () => {
    await install("a", def({ id: "a" }))
    await install("b", def({ id: "b" }))

    const result = await dispatchBotEvent({ envelope: envelope(), query: QUERY, now: NOW })

    expect(result.enqueued).toHaveLength(2)
    expect(await getDb().botEventDeliveries.count()).toBe(2)
  })

  it("is idempotent for the same source event", async () => {
    await install("a", def({ id: "a" }))

    await dispatchBotEvent({ envelope: envelope(), query: QUERY, now: NOW })
    await dispatchBotEvent({ envelope: envelope(), query: QUERY, now: NOW + 1 })

    // A redelivered webhook is the same event, so the second pass must find
    // the row rather than write another.
    expect(await getDb().botEventDeliveries.count()).toBe(1)
  })

  it("skips an installation that is not enabled", async () => {
    const installation = await install("a", def({ id: "a" }))
    await updateBotInstallation(installation.id, { status: "disabled" })

    const result = await dispatchBotEvent({ envelope: envelope(), query: QUERY, now: NOW })
    expect(result.enqueued).toEqual([])
  })

  it("reports an installation whose plugin is gone", async () => {
    const installation = await install("a", def({ id: "a" }))
    __resetBotsForTesting()

    const result = await dispatchBotEvent({ envelope: envelope(), query: QUERY, now: NOW })
    expect(result.unresolved).toEqual([installation.id])
    // Its plugin may still register (a cold start): the caller retries it.
    expect(result.retryable).toEqual([installation.id])
    expect(result.enqueued).toEqual([])
  })

  it("routes a retry only to the named installations", async () => {
    const first = await install("a", def({ id: "a" }))
    const second = await install("b", def({ id: "b" }))

    const result = await dispatchBotEvent({
      envelope: envelope(),
      query: QUERY,
      installationIds: [second.id],
      now: NOW,
    })
    expect(result.enqueued.map((row) => row.installationId)).toEqual([second.id])
    expect(result.unresolved).not.toContain(first.id)
  })

  it("skips installations created after the event when the caller bounds it", async () => {
    await install("a", def({ id: "a" }), { now: NOW + 1 })

    const result = await dispatchBotEvent({
      envelope: envelope(),
      query: QUERY,
      installedBefore: NOW,
      now: NOW,
    })
    expect(result.enqueued).toEqual([])
    expect(result.unresolved).toEqual([])
  })

  it("reports a loop-guard refusal", async () => {
    const installation = await install("a", def({ id: "a" }))

    const result = await dispatchBotEvent({
      envelope: envelope({
        provenance: { selfProduced: true, depth: 1, producedByInstallationId: installation.id },
      }),
      query: QUERY,
      now: NOW,
    })

    expect(result.enqueued).toEqual([])
    expect(result.rejected).toEqual([
      { installationId: installation.id, triggerId: "opened", reason: "self_produced" },
    ])
  })

  it("applies an organisation ceiling to every installation", async () => {
    const installation = await install("a", def({ id: "a", policy: { allowSelfTriggering: true } }))

    const result = await dispatchBotEvent({
      envelope: envelope({
        provenance: { selfProduced: true, depth: 1, producedByInstallationId: installation.id },
      }),
      query: QUERY,
      now: NOW,
      organizationPolicy: { allowSelfTriggering: false },
    })

    // The definition asked, the organisation refused, and the outer layer wins.
    expect(result.rejected[0].reason).toBe("self_produced")
  })

  it("carries the trigger's debounce onto the enqueued row", async () => {
    await install("a", def({ id: "a", triggers: [{ ...OPENED, debounceMs: 5_000 }] }))

    const [row] = (await dispatchBotEvent({ envelope: envelope(), query: QUERY, now: NOW }))
      .enqueued
    expect(row.nextAttemptAt).toBe(NOW + 5_000)
    expect(row.notBefore).toBe(NOW + 5_000)
  })

  it("snapshots the trigger's retry policy onto the enqueued row", async () => {
    await install(
      "a",
      def({ id: "a", triggers: [{ ...OPENED, retry: { maxAttempts: 2, baseDelayMs: 5_000 } }] })
    )

    const [row] = (await dispatchBotEvent({ envelope: envelope(), query: QUERY, now: NOW }))
      .enqueued
    expect(row.retry).toEqual({ maxAttempts: 2, baseDelayMs: 5_000 })

    const stored = await getDb().botEventDeliveries.get(row.id)
    expect(stored?.retry).toEqual({ maxAttempts: 2, baseDelayMs: 5_000 })
  })

  it("leaves the row without a retry snapshot when the trigger declares none", async () => {
    await install("a", def({ id: "a" }))

    const [row] = (await dispatchBotEvent({ envelope: envelope(), query: QUERY, now: NOW }))
      .enqueued
    expect("retry" in row).toBe(false)
  })

  it("carries the interpolated concurrency key onto the enqueued row", async () => {
    const installation = await install(
      "a",
      def({ id: "a", triggers: [{ ...OPENED, concurrencyKey: "{{resource.id}}" }] })
    )

    const [row] = (await dispatchBotEvent({ envelope: envelope(), query: QUERY, now: NOW }))
      .enqueued
    expect(row.concurrencyKey).toBe(`${installation.id}::42`)
  })

  it("gives a workspace Bot only the events of its workspace", async () => {
    await install("everywhere", def({ id: "everywhere" }), { id: "everywhere" })
    await install("a", def({ id: "a" }), {
      id: "a",
      scope: { kind: "workspace", workspaceId: "ws_1" },
    })
    await install("b", def({ id: "b" }), {
      id: "b",
      scope: { kind: "project", projectId: "ws_2" },
    })
    const reached = async (workspaceId: string | null | undefined, record: string) =>
      (
        await dispatchBotEvent({
          envelope: envelope({ sourceRecordId: record }),
          query: QUERY,
          workspaceId,
          now: NOW,
        })
      ).enqueued
        .map((row) => row.installationId)
        .sort()

    expect(await reached("ws_1", "one")).toEqual(["a", "everywhere"])
    expect(await reached("ws_2", "two")).toEqual(["b", "everywhere"])
    // Belongs to a workspace nobody could name: not to either of these.
    expect(await reached(null, "unknown")).toEqual(["everywhere"])
    // A source without workspaces reaches them all.
    expect(await reached(undefined, "webhook")).toEqual(["a", "b", "everywhere"])
  })
})

describe("resolveBotEventRecipients", () => {
  const account = { credentialBindings: { repo: { integrationAccountId: "acct_a" } } }
  const query = { ...QUERY, integrationAccountId: "acct_a" }
  const requires = { credentials: [{ id: "repo", label: "Repository" }] }

  it("names every installation with the first reason it does not get the event", async () => {
    const add = async (id: string, definition: Partial<PluginBotDef>, overrides = {}) =>
      install(id, def({ id, ...definition }), { id, ...account, ...overrides })
    await add("gets-it", {})
    await add("disabled", {})
    await updateBotInstallation("disabled", { status: "disabled" })
    await add("paused", {})
    await setBotInstallationPaused("paused", true)
    await add("mirrored", {})
    await getDb().botInstallations.update("mirrored", { syncedFromHost: true })
    await add("elsewhere", {}, { scope: { kind: "workspace", workspaceId: "ws_2" } })
    await add("later", {}, { now: NOW + 1 })
    await add("deaf", { triggers: [{ id: "run", kind: "manual" }] })
    await add("off", { triggers: [{ ...OPENED, enabledByDefault: false }] })
    await add(
      "unbound",
      { requires: { credentials: [{ id: "repo", label: "Repository", optional: true }] } },
      { credentialBindings: {} }
    )
    await add(
      "wrong-kind",
      { requires, triggers: [{ ...OPENED, inputCredentialSlot: "repo" }] },
      { credentialBindings: { repo: { adapterId: "adp_1" } } }
    )
    await add("other-account", {}, { credentialBindings: { repo: { integrationAccountId: "b" } } })
    await add("picky", { triggers: [{ ...OPENED, conditions: { repositories: ["acme/api"] } }] })

    const result = await resolveBotEventRecipients({
      envelope: envelope(),
      query,
      workspaceId: "ws_1",
      installedBefore: NOW,
      now: NOW,
    })

    expect(
      Object.fromEntries(result.recipients.map((r) => [r.installationId, [r.triggerId, r.reason]]))
    ).toEqual({
      "gets-it": ["opened", undefined],
      disabled: [undefined, "disabled"],
      paused: [undefined, "paused"],
      mirrored: [undefined, "runs_elsewhere"],
      elsewhere: [undefined, "other_workspace"],
      later: [undefined, "installed_later"],
      deaf: [undefined, "not_listening"],
      off: ["opened", "disarmed"],
      unbound: ["opened", "input:unbound"],
      "wrong-kind": ["opened", "input:wrong_kind"],
      "other-account": ["opened", "other_account"],
      picky: ["opened", "condition:repository"],
    })
    expect(result.deliveries.map((delivery) => delivery.installationId)).toEqual(["gets-it"])
    expect(await getDb().botEventDeliveries.count()).toBe(0)
  })

  it("is what dispatch enqueues, trigger by trigger", async () => {
    await install("a", def({ id: "a", triggers: [OPENED, { ...OPENED, id: "also" }] }), account)
    await install("b", def({ id: "b" }), account)
    const input = { envelope: envelope(), query, now: NOW }

    const { recipients } = await resolveBotEventRecipients(input)
    const { enqueued } = await dispatchBotEvent(input)

    const key = (r: { installationId: string; triggerId?: string }) =>
      `${r.installationId}/${r.triggerId}`
    expect(
      recipients
        .filter((r) => !r.reason)
        .map(key)
        .sort()
    ).toEqual(enqueued.map(key).sort())
    expect(enqueued).toHaveLength(3)
  })

  it("owes the event only to a Bot that would take it once its handler registers", async () => {
    const waiting = async (id: string, triggers: PluginBotTriggerDef[], overrides = {}) => {
      await install(id, def({ id, triggers }), { id, ...account, ...overrides })
      registerBot(id, { id: `acme:${id}`, definition: def({ id, triggers }) }, { pluginId: "acme" })
    }
    await waiting("wants-it", [OPENED])
    await waiting("deaf", [{ id: "run", kind: "manual" }])
    await waiting("elsewhere", [OPENED], { scope: { kind: "workspace", workspaceId: "ws_2" } })

    const result = await resolveBotEventRecipients({
      envelope: envelope(),
      query,
      workspaceId: "ws_1",
      now: NOW,
    })

    expect(result.recipients).toContainEqual({
      installationId: "wants-it",
      triggerId: "opened",
      reason: "not_ready",
    })
    expect(result.retryable).toEqual(["wants-it"])
    expect(result.deliveries).toEqual([])
  })

  it("says when the conversation is paused or its messages were cancelled", async () => {
    await install("a", def({ id: "a", triggers: [{ id: "ask", kind: "interaction" }] }))
    const input = {
      envelope: envelope({
        source: "connector",
        type: "connector.inbound",
        binding: { adapterId: "adp_1", conversationKey: "slack:adp_1:C1" },
      }),
      query: { source: "connector" as const, type: "connector.inbound", adapterId: "adp_1" },
      now: NOW,
    }
    const override = {
      id: "o1",
      sessionId: "s1",
      conversationKey: "slack:adp_1:C1",
      createdAt: NOW,
      updatedAt: NOW,
    }
    await getDb().conversationOverrides.put({ ...override, automationPaused: true })
    expect((await resolveBotEventRecipients(input)).recipients[0].reason).toBe(
      "conversation_paused"
    )
    // The message is kept for when the conversation resumes.
    expect(await dispatchBotEvent(input)).toMatchObject({ enqueued: [], deferred: true })

    await getDb().conversationOverrides.put({ ...override, automationCancelledBefore: NOW })
    expect((await resolveBotEventRecipients(input)).recipients[0].reason).toBe(
      "conversation_cancelled"
    )
    const cancelled = await dispatchBotEvent(input)
    expect(cancelled.enqueued).toEqual([])
    expect(cancelled.deferred).toBeUndefined()
  })
})
