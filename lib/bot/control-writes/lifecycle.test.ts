/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { botSetupRequirements } from "@/lib/bot/installed-bot"
import {
  registerIntegrationDefinitions,
  __resetIntegrationRegistryForTesting,
} from "@/lib/integrations/registry"

import type {
  PluginBotDef,
  PluginBotTriggerDef,
} from "@cognia/plugin-contract/types/plugin/plugin-bot"

import type { BotCatalogEntry } from "@/lib/bot/console/catalog"
import { buildBotEventEnvelope } from "@/lib/bot/events/envelope"
import { enqueueBotDelivery } from "@/lib/db/bot-event-deliveries"
import { getBotInstallation, installBot, listBotInstallations } from "@/lib/db/bot-installations"
import type { BotDeliveryStatus } from "@/lib/db/bot-types"
import { getDb, __resetDbForTesting } from "@/lib/db/schema"
import { __resetBotsForTesting, registerBot } from "@/lib/plugin/registries/bot-registry"

import {
  BotConfigInvalidError,
  BotDefinitionMissingError,
  BotLifecycleUnavailableError,
  BotNotInstallableError,
  bindBotCredential,
  controlBotAutomation,
  controlBotAutomationLocally,
  setBotInputSlot,
  botInstallMutation,
  installBotFromCatalog,
  setBotExecutionRoute,
  setBotInstallationEnabled,
  setBotOutboundRecipients,
  uninstallBotInstallation,
  updateBotConfig,
} from "./lifecycle"
import {
  BotControlTargetMissingError,
  BotManualRunUnavailableError,
  runBotManuallyLocally,
} from "./local"
import { __setBotWriteRouteDepsForTests } from "./route"

const mockRelay = jest.fn()
const cancelLiveBotInstallation = jest.fn((_installationId: string) => 0)
jest.mock("@/lib/bot/runtime/live-runs", () => ({
  ...jest.requireActual("@/lib/bot/runtime/live-runs"),
  cancelLiveBotInstallation: (installationId: string) => cancelLiveBotInstallation(installationId),
}))
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  transport: { call: (...args: unknown[]) => mockRelay(...args) },
}))

// The approval helper's own behaviour is pinned in its test; here it only has
// to be what the relay sends through.
const mockApproval = jest.fn(async (_command: string, args: Record<string, unknown>) => args)
jest.mock("@/lib/tauri/interactive-approval", () => ({
  withInteractiveApproval: (command: string, args: Record<string, unknown>) =>
    mockApproval(command, args),
}))

const NOW = 1_700_000_000_000

let restoreRoute: (() => void) | undefined

function definition(overrides: Partial<PluginBotDef> = {}): PluginBotDef {
  return {
    id: "digest",
    name: "Digest",
    version: "1.0.0",
    executor: "handler",
    triggers: [{ id: "run", kind: "manual" }],
    ...overrides,
  } as PluginBotDef
}

function register(def: PluginBotDef = definition()) {
  registerBot(
    "digest",
    { id: "acme:digest", definition: def, handler: jest.fn() },
    {
      pluginId: "acme",
    }
  )
}

/** One required setting with no default. */
const REPO_SCHEMA = {
  type: "object",
  required: ["repo"],
  properties: { repo: { type: "string" } },
}

function entry(overrides: Partial<BotCatalogEntry> = {}): BotCatalogEntry {
  return {
    definitionId: "acme:digest",
    source: "plugin",
    name: "Digest",
    version: "1.0.0",
    executor: "handler",
    triggers: [{ id: "run", kind: "manual" }],
    slots: [],
    requiredSlots: [],
    installedCount: 0,
    unresolvedHandler: false,
    ...overrides,
  }
}

/** Route inputs that put every lifecycle write on the local leg. */
function allowLocal() {
  restoreRoute = __setBotWriteRouteDepsForTests({
    isRemoteHostActive: () => false,
    hasLocalDatabase: () => true,
    isRunnerOwnedHere: () => true,
    getRuntimeSnapshot: (() => ({ target: { kind: "local" } })) as never,
  })
}

beforeEach(async () => {
  __resetBotsForTesting()
  await __resetDbForTesting()
  allowLocal()
  __resetIntegrationRegistryForTesting()
  registerIntegrationDefinitions({
    pluginId: "acme",
    definitions: [{ id: "github", authStrategies: [], actions: [] } as never],
    handlers: {},
  })
  await getDb().integrationAccounts.put({
    id: "iacc_1",
    pluginId: "acme",
    integrationId: "github",
    enabled: true,
  } as never)
  await getDb().adapterInstances.put({ id: "adp_1", type: "slack" } as never)
})

afterEach(() => {
  restoreRoute?.()
  restoreRoute = undefined
})

describe("the availability gate", () => {
  it.each([
    ["install", () => installBotFromCatalog({ entry: entry(), scope: { kind: "account" } })],
    ["config", () => updateBotConfig("boti_1", {})],
    ["credential bind", () => bindBotCredential("boti_1", "gh", { integrationAccountId: "a" })],
    ["enable", () => setBotInstallationEnabled("boti_1", true)],
    ["uninstall", () => uninstallBotInstallation("boti_1")],
  ])("refuses %s from a shell that does not own the database", async (_label, call) => {
    restoreRoute?.()
    restoreRoute = __setBotWriteRouteDepsForTests({
      isRemoteHostActive: () => false,
      hasLocalDatabase: () => false,
      getRuntimeSnapshot: (() => ({ target: { kind: "companion" } })) as never,
    })
    await expect(call()).rejects.toBeInstanceOf(BotLifecycleUnavailableError)
  })

  it("refuses on a desktop that is driving a remote host, despite always-on", () => {
    // The trap `resolveWritePlaneRoute` exists for: the static baseline still
    // says `always-on` while the local runtimes are torn down.
    restoreRoute?.()
    restoreRoute = __setBotWriteRouteDepsForTests({
      isRemoteHostActive: () => true,
      hasLocalDatabase: () => true,
      getRuntimeSnapshot: (() => ({ target: { kind: "companion" } })) as never,
    })
    return expect(
      installBotFromCatalog({ entry: entry(), scope: { kind: "account" } })
    ).rejects.toMatchObject({ availability: { reason: "host-manifest-missing" } })
  })
})

