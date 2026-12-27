/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { getBot, registerBot, __resetBotsForTesting } from "@/lib/plugin/registries/bot-registry"
import {
  registerIntegrationDefinitions,
  __resetIntegrationRegistryForTesting,
} from "@/lib/integrations/registry"
import { __setBotWriteRouteDepsForTests } from "./route"
import { mutateBotInstallationOnHost, readBotConsoleOnHost } from "./lifecycle-host"
import { defaultsFromConfigSchema, resolveBotConfig } from "@/lib/bot/config/resolve-effective"

jest.mock("@/lib/bot/runtime/live-runs", () => {
  const actual = jest.requireActual("@/lib/bot/runtime/live-runs")
  return { ...actual, cancelLiveBotInstallation: jest.fn(actual.cancelLiveBotInstallation) }
})

let restore: () => void
const operationId = "123e4567-e89b-42d3-a456-426614174000"
const input = {
  operation: "install",
  operationId,
  definitionId: "bot:monitor",
  version: "1.0.0",
  scope: { kind: "account" },
}
const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  __resetBotsForTesting()
  __resetIntegrationRegistryForTesting()
  restore = __setBotWriteRouteDepsForTests({
    isRemoteHostActive: () => false,
    hasLocalDatabase: () => true,
  })
  registerBot(
    "monitor",
    {
      id: "bot:monitor",
      handler: async () => ({}),
      definition: {
        id: "monitor",
        name: "Monitor",
        version: "1.0.0",
        executor: "handler",
        triggers: [{ id: "manual", kind: "manual" }],
        requires: {
          credentials: [{ id: "github", label: "GitHub", integration: "github", strategy: "pat" }],
        },
        configSchema: {
          type: "object",
          properties: { repository: { type: "string", default: "NJUPT-SAST/sast-approval-next" } },
          required: ["repository"],
          additionalProperties: false,
        },
      },
    },
    { pluginId: "bot" }
  )
})
afterEach(() => restore())

it("pins the original install intent across enabled changes and subsequent edits", async () => {
  const installed = await mutateBotInstallationOnHost({ ...input, enabled: true })
  await expect(mutateBotInstallationOnHost({ ...input, enabled: false })).rejects.toThrow(
    /already belongs/
  )
  await getDb().botInstallations.update(installed.id, { paused: true })
  await expect(mutateBotInstallationOnHost({ ...input, enabled: true })).resolves.toMatchObject({
    id: installed.id,
  })
})

it("reads a succeeded install's receipt back after the plugin upgraded (B27)", async () => {
  const installed = await mutateBotInstallationOnHost(input)
  registerBot(
    "monitor",
    {
      id: "bot:monitor",
      handler: async () => ({}),
      definition: {
        id: "monitor",
        name: "Monitor",
        version: "2.0.0",
        executor: "handler",
        triggers: [{ id: "manual", kind: "manual" }],
        configSchema: {
          type: "object",
          properties: { repository: { type: "string", default: "acme/other" } },
          additionalProperties: false,
        },
      },
    },
    { pluginId: "bot" }
  )
  // The same request, replayed: the receipt, not "the catalog changed".
  await expect(mutateBotInstallationOnHost(input)).resolves.toMatchObject({ id: installed.id })
  // The same operation id with a different request is still a conflict.
  await expect(mutateBotInstallationOnHost({ ...input, paused: true })).rejects.toThrow(
    /already belongs/
  )
  // A NEW install against the upgraded catalog is still checked against it.
  await expect(
    mutateBotInstallationOnHost({ ...input, operationId: "123e4567-e89b-42d3-a456-426614174009" })
  ).rejects.toThrow(/missing or changed/)
})

it("refuses an operation id whose row carries no request fingerprint", async () => {
  const installed = await mutateBotInstallationOnHost(input)
  await getDb().botInstallations.update(installed.id, { installOperationFingerprint: undefined })
  await expect(mutateBotInstallationOnHost(input)).rejects.toThrow(/already belongs/)
})