describe("installBotFromCatalog", () => {
  it("pins the version the picker showed", async () => {
    register(definition({ version: "2.5.0" }))
    const row = await installBotFromCatalog({
      entry: entry({ version: "2.5.0" }),
      scope: { kind: "account" },
    })
    expect(row.pinnedVersion).toBe("2.5.0")
    expect(row.definitionSource).toBe("plugin")
  })

  it("denormalizes a workspace scope so the index can find it", async () => {
    register()
    const row = await installBotFromCatalog({
      entry: entry(),
      scope: { kind: "workspace", workspaceId: "ws_1" },
    })
    expect(row.workspaceId).toBe("ws_1")
  })

  it("opens `needs_setup` when a required slot is unbound", async () => {
    register(definition({ requires: { credentials: [{ id: "gh", label: "GitHub" }] } }))
    const row = await installBotFromCatalog({
      entry: entry({
        slots: [{ id: "gh", label: "GitHub" }],
        requiredSlots: [{ id: "gh", label: "GitHub" }],
      }),
      scope: { kind: "account" },
    })
    expect(row.status).toBe("needs_setup")
  })

  it("opens `needs_setup` when a required setting is empty, and enables once it is saved (B13)", async () => {
    // An install that sends no config (a paired device's panel sends none)
    // succeeds, and the detail pane asks for the rest.
    register(definition({ configSchema: REPO_SCHEMA }))
    const row = await installBotFromCatalog({
      entry: entry({ configSchema: REPO_SCHEMA }),
      scope: { kind: "account" },
    })
    expect(row.status).toBe("needs_setup")
    const saved = await updateBotConfig(row.id, { repo: "acme/app" })
    expect(saved.status).toBe("enabled")
  })

  it("refuses a setting the schema rejects, at install and at save (B13)", async () => {
    register(definition({ configSchema: REPO_SCHEMA }))
    const before = await getDb().botInstallations.count()
    await expect(
      installBotFromCatalog({
        entry: entry({ configSchema: REPO_SCHEMA }),
        scope: { kind: "account" },
        config: { repo: 7 },
      })
    ).rejects.toBeInstanceOf(BotConfigInvalidError)
    expect(await getDb().botInstallations.count()).toBe(before)
    const row = await installBotFromCatalog({
      entry: entry({ configSchema: REPO_SCHEMA }),
      scope: { kind: "account" },
    })
    await expect(updateBotConfig(row.id, { repo: 7 })).rejects.toBeInstanceOf(BotConfigInvalidError)
  })

  it("opens enabled when every required slot arrives bound", async () => {
    register(definition({ requires: { credentials: [{ id: "gh", label: "GitHub" }] } }))
    const row = await installBotFromCatalog({
      entry: entry({
        slots: [{ id: "gh", label: "GitHub" }],
        requiredSlots: [{ id: "gh", label: "GitHub" }],
      }),
      scope: { kind: "account" },
      credentialBindings: { gh: { integrationAccountId: "iacc_1" } },
    })
    expect(row.status).toBe("enabled")
  })

  it("refuses a handler definition whose module never resolved", async () => {
    await expect(
      installBotFromCatalog({
        entry: entry({ definitionId: "acme:unresolved", unresolvedHandler: true }),
        scope: { kind: "account" },
      })
    ).rejects.toBeInstanceOf(BotNotInstallableError)
    expect(await listBotInstallations({ definitionId: "acme:unresolved" })).toHaveLength(0)
  })

  it("allows a second installation of the same definition", async () => {
    registerBot(
      "twice",
      { id: "acme:twice", definition: definition(), handler: jest.fn() },
      {
        pluginId: "acme",
      }
    )
    const twice = entry({ definitionId: "acme:twice" })
    await installBotFromCatalog({ entry: twice, scope: { kind: "account" } })
    await installBotFromCatalog({
      entry: { ...twice, installedCount: 1 },
      scope: { kind: "account" },
    })
    expect(await listBotInstallations({ definitionId: "acme:twice" })).toHaveLength(2)
  })
})

describe("updateBotConfig", () => {
  it("replaces the blob rather than merging, so a value can be cleared", async () => {
    register(definition({ configSchema: { properties: { channel: { type: "string" } } } }))
    const installed = await installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      config: { channel: "#ops", noisy: true },
      now: NOW,
    })
    const updated = await updateBotConfig(installed.id, { channel: "#alerts" })
    expect(updated.config).toEqual({ channel: "#alerts" })
  })

  it("stores a permission profile and cancels live runs when it tightens (ADR-0224 A7)", async () => {
    register(definition())
    const installed = await installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      policyGrant: {
        maxAuthority: "acceptEdits",
        maxAutonomy: "confirm",
        requireApprovalForWrites: true,
        permissionProfile: { outbound: "ask" },
      },
      now: NOW,
    })
    const cancel = cancelLiveBotInstallation
    cancel.mockClear()
    const base = {
      maxAuthority: "acceptEdits",
      maxAutonomy: "confirm",
      requireApprovalForWrites: true,
    } as const
    const loosened = await updateBotConfig(
      installed.id,
      {},
      {
        ...base,
        permissionProfile: { outbound: "ask", workspace: "sandbox" },
      }
    )
    expect(loosened.policyGrant?.permissionProfile).toEqual({
      outbound: "ask",
      workspace: "sandbox",
    })
    expect(cancel).not.toHaveBeenCalled()
    await updateBotConfig(installed.id, {}, { ...base, permissionProfile: { outbound: "deny" } })
    expect(cancel).toHaveBeenCalledWith(installed.id)
  })

  it("clears the last profile exception when every class is back at its default (B06)", async () => {
    register(definition())
    const installed = await installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      policyGrant: {
        maxAuthority: "acceptEdits",
        maxAutonomy: "confirm",
        requireApprovalForWrites: true,
        permissionProfile: { outbound: "deny" },
      },
      now: NOW,
    })
    // A limit set outside the authority form stays through it.
    await getDb().botInstallations.update(installed.id, {
      policyGrant: { ...installed.policyGrant, maxRunCostUsd: 2 },
    })
    // The form sends no profile once every class is at its default.
    const saved = await updateBotConfig(
      installed.id,
      {},
      { maxAuthority: "acceptEdits", maxAutonomy: "confirm", requireApprovalForWrites: true }
    )
    expect(saved.policyGrant).toEqual({
      maxAuthority: "acceptEdits",
      maxAutonomy: "confirm",
      requireApprovalForWrites: true,
      maxRunCostUsd: 2,
    })
    expect((await getBotInstallation(installed.id))?.policyGrant?.permissionProfile).toBeUndefined()
  })

  it("refuses a profile level a class does not accept", async () => {
    register(definition())
    const installed = await installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      now: NOW,
    })
    await expect(
      updateBotConfig(installed.id, {}, {
        maxAuthority: "acceptEdits",
        maxAutonomy: "confirm",
        requireApprovalForWrites: true,
        permissionProfile: { outbound: "sandbox" },
      } as never)
    ).rejects.toThrow()
  })

  it("names the installation when there is none", async () => {
    await expect(updateBotConfig("boti_missing", {})).rejects.toBeInstanceOf(
      BotControlTargetMissingError
    )
  })

  it("keeps `needs_setup` instead of promoting a half-configured Bot", async () => {
    // The trap this whole module exists for: `updateBotInstallation` only
    // re-derives status when it is handed the slots, and handed nothing it
    // concludes nothing is unbound.
    register(definition({ requires: { credentials: [{ id: "gh", label: "GitHub" }] } }))
    const installed = await installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      requirements: botSetupRequirements([{ id: "gh", label: "GitHub" }], undefined),
      now: NOW,
    })
    expect(installed.status).toBe("needs_setup")
    const updated = await updateBotConfig(installed.id, { channel: "#alerts" })
    expect(updated.status).toBe("needs_setup")
  })
})

describe("setBotExecutionRoute", () => {
  async function installed() {
    register(definition())
    return installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      now: NOW,
    })
  }

  it("stores a route, ends the runs started under the old one, and clears the setup error", async () => {
    const row = await installed()
    await getDb().botInstallations.update(row.id, {
      status: "needs_setup",
      monitor: { lastError: "Choose a Cognia model" },
    })
    cancelLiveBotInstallation.mockClear()
    const updated = await setBotExecutionRoute(row.id, {
      mode: "gateway",
      providerId: "openai",
      modelId: "gpt-5",
    })
    expect(updated.executionRoute).toEqual({
      mode: "gateway",
      providerId: "openai",
      modelId: "gpt-5",
    })
    expect(updated.monitor?.lastError).toBeNull()
    expect(cancelLiveBotInstallation).toHaveBeenCalledWith(row.id)
  })

  it.each(["provider-login", null])(
    "preserves the provider wire key when saving %s",
    async (providerAccountId) => {
      const row = await installed()
      const route = {
        mode: "gateway" as const,
        providerId: "openai",
        modelId: "gpt-5",
        accountId: providerAccountId,
      }
      await setBotExecutionRoute(row.id, route)
      const stored = await getDb().botInstallations.get(row.id)
      expect(stored?.executionRoute).toEqual(route)
      expect(stored?.executionRoute).not.toHaveProperty("providerAccountId")
    }
  )

  it("ends no run when the route is saved unchanged", async () => {
    const row = await installed()
    const route = { mode: "gateway" as const, providerId: "openai", modelId: "gpt-5" }
    const saved = await setBotExecutionRoute(row.id, route)
    cancelLiveBotInstallation.mockClear()

    expect(await setBotExecutionRoute(row.id, { ...route })).toEqual(saved)
    expect(cancelLiveBotInstallation).not.toHaveBeenCalled()

    await setBotExecutionRoute(row.id, { ...route, modelId: "gpt-5-mini" })
    expect(cancelLiveBotInstallation).toHaveBeenCalledWith(row.id)
  })

  it("clears a route with null", async () => {
    const row = await installed()
    await setBotExecutionRoute(row.id, { mode: "native" })
    const cleared = await setBotExecutionRoute(row.id, null)
    expect(cleared).not.toHaveProperty("executionRoute")
  })

  it("refuses a malformed route and a missing installation", async () => {
    const row = await installed()
    await expect(
      setBotExecutionRoute(row.id, { mode: "gateway", providerId: "", modelId: "x" } as never)
    ).rejects.toThrow()
    await expect(setBotExecutionRoute("boti_missing", { mode: "native" })).rejects.toBeInstanceOf(
      BotControlTargetMissingError
    )
  })
})

describe("setBotOutboundRecipients (ADR-0239)", () => {
  const grant = {
    recipient: {
      kind: "conversation" as const,
      channel: "lark-1",
      recipient: "conv:lark:lark-1:oc_1",
    },
    addedAt: NOW,
    addedBy: "local-user" as const,
  }

  async function installed() {
    register(definition())
    return installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      now: NOW,
    })
  }

  it("stores a person's list as a new instruction epoch", async () => {
    const row = await installed()
    const updated = await setBotOutboundRecipients(row.id, [grant])
    expect(updated.outboundRecipients).toEqual([grant])
    expect(updated.humanRevision).toBe(1)
    expect((await setBotOutboundRecipients(row.id, [])).outboundRecipients).toBeUndefined()
  })

  it("stores repositories and sites, each on its own channel (ADR-0239 phase 2)", async () => {
    const row = await installed()
    const repo = {
      ...grant,
      recipient: { kind: "repository", channel: "github", recipient: "github:github.com/acme/web" },
    } as const
    const site = {
      ...grant,
      recipient: { kind: "site", channel: "browser", recipient: "site:https://forms.example.com" },
    } as const
    const updated = await setBotOutboundRecipients(row.id, [repo, site])
    expect(updated.outboundRecipients).toEqual([repo, site])
    await expect(
      setBotOutboundRecipients(row.id, [
        { ...repo, recipient: { ...repo.recipient, channel: "lark-1" } } as never,
      ])
    ).rejects.toThrow()
  })

  it("refuses a malformed list, a mirror and a missing installation", async () => {
    const row = await installed()
    await expect(
      setBotOutboundRecipients(row.id, [{ ...grant, addedBy: "plugin" } as never])
    ).rejects.toThrow()
    await getDb().botInstallations.update(row.id, { syncedFromHost: true })
    await expect(setBotOutboundRecipients(row.id, [grant])).rejects.toBeInstanceOf(
      BotLifecycleUnavailableError
    )
    await expect(setBotOutboundRecipients("boti_missing", [grant])).rejects.toBeInstanceOf(
      BotControlTargetMissingError
    )
  })

  it("relays the list to the host that owns the installation", async () => {
    restoreRoute?.()
    restoreRoute = __setBotWriteRouteDepsForTests({
      isRemoteHostActive: () => true,
      hasLocalDatabase: () => true,
      activeHostFeatureManifest: () =>
        ({
          schemaVersion: 2,
          features: { "bots.control": { version: 1, operations: ["bot_installation_mutate"] } },
          operations: [{ name: "bot_installation_mutate", healthy: true }],
        }) as never,
    })
    mockRelay.mockResolvedValue({ id: "host-install" })
    await setBotOutboundRecipients("host-install", [grant])
    expect(mockRelay).toHaveBeenLastCalledWith(
      "bot_installation_mutate",
      expect.objectContaining({
        operation: "outbound_recipients",
        installationId: "host-install",
        recipients: [grant],
      }),
      expect.any(Object)
    )
    await expect(
      setBotOutboundRecipients("host-install", [{ ...grant, note: "x" } as never])
    ).rejects.toThrow()
  })
})