it("requires an explicit valid host grant and preserves unrelated installation ceilings", async () => {
  const installed = await mutateBotInstallationOnHost(input)
  await getDb().botInstallations.update(installed.id, {
    status: "enabled",
    credentialBindings: { github: { integrationAccountId: "fixture-account" } },
    policyGrant: { maxConcurrentRuns: 1, maxRunDurationMs: 60_000 },
  })
  const runtime = await import("@/lib/bot/runtime/live-runs")
  const cancel = jest.mocked(runtime.cancelLiveBotInstallation)
  cancel.mockClear()
  const update = { operation: "config", operationId, installationId: installed.id, config: {} }
  await mutateBotInstallationOnHost(update)
  expect((await getDb().botInstallations.get(installed.id))?.policyGrant).toEqual({
    maxConcurrentRuns: 1,
    maxRunDurationMs: 60_000,
  })
  const grant = {
    maxAuthority: "bypassPermissions",
    maxAutonomy: "autopilot",
    requireApprovalForWrites: false,
  }
  await mutateBotInstallationOnHost({ ...update, policyGrant: grant })
  expect((await getDb().botInstallations.get(installed.id))?.status).toBe("enabled")
  expect(cancel).not.toHaveBeenCalled()
  expect((await getDb().botInstallations.get(installed.id))?.policyGrant).toEqual({
    ...grant,
    maxConcurrentRuns: 1,
    maxRunDurationMs: 60_000,
  })
  await expect(
    mutateBotInstallationOnHost({ ...update, policyGrant: { ...grant, maxConcurrentRuns: 99 } })
  ).rejects.toThrow()
  await expect(
    mutateBotInstallationOnHost({ ...update, policyGrant: { ...grant, maxAuthority: "anything" } })
  ).rejects.toThrow()
  const consoleResult = await readBotConsoleOnHost({ view: "installations" })
  expect(consoleResult).toMatchObject({ rows: [{ policyGrant: grant }] })
  await mutateBotInstallationOnHost({
    ...update,
    policyGrant: {
      maxAuthority: "acceptEdits",
      maxAutonomy: "confirm",
      requireApprovalForWrites: true,
    },
  })
  expect(cancel).toHaveBeenCalledWith(installed.id)
  for (const narrowed of [
    { ...grant, maxAutonomy: "confirm" },
    { ...grant, requireApprovalForWrites: true },
  ]) {
    await mutateBotInstallationOnHost({ ...update, policyGrant: grant })
    cancel.mockClear()
    await mutateBotInstallationOnHost({ ...update, policyGrant: narrowed })
    expect(cancel).toHaveBeenCalledWith(installed.id)
  }
})