describe("bindBotCredential", () => {
  async function installNeedingGithub() {
    register(definition({ requires: { credentials: [{ id: "gh", label: "GitHub" }] } }))
    return installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      requirements: botSetupRequirements([{ id: "gh", label: "GitHub" }], undefined),
      now: NOW,
    })
  }

  it("keeps a Bot with an empty required setting off when its last slot is bound (B13)", async () => {
    register(
      definition({
        requires: { credentials: [{ id: "gh", label: "GitHub" }] },
        configSchema: REPO_SCHEMA,
      })
    )
    const installed = await installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      requirements: botSetupRequirements([{ id: "gh", label: "GitHub" }], REPO_SCHEMA),
      now: NOW,
    })
    const bound = await bindBotCredential(installed.id, "gh", { integrationAccountId: "iacc_1" })
    expect(bound.status).toBe("needs_setup")
    await expect(setBotInstallationEnabled(installed.id, true)).resolves.toMatchObject({
      status: "needs_setup",
    })
  })

  it("binds an integration account and clears the setup state", async () => {
    const installed = await installNeedingGithub()
    const updated = await bindBotCredential(installed.id, "gh", {
      integrationAccountId: "iacc_1",
    })
    expect(updated.credentialBindings.gh).toEqual({ integrationAccountId: "iacc_1" })
    expect(updated.status).toBe("enabled")
  })

  it("binds a connector adapter for a slot that names an IM account", async () => {
    const installed = await installNeedingGithub()
    const updated = await bindBotCredential(installed.id, "gh", { adapterId: "adp_1" })
    expect(updated.credentialBindings.gh).toEqual({ adapterId: "adp_1" })
  })

  it("never writes an auth session on its own", async () => {
    // A session is a property of an account, and a binding naming one with no
    // account is a pair the broker cannot resolve.
    const installed = await installNeedingGithub()
    const updated = await bindBotCredential(installed.id, "gh", {
      integrationAccountId: "iacc_1",
    })
    expect(updated.credentialBindings.gh).not.toHaveProperty("authSessionId")
  })

  it("deletes the key when cleared, rather than leaving an empty object", async () => {
    const installed = await installNeedingGithub()
    await bindBotCredential(installed.id, "gh", { integrationAccountId: "iacc_1" })
    const cleared = await bindBotCredential(installed.id, "gh", null)
    expect("gh" in cleared.credentialBindings).toBe(false)
    expect(cleared.status).toBe("needs_setup")
  })

  it("treats an empty binding object as a clear", async () => {
    const installed = await installNeedingGithub()
    await bindBotCredential(installed.id, "gh", { integrationAccountId: "iacc_1" })
    const cleared = await bindBotCredential(installed.id, "gh", {})
    expect("gh" in cleared.credentialBindings).toBe(false)
  })

  it("leaves the other slots alone", async () => {
    register(
      definition({
        requires: {
          credentials: [
            { id: "gh", label: "GitHub" },
            { id: "slack", label: "Slack" },
          ],
        },
      })
    )
    const installed = await installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      credentialBindings: { slack: { adapterId: "adp_slack" } },
      requirements: botSetupRequirements(
        [
          { id: "gh", label: "GitHub" },
          { id: "slack", label: "Slack" },
        ],
        undefined
      ),
      now: NOW,
    })
    const updated = await bindBotCredential(installed.id, "gh", {
      integrationAccountId: "iacc_1",
    })
    expect(updated.credentialBindings.slack).toEqual({ adapterId: "adp_slack" })
  })

  it("refuses an orphan rather than promoting it to enabled", async () => {
    // `updateBotInstallation` re-derives status whenever bindings change, and
    // with no requirement list to check against it concludes nothing is
    // unbound. Writing a binding onto an orphan would flip a `needs_setup` row
    // to `enabled` while it still cannot run at all.
    const installed = await installBot({
      definitionId: "gone:bot",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      requirements: botSetupRequirements([{ id: "gh", label: "GitHub" }], undefined),
      now: NOW,
    })
    expect(installed.status).toBe("needs_setup")
    await expect(
      bindBotCredential(installed.id, "gh", { adapterId: "adp_1" })
    ).rejects.toBeInstanceOf(BotDefinitionMissingError)
    expect((await getBotInstallation(installed.id))?.status).toBe("needs_setup")
  })
})

describe("setBotInstallationEnabled", () => {
  it("turns one off", async () => {
    register()
    const installed = await installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      now: NOW,
    })
    expect((await setBotInstallationEnabled(installed.id, false)).status).toBe("disabled")
  })

  it("refuses to switch on a Bot that is still missing a credential", async () => {
    register(definition({ requires: { credentials: [{ id: "gh", label: "GitHub" }] } }))
    const installed = await installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      requirements: botSetupRequirements([{ id: "gh", label: "GitHub" }], undefined),
      now: NOW,
    })
    await setBotInstallationEnabled(installed.id, false)
    expect((await setBotInstallationEnabled(installed.id, true)).status).toBe("needs_setup")
  })
})

describe("human revision (ADR-0239 instruction epoch)", () => {
  it("advances on every control-plane change a person makes, and not on a plugin patch", async () => {
    register(definition({ requires: { credentials: [{ id: "gh", label: "GitHub" }] } }))
    const row = await installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      requirements: botSetupRequirements([{ id: "gh", label: "GitHub" }], undefined),
      now: NOW,
    })
    expect(row.humanRevision).toBeUndefined()

    expect((await updateBotConfig(row.id, { channel: "#a" })).humanRevision).toBe(1)
    expect(
      (await bindBotCredential(row.id, "gh", { integrationAccountId: "iacc_1" })).humanRevision
    ).toBe(2)
    expect((await setBotInstallationEnabled(row.id, false)).humanRevision).toBe(3)
    expect(
      (
        await setBotExecutionRoute(row.id, {
          mode: "gateway",
          providerId: "openai",
          modelId: "gpt-x",
        })
      ).humanRevision
    ).toBe(4)

    // The patch a plugin or the runtime writes leaves it where it was.
    const { updateBotInstallation } = await import("@/lib/db/bot-installations")
    const patched = await updateBotInstallation(row.id, { config: { channel: "#b" } })
    expect(patched?.humanRevision).toBe(4)
  })
})

it("keeps a config saved concurrently with a disable, and counts both edits (B04)", async () => {
  register(
    definition({
      configSchema: { type: "object", properties: { channel: { type: "string" } } },
    })
  )
  const installed = await installBotFromCatalog({
    entry: entry(),
    scope: { kind: "account" },
    config: { channel: "#old" },
  })
  await Promise.all([
    updateBotConfig(installed.id, { channel: "#new" }),
    setBotInstallationEnabled(installed.id, false),
  ])
  const stored = await getBotInstallation(installed.id)
  expect(stored).toMatchObject({ status: "disabled", config: { channel: "#new" } })
  expect(stored?.humanRevision).toBe((installed.humanRevision ?? 0) + 2)
})

describe("uninstallBotInstallation", () => {
  it("removes the row", async () => {
    register()
    const installed = await installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      now: NOW,
    })
    await uninstallBotInstallation(installed.id)
    expect(await getBotInstallation(installed.id)).toBeUndefined()
  })

  it("removes an orphan, which is the one state where removal is all that is left", async () => {
    const installed = await installBot({
      definitionId: "gone:bot",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      now: NOW,
    })
    await uninstallBotInstallation(installed.id)
    expect(await getBotInstallation(installed.id)).toBeUndefined()
  })

  it("names the installation when there is none", async () => {
    await expect(uninstallBotInstallation("boti_missing")).rejects.toBeInstanceOf(
      BotControlTargetMissingError
    )
  })
})

it("builds one install that carries a whole installation's setup (ADR-0224)", () => {
  expect(
    botInstallMutation(
      {
        entry: entry(),
        scope: { kind: "account" },
        config: { repository: "owner/repo" },
        credentialBindings: { chat: { adapterId: "cai_1" } },
        enabled: false,
        triggerOverrides: { nightly: true },
        policyGrant: {
          maxAuthority: "acceptEdits",
          maxAutonomy: "confirm",
          requireApprovalForWrites: true,
        },
      },
      "op-1"
    )
  ).toEqual({
    operation: "install",
    operationId: "op-1",
    definitionId: "acme:digest",
    version: "1.0.0",
    scope: { kind: "account" },
    config: { repository: "owner/repo" },
    credentialBindings: { chat: { adapterId: "cai_1" } },
    enabled: false,
    triggerOverrides: { nightly: true },
    policyGrant: {
      maxAuthority: "acceptEdits",
      maxAutonomy: "confirm",
      requireApprovalForWrites: true,
    },
  })
  // Absent setup stays absent rather than arriving as explicit defaults.
  expect(
    botInstallMutation({ entry: entry(), scope: { kind: "account" } }, "op-2")
  ).not.toHaveProperty("enabled")
  expect(() =>
    botInstallMutation(
      {
        entry: entry(),
        scope: { kind: "account" },
        credentialBindings: { chat: { adapterId: "a", integrationAccountId: "b" } },
      },
      "op-3"
    )
  ).toThrow("one account or adapter")
})

it("installs switched off when asked, and keeps armed-trigger choices", async () => {
  const installed = await installBotFromCatalog({
    entry: entry(),
    scope: { kind: "account" },
    enabled: false,
    triggerOverrides: { nightly: false },
  })
  expect(installed.status).toBe("disabled")
  expect(installed.triggerOverrides).toEqual({ nightly: false })
})

it("relays installation configuration to a supporting host with stable per-operation identity", async () => {
  restoreRoute?.()
  restoreRoute = __setBotWriteRouteDepsForTests({
    isRemoteHostActive: () => true,
    hasLocalDatabase: () => true,
    activeHostFeatureManifest: () =>
      ({
        schemaVersion: 2,
        features: { "bots.control": { version: 1, operations: ["bot_installation_mutate"] } },
        operations: [{ name: "bot_installation_mutate", healthy: true }],
      }) as never,
  })
  const before = await listBotInstallations()
  mockRelay.mockResolvedValue({ id: "host-install", status: "needs_setup", credentialBindings: {} })
  const result = await installBotFromCatalog({
    entry: entry(),
    scope: { kind: "account" },
    config: { repository: "owner/repo" },
  })
  expect(result.id).toBe("host-install")
  const [command, payload, options] = mockRelay.mock.calls[0]
  expect(command).toBe("bot_installation_mutate")
  expect(payload).toMatchObject({
    operation: "install",
    definitionId: "acme:digest",
    version: "1.0.0",
    config: { repository: "owner/repo" },
  })
  expect(options.idempotencyKey).toBe(payload.operationId)
  expect(payload).not.toHaveProperty("entry")
  expect(await listBotInstallations()).toEqual(before)
  await installBotFromCatalog({
    entry: entry(),
    scope: { kind: "account" },
    credentialBindings: {
      github: { integrationAccountId: "account" },
      chat: { adapterId: "adapter" },
    },
  })
  expect(mockRelay).toHaveBeenLastCalledWith(
    "bot_installation_mutate",
    expect.objectContaining({
      credentialBindings: {
        github: { integrationAccountId: "account" },
        chat: { adapterId: "adapter" },
      },
    }),
    expect.any(Object)
  )
  await expect(
    installBotFromCatalog({
      entry: entry(),
      scope: { kind: "account" },
      credentialBindings: { invalid: { authSessionId: "session-only" } },
    })
  ).rejects.toThrow("one account or adapter")
  await bindBotCredential("host-install", "github", { integrationAccountId: "account" })
  await bindBotCredential("host-install", "chat", { adapterId: "adapter" })
  await bindBotCredential("host-install", "chat", null)
  await expect(
    bindBotCredential("host-install", "github", {
      integrationAccountId: "account",
      adapterId: "adapter",
    })
  ).rejects.toThrow("one account or adapter")
  await uninstallBotInstallation("host-install")
  expect(mockRelay).toHaveBeenLastCalledWith(
    "bot_installation_mutate",
    expect.objectContaining({ operation: "uninstall" }),
    expect.any(Object)
  )
  const grant = {
    maxAuthority: "bypassPermissions",
    maxAutonomy: "autopilot",
    requireApprovalForWrites: false,
  } as const
  await updateBotConfig("host-install", { repository: "owner/repo" }, grant)
  expect(mockRelay).toHaveBeenLastCalledWith(
    "bot_installation_mutate",
    expect.objectContaining({ operation: "config", policyGrant: grant }),
    expect.any(Object)
  )
  await expect(
    updateBotConfig("host-install", {}, { ...grant, maxConcurrentRuns: 99 } as never)
  ).rejects.toThrow()
})

// ADR-0224 A6: a Bot installation change on a paired host is host
// configuration, sent under an admin lease minted for it.
it("sends a relayed installation change under an interactive approval", async () => {
  restoreRoute?.()
  restoreRoute = __setBotWriteRouteDepsForTests({
    isRemoteHostActive: () => true,
    hasLocalDatabase: () => true,
    activeHostFeatureManifest: () =>
      ({
        schemaVersion: 2,
        features: { "bots.control": { version: 1, operations: ["bot_installation_mutate"] } },
        operations: [{ name: "bot_installation_mutate", healthy: true }],
      }) as never,
  })
  mockApproval.mockImplementationOnce(async (_command, args) => ({ ...args, adminLease: "lease" }))
  mockRelay.mockResolvedValue({ id: "host-install", status: "disabled", credentialBindings: {} })
  await uninstallBotInstallation("host-install")
  expect(mockApproval).toHaveBeenLastCalledWith(
    "bot_installation_mutate",
    expect.objectContaining({ operation: "uninstall" })
  )
  expect(mockRelay).toHaveBeenLastCalledWith(
    "bot_installation_mutate",
    expect.objectContaining({ operation: "uninstall", adminLease: "lease" }),
    expect.any(Object)
  )
})