it("installs the host catalog default once and remains needs_setup without credentials", async () => {
  const first = await mutateBotInstallationOnHost(input)
  expect(first).toMatchObject({
    id: `boti_${operationId}`,
    status: "needs_setup",
    credentialBindings: {},
    config: {},
  })
  expect(await mutateBotInstallationOnHost(input)).toEqual(first)
  expect(await getDb().botInstallations.count()).toBe(1)
  // Stored as sent, as a local install stores it (B13). The default stays the
  // definition's layer, which a run (and the form) resolves on top.
  const stored = await getDb().botInstallations.get(first.id)
  expect(stored?.config).toEqual({})
  expect(
    resolveBotConfig({
      installation: stored?.config,
      definitionDefaults: defaultsFromConfigSchema(getBot("bot:monitor")?.definition.configSchema),
    }).values.repository
  ).toBe("NJUPT-SAST/sast-approval-next")
  await expect(
    mutateBotInstallationOnHost({ ...input, config: { repository: "other/repo" } })
  ).rejects.toThrow("another definition")
  // The same operation id asking for another version is another request.
  await expect(mutateBotInstallationOnHost({ ...input, version: "2" })).rejects.toThrow(
    "another definition"
  )
  // A new install naming a version the catalog does not offer is refused by it.
  await expect(
    mutateBotInstallationOnHost({
      ...input,
      operationId: "123e4567-e89b-42d3-a456-426614174002",
      version: "2",
    })
  ).rejects.toThrow("changed")
  await expect(mutateBotInstallationOnHost({ ...input, slots: [] })).rejects.toThrow()
})
it("receives a whole installation in one operation: switched off, triggers and grant included", async () => {
  // The ADR-0224 migration moves a Bot with one idempotent install instead of
  // install → config → bind → enable, any of which could stop halfway.
  const grouped = {
    ...input,
    enabled: false,
    triggerOverrides: { manual: false },
    policyGrant: {
      maxAuthority: "acceptEdits",
      maxAutonomy: "confirm",
      requireApprovalForWrites: true,
    },
  }
  const first = await mutateBotInstallationOnHost(grouped)
  expect(first).toMatchObject({ status: "disabled", triggerOverrides: { manual: false } })
  const row = await getDb().botInstallations.get(first.id)
  expect(row).toMatchObject({
    status: "disabled",
    triggerOverrides: { manual: false },
    policyGrant: grouped.policyGrant,
  })
  // A replay answers the same row; a different setup under the same operation
  // is a conflict, not a silent overwrite.
  expect(await mutateBotInstallationOnHost(grouped)).toEqual(first)
  await expect(
    mutateBotInstallationOnHost({ ...grouped, triggerOverrides: { manual: true } })
  ).rejects.toThrow("another definition")
  await expect(mutateBotInstallationOnHost({ ...grouped, policyGrant: undefined })).rejects.toThrow(
    "another definition"
  )
})

it("returns host form values but never auth session handles or runtime functions", async () => {
  const installed = await mutateBotInstallationOnHost(input)
  await getDb().botInstallations.update(installed.id, {
    credentialBindings: { github: { integrationAccountId: "account", authSessionId: "SECRET" } },
  })
  const result = await readBotConsoleOnHost({ view: "installations" })
  expect(result).toMatchObject({
    rows: [
      {
        config: {},
        credentials: [{ integrationAccountId: "account" }],
      },
    ],
  })
  expect(JSON.stringify(result)).not.toContain("SECRET")
  expect(JSON.stringify(await readBotConsoleOnHost({ view: "catalog" }))).not.toContain(
    '"handler":'
  )
})
it("validates config and credential slot/account/strategy before using existing lifecycle writes", async () => {
  const installed = await mutateBotInstallationOnHost(input)
  const next = { operationId, installationId: installed.id }
  await expect(
    mutateBotInstallationOnHost({ ...next, operation: "config", config: { repository: 4 } })
  ).rejects.toThrow("configuration")
  await mutateBotInstallationOnHost({
    ...next,
    operation: "config",
    config: { repository: "owner/repo" },
  })
  await expect(
    mutateBotInstallationOnHost({
      ...next,
      operation: "bind",
      slotId: "other",
      binding: { integrationAccountId: "account" },
    })
  ).rejects.toThrow("declared")
  await expect(
    mutateBotInstallationOnHost({
      ...next,
      operation: "bind",
      slotId: "github",
      binding: { authSessionId: "secret" },
    })
  ).rejects.toThrow()
  await getDb().integrationAccounts.put({
    id: "account",
    pluginId: "github-delivery",
    integrationId: "github",
    providerId: "github-pat",
    authSessionId: "SECRET",
    remoteAccountId: "owner",
    label: "GitHub",
    enabled: true,
    health: "healthy",
    createdAt: "1",
    updatedAt: "1",
  })
  registerIntegrationDefinitions({
    pluginId: "github-delivery",
    definitions: [
      {
        id: "github",
        label: "GitHub",
        authStrategies: [
          { id: "pat", label: "PAT", providerId: "github-pat", type: "personal-access-token" },
        ],
        resourceKinds: [],
        eventTypes: [],
        actions: [],
      },
    ],
    handlers: {},
  })
  expect(
    await mutateBotInstallationOnHost({
      ...next,
      operation: "bind",
      slotId: "github",
      binding: { integrationAccountId: "account" },
    })
  ).toMatchObject({ status: "enabled", credentialBindings: {} })
  expect(JSON.stringify(await readBotConsoleOnHost({ view: "credentials" }))).not.toContain(
    "SECRET"
  )
  expect(
    await mutateBotInstallationOnHost({ ...next, operation: "set_enabled", enabled: false })
  ).toMatchObject({ status: "disabled" })
  await mutateBotInstallationOnHost({ ...next, operation: "uninstall" })
  expect(await mutateBotInstallationOnHost({ ...next, operation: "uninstall" })).toMatchObject({
    removed: true,
  })
})