it("refuses local configuration mutations against a synced host mirror after disconnect", async () => {
  register()
  const mirrored = await installBot({
    definitionId: "acme:digest",
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "account" },
  })
  await getDb().botInstallations.update(mirrored.id, { syncedFromHost: true })
  for (const operation of [
    () => updateBotConfig(mirrored.id, {}),
    () => bindBotCredential(mirrored.id, "slot", null),
    () => setBotInstallationEnabled(mirrored.id, false),
    () => uninstallBotInstallation(mirrored.id),
  ])
    await expect(operation()).rejects.toMatchObject({ code: "bot_lifecycle_unavailable" })
  expect(await getBotInstallation(mirrored.id)).toMatchObject({ syncedFromHost: true })
})

describe("plugin lifecycle hooks", () => {
  const registerWithHooks = (
    lifecycle: Partial<Record<"onInstall" | "onConfigure" | "onArm" | "onUninstall", jest.Mock>>
  ) =>
    registerBot(
      "digest",
      { id: "acme:digest", definition: definition(), handler: jest.fn(), lifecycle },
      { pluginId: "acme" }
    )

  it("invokes onInstall with the row about to be written", async () => {
    const onInstall = jest.fn()
    registerWithHooks({ onInstall })
    const row = await installBotFromCatalog({
      entry: entry(),
      scope: { kind: "account" },
      config: { channel: "#alerts" },
    })
    expect(onInstall).toHaveBeenCalledTimes(1)
    const ctx = onInstall.mock.calls[0][0]
    expect(ctx.installation.id).toBe(row.id)
    expect(ctx.installation.config).toEqual({ channel: "#alerts" })
    expect(ctx.installation.definitionId).toBe("acme:digest")
    expect(ctx).not.toHaveProperty("previousConfig")
  })

  it("lets onInstall veto: a throw aborts the write and no row remains", async () => {
    const onInstall = jest.fn(() => {
      throw new Error("refuse this tenant")
    })
    registerWithHooks({ onInstall })
    const before = await listBotInstallations({ definitionId: "acme:digest" })
    await expect(
      installBotFromCatalog({ entry: entry(), scope: { kind: "account" } })
    ).rejects.toMatchObject({ name: "BotLifecycleHookError", phase: "onInstall" })
    expect(await listBotInstallations({ definitionId: "acme:digest" })).toHaveLength(before.length)
  })

  it("runs onInstall again for a genuinely second installation", async () => {
    const onInstall = jest.fn()
    registerWithHooks({ onInstall })
    await installBotFromCatalog({ entry: entry(), scope: { kind: "account" } })
    await installBotFromCatalog({ entry: entry(), scope: { kind: "account" } })
    expect(onInstall).toHaveBeenCalledTimes(2)
  })

  it("invokes onConfigure with the previous config and the new snapshot", async () => {
    const onConfigure = jest.fn()
    registerWithHooks({ onConfigure })
    const installed = await installBotFromCatalog({
      entry: entry(),
      scope: { kind: "account" },
      config: { channel: "#old" },
    })
    await updateBotConfig(installed.id, { channel: "#new" })
    expect(onConfigure).toHaveBeenCalledTimes(1)
    const ctx = onConfigure.mock.calls[0][0]
    expect(ctx.previousConfig).toEqual({ channel: "#old" })
    expect(ctx.installation.config).toEqual({ channel: "#new" })
  })

  it("lets onConfigure veto: the stored config is untouched", async () => {
    registerWithHooks({
      onConfigure: jest.fn(() => Promise.reject(new Error("invalid for us"))),
    })
    const installed = await installBotFromCatalog({
      entry: entry(),
      scope: { kind: "account" },
      config: { channel: "#old" },
    })
    await expect(updateBotConfig(installed.id, { channel: "#new" })).rejects.toMatchObject({
      phase: "onConfigure",
    })
    expect((await getBotInstallation(installed.id))?.config).toEqual({ channel: "#old" })
  })

  it("invokes onUninstall before the row is deleted", async () => {
    const onUninstall = jest.fn()
    registerWithHooks({ onUninstall })
    const installed = await installBotFromCatalog({
      entry: entry(),
      scope: { kind: "account" },
    })
    await uninstallBotInstallation(installed.id)
    expect(onUninstall).toHaveBeenCalledTimes(1)
    expect(onUninstall.mock.calls[0][0].installation.id).toBe(installed.id)
    expect(await getBotInstallation(installed.id)).toBeUndefined()
  })

  it("stops accepting work before onUninstall runs (B16)", async () => {
    let attempted: Promise<unknown> | undefined
    let statusSeen: string | undefined
    const onUninstall = jest.fn(async (ctx: { installation: { id: string; status: string } }) => {
      statusSeen = ctx.installation.status
      // A manual run pressed while the hook is still being awaited.
      attempted = runBotManuallyLocally({
        installationId: ctx.installation.id,
        idempotencyKey: "press-during-uninstall",
      }).catch((error: unknown) => error)
      await attempted
    })
    registerWithHooks({ onUninstall })
    const installed = await installBotFromCatalog({ entry: entry(), scope: { kind: "account" } })

    await uninstallBotInstallation(installed.id)

    expect(statusSeen).toBe("disabled")
    expect(await attempted).toBeInstanceOf(BotManualRunUnavailableError)
    expect(
      await getDb().botEventDeliveries.where("installationId").equals(installed.id).count()
    ).toBe(0)
    expect(await getBotInstallation(installed.id)).toBeUndefined()
  })

  it("cannot be blocked: a failing onUninstall still removes the row", async () => {
    registerWithHooks({
      onUninstall: jest.fn(() => Promise.reject(new Error("hook exploded"))),
    })
    const installed = await installBotFromCatalog({
      entry: entry(),
      scope: { kind: "account" },
    })
    await expect(uninstallBotInstallation(installed.id)).resolves.toBeUndefined()
    expect(await getBotInstallation(installed.id)).toBeUndefined()
  })

  it("skips hooks for a local definition, which has no module", async () => {
    const row = await installBotFromCatalog({
      entry: entry({ definitionId: "local-1", source: "local" }),
      scope: { kind: "account" },
    })
    // Reaching here means no registry lookup or hook ran — a local row
    // installs with no plugin involvement at all.
    expect(row.definitionSource).toBe("local")
  })
})

it("preserves the caller's operation ID when cancelling accepted automation", async () => {
  register()
  const installed = await installBot({
    definitionId: "acme:digest",
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "account" },
  })
  const operationId: string = crypto.randomUUID()
  await controlBotAutomationLocally(installed.id, "cancel", undefined, operationId)
  expect((await getBotInstallation(installed.id))?.automationCancellations?.[operationId]).toEqual(
    []
  )
})

it("pauses intake without disabling and persists a per-trigger input choice", async () => {
  register(
    definition({
      triggers: [{ id: "in", kind: "interaction" }],
      requires: { credentials: [{ id: "chat", label: "Chat", optional: true }] },
    })
  )
  const installed = await installBot({
    definitionId: "acme:digest",
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "account" },
  })
  expect(await controlBotAutomation(installed.id, "pause")).toMatchObject({
    paused: true,
    status: "enabled",
  })
  expect(await controlBotAutomation(installed.id, "resume")).toMatchObject({
    paused: false,
    status: "enabled",
  })
  expect(await setBotInputSlot(installed.id, "in", "chat")).toMatchObject({
    triggerInputSlots: { in: "chat" },
  })
  await expect(setBotInputSlot(installed.id, "in", "unknown")).rejects.toMatchObject({
    code: "bot_credential_binding_invalid",
  })
  await expect(
    bindBotCredential(installed.id, "chat", { adapterId: "missing" })
  ).rejects.toMatchObject({ code: "bot_credential_binding_invalid" })
})

describe("changing the account a trigger listens on", () => {
  const PUSHED: PluginBotTriggerDef = {
    id: "pushed",
    kind: "event",
    source: "integration",
    types: ["push"],
    inputCredentialSlot: "repo",
  }
  const OPENED: PluginBotTriggerDef = { ...PUSHED, id: "opened", types: ["opened"] }
  const ASK: PluginBotTriggerDef = { id: "ask", kind: "interaction", inputCredentialSlot: "chat" }

  async function installed() {
    register(
      definition({
        triggers: [PUSHED, OPENED, ASK, { id: "nightly", kind: "schedule", cron: "0 9 * * *" }],
        requires: {
          credentials: [
            { id: "repo", label: "Repository" },
            { id: "other", label: "Other repository", optional: true },
            { id: "chat", label: "Chat", integration: "slack", optional: true },
          ],
        },
      })
    )
    await getDb().integrationAccounts.put({
      id: "iacc_2",
      pluginId: "acme",
      integrationId: "github",
      enabled: true,
    } as never)
    return installBot({
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      credentialBindings: {
        repo: { integrationAccountId: "iacc_1" },
        other: { integrationAccountId: "iacc_2" },
        chat: { adapterId: "adp_1" },
      },
      now: NOW,
    })
  }

  /** One accepted delivery of `trigger` that came in on `account`. */
  async function accept(
    installationId: string,
    trigger: PluginBotTriggerDef,
    record: string,
    status: BotDeliveryStatus = "pending",
    account = "iacc_1"
  ) {
    const row = await enqueueBotDelivery({
      envelope: buildBotEventEnvelope({
        source: trigger.kind === "interaction" ? "connector" : "integration",
        sourceRecordId: record,
        type: "push",
        installationId,
        triggerId: trigger.id,
        occurredAt: NOW,
        payload: {},
        binding:
          trigger.kind === "interaction"
            ? { adapterId: "adp_1", conversationKey: "slack:adp_1:C1" }
            : { integrationAccountId: account },
      }),
    })
    await getDb().botEventDeliveries.update(row.id, { status })
    return row.id
  }

  const statuses = async (ids: Record<string, string>) =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(ids).map(async ([name, id]) => [
          name,
          (await getDb().botEventDeliveries.get(id))?.status,
        ])
      )
    )

  it("does nothing at all when the setting is saved unchanged", async () => {
    const bot = await installed()
    await setBotInputSlot(bot.id, "pushed", "other")
    const before = await getBotInstallation(bot.id)
    const ids = {
      queued: await accept(bot.id, PUSHED, "queued", "pending", "iacc_2"),
      running: await accept(bot.id, PUSHED, "running", "running", "iacc_2"),
      failed: await accept(bot.id, PUSHED, "failed", "deadletter", "iacc_2"),
    }

    await setBotInputSlot(bot.id, "pushed", "other")
    await setBotInputSlot(bot.id, "opened", null)
    await bindBotCredential(bot.id, "other", { integrationAccountId: "iacc_2" })

    expect(await getBotInstallation(bot.id)).toEqual(before)
    expect(await statuses(ids)).toEqual({
      queued: "pending",
      running: "running",
      failed: "deadletter",
    })
  })

  it("says how much work a change would drop, and changes nothing until that is agreed", async () => {
    const bot = await installed()
    const ids = {
      queued: await accept(bot.id, PUSHED, "queued"),
      retrying: await accept(bot.id, PUSHED, "retrying", "failed"),
      running: await accept(bot.id, PUSHED, "running", "running"),
      waiting: await accept(bot.id, PUSHED, "waiting", "parked"),
    }
    const before = await statuses(ids)

    await expect(setBotInputSlot(bot.id, "pushed", "other")).rejects.toMatchObject({
      code: "bot_work_affected",
      work: { queued: 2, running: 1, waiting: 1 },
    })

    expect(await getBotInstallation(bot.id)).toEqual(bot)
    expect(await statuses(ids)).toEqual(before)
  })

  it("drops only the trigger's own undelivered work, once agreed", async () => {
    const bot = await installed()
    const ids = {
      queued: await accept(bot.id, PUSHED, "queued"),
      running: await accept(bot.id, PUSHED, "running", "running"),
      failed: await accept(bot.id, PUSHED, "failed", "deadletter"),
      otherTrigger: await accept(bot.id, OPENED, "opened"),
      otherRunning: await accept(bot.id, OPENED, "opened-running", "running"),
      chat: await accept(bot.id, ASK, "ask", "parked"),
    }

    const row = await setBotInputSlot(bot.id, "pushed", "other", { cancelAffectedWork: true })
    const later = await accept(bot.id, PUSHED, "later", "pending", "iacc_2")

    expect(row.triggerInputSlots).toEqual({ pushed: "other" })
    expect(await statuses({ ...ids, later })).toEqual({
      queued: "dismissed",
      running: "dismissed",
      failed: "deadletter",
      otherTrigger: "pending",
      otherRunning: "running",
      chat: "parked",
      later: "pending",
    })
  })

  it("needs no agreement when nothing is lost", async () => {
    const bot = await installed()
    const failed = await accept(bot.id, PUSHED, "failed", "deadletter")
    const other = await accept(bot.id, OPENED, "opened", "running")

    await setBotInputSlot(bot.id, "pushed", "other")

    expect(await statuses({ failed, other })).toEqual({ failed: "deadletter", other: "running" })
  })

  it("drops what came in on a rebound account and every run in progress", async () => {
    const bot = await installed()
    const ids = {
      pushed: await accept(bot.id, PUSHED, "queued"),
      chatQueued: await accept(bot.id, ASK, "chat-queued"),
      chatRunning: await accept(bot.id, ASK, "chat-running", "running"),
      failed: await accept(bot.id, PUSHED, "failed", "deadletter"),
    }
    const rebind = (options?: { cancelAffectedWork: boolean }) =>
      bindBotCredential(bot.id, "repo", { integrationAccountId: "iacc_2" }, options)

    await expect(rebind()).rejects.toMatchObject({ work: { queued: 1, running: 1, waiting: 0 } })
    await rebind({ cancelAffectedWork: true })

    expect(await statuses(ids)).toEqual({
      pushed: "dismissed",
      chatQueued: "pending",
      chatRunning: "dismissed",
      failed: "deadletter",
    })
  })

  it("counts all of it when clearing a slot switches the Bot off", async () => {
    const bot = await installed()
    const ids = {
      chat: await accept(bot.id, ASK, "chat"),
      failed: await accept(bot.id, ASK, "failed", "deadletter"),
    }

    await expect(bindBotCredential(bot.id, "repo", null)).rejects.toMatchObject({
      work: { queued: 1, running: 0, waiting: 0 },
    })
    const row = await bindBotCredential(bot.id, "repo", null, { cancelAffectedWork: true })

    expect(row.status).toBe("needs_setup")
    expect(await statuses(ids)).toEqual({ chat: "dismissed", failed: "deadletter" })
  })

  it("refuses a slot the trigger cannot listen on, at the write and at install", async () => {
    const bot = await installed()
    const invalid = { code: "bot_credential_binding_invalid", reason: "invalidInput" }

    // A chat trigger on the repository, and a repository trigger on the chat.
    await expect(setBotInputSlot(bot.id, "ask", "repo")).rejects.toMatchObject(invalid)
    await expect(setBotInputSlot(bot.id, "pushed", "chat")).rejects.toMatchObject(invalid)
    await expect(setBotInputSlot(bot.id, "nightly", "repo")).rejects.toBeInstanceOf(
      BotControlTargetMissingError
    )
    expect(await getBotInstallation(bot.id)).toEqual(bot)

    await expect(
      installBotFromCatalog({
        entry: entry({ triggers: [ASK], slots: [{ id: "repo", label: "Repository" }] }),
        scope: { kind: "account" },
        credentialBindings: { repo: { integrationAccountId: "iacc_1" } },
        triggerInputSlots: { ask: "repo" },
      })
    ).rejects.toMatchObject(invalid)
  })
})