it("refuses a workspace scope that exists only on the requesting client", async () => {
  await expect(
    mutateBotInstallationOnHost({
      ...input,
      scope: { kind: "workspace", workspaceId: "client-project" },
    })
  ).rejects.toThrow("scope does not exist")
})

it("rejects invalid initial bindings, incomplete scope, and missing host-owned installations", async () => {
  await expect(mutateBotInstallationOnHost({ ...input, definitionId: "missing" })).rejects.toThrow(
    "missing or changed"
  )
  await expect(
    mutateBotInstallationOnHost({ ...input, scope: { kind: "project" } })
  ).rejects.toThrow("incomplete")
  await expect(
    mutateBotInstallationOnHost({
      ...input,
      credentialBindings: { github: { integrationAccountId: "missing-account" } },
    })
  ).rejects.toThrow("account does not match")
  expect(await getDb().botInstallations.count()).toBe(0)
  await expect(
    mutateBotInstallationOnHost({
      operationId,
      operation: "set_enabled",
      installationId: "missing",
      enabled: true,
    })
  ).rejects.toThrow("not owned")
})
it("clears an approved slot without promoting setup and rejects adapters and strategies that do not match", async () => {
  const installed = await mutateBotInstallationOnHost(input)
  const next = { operationId, installationId: installed.id, operation: "bind", slotId: "github" }
  expect(await mutateBotInstallationOnHost({ ...next, binding: null })).toMatchObject({
    status: "needs_setup",
  })
  await expect(
    mutateBotInstallationOnHost({ ...next, binding: { adapterId: "missing-adapter" } })
  ).rejects.toThrow("adapter does not match")
  await getDb().integrationAccounts.put({
    id: "account",
    pluginId: "github-delivery",
    integrationId: "github",
    providerId: "different-strategy",
    authSessionId: "SECRET",
    remoteAccountId: "owner",
    label: "GitHub",
    enabled: true,
    health: "healthy",
    createdAt: "1",
    updatedAt: "1",
  })
  registerIntegrationDefinitions({
    pluginId: "github-delivery",
    definitions: [
      {
        id: "github",
        label: "GitHub",
        authStrategies: [
          { id: "pat", label: "PAT", providerId: "github-pat", type: "personal-access-token" },
        ],
        resourceKinds: [],
        eventTypes: [],
        actions: [],
      },
    ],
    handlers: {},
  })
  await expect(
    mutateBotInstallationOnHost({ ...next, binding: { integrationAccountId: "account" } })
  ).rejects.toThrow("strategy does not match")
  __resetBotsForTesting()
  await expect(
    mutateBotInstallationOnHost({
      operationId,
      operation: "config",
      installationId: installed.id,
      config: {},
    })
  ).rejects.toThrow("definition is missing")
})
it("refuses a mutation in a companion process even if it holds installation mirrors", async () => {
  const release = __setBotWriteRouteDepsForTests({ isRemoteHostActive: () => true })
  try {
    await expect(mutateBotInstallationOnHost(input)).rejects.toThrow("owning host")
  } finally {
    release()
  }
})

describe("lifecycle hooks on the host path", () => {
  const registerLifecycleBot = (lifecycle: Record<string, jest.Mock>) =>
    registerBot(
      "lc",
      {
        id: "bot:lc",
        handler: async () => ({}),
        definition: {
          id: "lc",
          name: "Lifecycle",
          version: "1.0.0",
          executor: "handler",
          triggers: [{ id: "manual", kind: "manual" }],
        },
        lifecycle,
      },
      { pluginId: "bot" }
    )

  it("runs onInstall exactly once even when the mutation is replayed", async () => {
    const onInstall = jest.fn()
    registerLifecycleBot({ onInstall })
    const install = {
      operation: "install",
      operationId,
      definitionId: "bot:lc",
      version: "1.0.0",
      scope: { kind: "account" },
    }
    const first = await mutateBotInstallationOnHost(install)
    // A replayed relay command returns the existing row through the
    // idempotency branch — before installBotFromCatalogLocally, so the hook
    // must not fire a second time.
    const second = await mutateBotInstallationOnHost(install)
    expect(second).toEqual(first)
    expect(onInstall).toHaveBeenCalledTimes(1)
  })

  it("runs onConfigure and onUninstall once each through the host route", async () => {
    const onConfigure = jest.fn()
    const onUninstall = jest.fn()
    registerLifecycleBot({ onConfigure, onUninstall })
    const installed = await mutateBotInstallationOnHost({
      operation: "install",
      operationId,
      definitionId: "bot:lc",
      version: "1.0.0",
      scope: { kind: "account" },
    })
    await mutateBotInstallationOnHost({
      operation: "config",
      operationId,
      installationId: installed.id,
      config: { a: 1 },
    })
    expect(onConfigure).toHaveBeenCalledTimes(1)
    expect(onConfigure.mock.calls[0][0].installation.config).toEqual({ a: 1 })
    await mutateBotInstallationOnHost({
      operation: "uninstall",
      operationId,
      installationId: installed.id,
    })
    expect(onUninstall).toHaveBeenCalledTimes(1)
    expect(await getDb().botInstallations.get(installed.id)).toBeUndefined()
  })
})

// ADR-0224 A6: a paired device's mutation arrives with the admin lease the
// RPC layer already checked. The closed mutation schema must not refuse it.
it("accepts a relayed mutation that still carries its approval token", async () => {
  const installed = await mutateBotInstallationOnHost({
    ...input,
    operationId: "123e4567-e89b-42d3-a456-426614174001",
    adminLease: "lease",
  })
  expect(installed.id).toBeTruthy()
  await expect(
    mutateBotInstallationOnHost({ ...input, operationId: "x", unexpected: true })
  ).rejects.toThrow()
})

it("sets and clears an installation's model route through the host mutation", async () => {
  const installed = await mutateBotInstallationOnHost(input)
  await mutateBotInstallationOnHost({
    operation: "execution_route",
    operationId,
    installationId: installed.id,
    route: { mode: "gateway", providerId: "openai", modelId: "gpt-5" },
  })
  expect((await getDb().botInstallations.get(installed.id))?.executionRoute).toEqual({
    mode: "gateway",
    providerId: "openai",
    modelId: "gpt-5",
  })
  await mutateBotInstallationOnHost({
    operation: "execution_route",
    operationId,
    installationId: installed.id,
    route: null,
  })
  expect((await getDb().botInstallations.get(installed.id))?.executionRoute).toBeUndefined()
  await expect(
    mutateBotInstallationOnHost({
      operation: "execution_route",
      operationId,
      installationId: installed.id,
      route: { mode: "gateway", providerId: "openai" },
    })
  ).rejects.toThrow()
})

// ADR-0239: a paired client edits a host Bot's recipient list through the
// interactive mutation; the host stores only what a person could have written.
it("sets an installation's outbound recipients through the host mutation", async () => {
  const installed = await mutateBotInstallationOnHost(input)
  const grant = {
    recipient: { kind: "mail", channel: "mail", recipient: "mail:ops@example.com" },
    addedAt: 1,
    addedBy: "local-user",
  }
  await mutateBotInstallationOnHost({
    operation: "outbound_recipients",
    operationId,
    installationId: installed.id,
    recipients: [grant],
  })
  const stored = await getDb().botInstallations.get(installed.id)
  expect(stored?.outboundRecipients).toEqual([grant])
  expect(stored?.humanRevision).toBe(1)
  await expect(
    mutateBotInstallationOnHost({
      operation: "outbound_recipients",
      operationId,
      installationId: installed.id,
      recipients: [{ ...grant, addedBy: "agent" }],
    })
  ).rejects.toThrow()
})