it.each(["remote", "companion"])(
  "relays automation and input-slot controls only with advertised support: %s",
  async (kind) => {
    restoreRoute?.()
    let supported = false
    restoreRoute = __setBotWriteRouteDepsForTests({
      isRemoteHostActive: () => kind === "remote",
      hasLocalDatabase: () => false,
      activeHostFeatureManifest: () =>
        ({
          schemaVersion: 2,
          features: {
            "bots.control": { version: 1, operations: ["bot_installation_mutate"] },
            ...(supported
              ? { "bots.automation": { version: 1, operations: ["bot_installation_mutate"] } }
              : {}),
          },
          operations: [{ name: "bot_installation_mutate", healthy: true }],
        }) as never,
      getRuntimeSnapshot: (() => ({
        target: { kind: "companion" },
        connectionState: "online",
        vaultState: "unlocked",
        host: {
          compatible: true,
          operations: ["bot_installation_mutate"],
          grants: ["workspace.write"],
          ...(supported ? { botAutomation: true } : {}),
        },
      })) as never,
    })
    mockRelay.mockClear()
    for (const call of [
      () => controlBotAutomation("host", "pause"),
      () => setBotInputSlot("host", "in", "github"),
    ])
      await expect(call()).rejects.toMatchObject({ code: "bot_lifecycle_unavailable" })
    expect(mockRelay).not.toHaveBeenCalled()
    supported = true
    mockRelay.mockRejectedValueOnce(
      new Error(
        "Host: [bot_credential_binding_invalid:wrongAccount] Bot credential account does not match its slot"
      )
    )
    await expect(
      bindBotCredential("host", "github", { integrationAccountId: "wrong" })
    ).rejects.toMatchObject({ code: "bot_credential_binding_invalid", reason: "wrongAccount" })
    // How much work the Host would drop comes back as counts, and the answer to
    // that goes out as a flag.
    mockRelay.mockRejectedValueOnce(new Error("Host: [bot_work_affected:3:1:0] refused"))
    await expect(setBotInputSlot("host", "in", "github")).rejects.toMatchObject({
      code: "bot_work_affected",
      work: { queued: 3, running: 1, waiting: 0 },
    })
    mockRelay.mockResolvedValue({ id: "host", status: "enabled", credentialBindings: {} })
    for (const change of [
      () => setBotInputSlot("host", "in", "github", { cancelAffectedWork: true }),
      () => bindBotCredential("host", "gh", null, { cancelAffectedWork: true }),
    ]) {
      await change()
      expect(mockRelay).toHaveBeenLastCalledWith(
        "bot_installation_mutate",
        expect.objectContaining({ cancelAffectedWork: true }),
        expect.any(Object)
      )
    }
    await controlBotAutomation("host", "cancel", "delivery")
    expect(mockRelay).toHaveBeenLastCalledWith(
      "bot_installation_mutate",
      expect.objectContaining({
        operation: "automation",
        installationId: "host",
        action: "cancel",
        deliveryId: "delivery",
        operationId: expect.any(String),
      }),
      expect.any(Object)
    )
    await setBotInputSlot("host", "in", "github")
    expect(mockRelay).toHaveBeenLastCalledWith(
      "bot_installation_mutate",
      expect.objectContaining({
        operation: "input_slot",
        installationId: "host",
        triggerId: "in",
        slotId: "github",
      }),
      expect.any(Object)
    )
    await setBotInputSlot("host", "in", null)
    expect(mockRelay).toHaveBeenLastCalledWith(
      "bot_installation_mutate",
      expect.objectContaining({ operation: "input_slot", slotId: null }),
      expect.any(Object)
    )
  }
)