it("routes host pause/resume/cancel and input-slot operations through the owning installation", async () => {
  const installed = await mutateBotInstallationOnHost({ ...input, paused: true })
  expect(installed).toMatchObject({ paused: true })
  expect(
    await mutateBotInstallationOnHost({
      operation: "automation",
      operationId,
      installationId: installed.id,
      action: "resume",
    })
  ).toMatchObject({ paused: false })
  expect(
    await mutateBotInstallationOnHost({
      operation: "automation",
      operationId,
      installationId: installed.id,
      action: "cancel",
    })
  ).toHaveProperty("id", installed.id)
  await expect(
    mutateBotInstallationOnHost({
      operation: "input_slot",
      operationId,
      installationId: installed.id,
      triggerId: "manual",
      slotId: "github",
    })
  ).rejects.toThrow()
  await getDb().botInstallations.update(installed.id, { syncedFromHost: true })
  await expect(
    mutateBotInstallationOnHost({
      operation: "automation",
      operationId,
      installationId: installed.id,
      action: "pause",
    })
  ).rejects.toThrow(/own/)
})

it("rejects reuse of an install operation with changed pause or input mapping", async () => {
  await mutateBotInstallationOnHost({ ...input, paused: false })
  await expect(mutateBotInstallationOnHost({ ...input, paused: true })).rejects.toThrow(
    /already belongs/
  )
  await expect(
    mutateBotInstallationOnHost({ ...input, triggerInputSlots: { in: "github" } })
  ).rejects.toThrow(/already belongs/)
})

it("sets and clears a declared input slot through the host route", async () => {
  registerBot(
    "mapped",
    {
      id: "bot:mapped",
      handler: async () => ({}),
      definition: {
        id: "mapped",
        name: "Mapped",
        version: "1.0.0",
        executor: "handler",
        triggers: [{ id: "in", kind: "event", source: "integration", types: ["issue"] }],
        requires: { credentials: [{ id: "github", label: "GitHub", optional: true }] },
      },
    },
    { pluginId: "bot" }
  )
  const installed = await mutateBotInstallationOnHost({ ...input, definitionId: "bot:mapped" })
  const mapping = {
    operation: "input_slot",
    operationId,
    installationId: installed.id,
    triggerId: "in",
    slotId: "github",
  }
  expect(await mutateBotInstallationOnHost(mapping)).toMatchObject({
    triggerInputSlots: { in: "github" },
  })
  expect(await mutateBotInstallationOnHost({ ...mapping, slotId: null })).toMatchObject({
    triggerInputSlots: {},
  })
})

describe("a required setting on the Host leg (B13)", () => {
  beforeEach(() => {
    registerBot(
      "devin",
      {
        id: "bot:devin",
        handler: async () => ({}),
        definition: {
          id: "devin",
          name: "Devin",
          version: "1.0.0",
          executor: "handler",
          triggers: [{ id: "manual", kind: "manual" }],
          configSchema: {
            type: "object",
            properties: { repository: { type: "string" } },
            required: ["repository"],
          },
        },
      },
      { pluginId: "bot" }
    )
  })
  const devin = {
    ...input,
    operationId: "123e4567-e89b-42d3-a456-426614174042",
    definitionId: "bot:devin",
  }

  it("installs as needs_setup when a paired panel sends no config, as a local install does", async () => {
    await expect(mutateBotInstallationOnHost(devin)).resolves.toMatchObject({
      status: "needs_setup",
      config: {},
    })
  })

  it("still refuses a value the schema rejects", async () => {
    await expect(
      mutateBotInstallationOnHost({ ...devin, config: { repository: 7 } })
    ).rejects.toThrow(/Invalid Bot configuration/)
    expect(await getDb().botInstallations.count()).toBe(0)
  })
})
