/** @jest-environment jsdom */

import type { AppSettings } from "@cognia/agent-config-types"
import type { UserProviderSettings } from "@cognia/provider-types/provider"

import { getDb } from "@/lib/db/schema"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { useSettingsStore } from "@/stores/settings/settings-store"

import { configuredAddress } from "./connection"
import {
  applyProviderEndpoint,
  collectProviderEndpointCandidates,
  rollbackProviderEndpoint,
  compareProviderEndpointsFree,
  extractCcswitchProviderEndpoints,
} from "./endpoints"
import type { ProviderDiagnosticError } from "./error"

const fixture = createRecreatedDbTestFixture()
beforeAll(fixture.initialize)
afterAll(fixture.dispose)
beforeEach(async () => {
  await fixture.restore()
  useSettingsStore.setState({ settings: null, loaded: false, loadFailed: false, loadError: null })
})

describe("provider diagnostic endpoints", () => {
  it("imports only matching read-only CCSwitch endpoints and drops URL secrets", () => {
    expect(
      extractCcswitchProviderEndpoints("anthropic", [
        {
          id: "claude-relay",
          name: "Claude Relay",
          kind: "claude",
          baseUrl: "https://relay.example/v1?token=secret",
          apiKey: "never-export",
        },
        { id: "codex", name: "Codex", kind: "codex", baseUrl: "https://openai.example/v1" },
        { id: "bad", name: "Claude Bad", kind: "claude", baseUrl: "https://user:pass@bad.example" },
      ])
    ).toEqual(["https://relay.example/v1"])
  })

  it("accepts only explicit sources, removes secrets, and de-duplicates URLs", () => {
    expect(
      collectProviderEndpointCandidates({
        providerId: "openai",
        current: "https://api.openai.com/v1?token=secret",
        catalog: ["https://api.openai.com/v1"],
        user: ["https://relay.example.com/v1"],
        ccswitch: ["https://relay.example.com/v1/"],
      })
    ).toEqual([
      expect.objectContaining({ source: "current", url: "https://api.openai.com/v1" }),
      expect.objectContaining({ source: "user", url: "https://relay.example.com/v1" }),
    ])
  })

  it("ranks free comparison by reachability and only recommends authenticated capability checks", async () => {
    const results = await compareProviderEndpointsFree(
      [
        {
          id: "slow",
          providerId: "openai",
          endpoint: "https://slow.example.com/v1",
          credentialFingerprint: "credential:primary",
          capability: "probe",
          credentials: { protocol: "openai", apiKey: "secret" },
        },
        {
          id: "fast-unverified",
          providerId: "openai",
          endpoint: "https://fast.example.com/v1",
          credentialFingerprint: "credential:primary",
          capability: "probe",
          credentials: { protocol: "openai", apiKey: "secret" },
        },
      ],
      {
        probe: async (target) =>
          target.id === "slow"
            ? { reachable: true, authenticated: true, capabilityVerified: true, durationMs: 40 }
            : { reachable: true, authenticated: false, capabilityVerified: false, durationMs: 5 },
      }
    )

    expect(results.map((result) => result.targetId)).toEqual(["fast-unverified", "slow"])
    expect(results.find((result) => result.recommended)?.targetId).toBe("slow")
  })
})

describe("a free comparison without the key", () => {
  it("keeps only whether the address answers, and never recommends it", async () => {
    const [row] = await compareProviderEndpointsFree(
      [
        {
          id: "relay",
          providerId: "openai",
          endpoint: "https://relay.example/v1",
          credentialFingerprint: "credential:openai:none",
          capability: "probe",
          credentials: { protocol: "openai" },
          withoutKey: true,
        },
      ],
      {
        probe: async () => ({
          reachable: true,
          authenticated: false,
          capabilityVerified: true,
          durationMs: 7,
          httpStatus: 401,
          failure: { code: "authentication", retryable: false, message: "rejected" },
        }),
      }
    )
    expect(row).toEqual({
      targetId: "relay",
      endpoint: "https://relay.example/v1",
      withoutKey: true,
      recommended: false,
      probe: { reachable: true, durationMs: 7, httpStatus: 401, capabilityVerified: false },
    })
  })
})

describe("moving a provider to another address", () => {
  const OFFICIAL = configuredAddress("openai", undefined)!

  const loadRow = async (row: Partial<UserProviderSettings>, more: Partial<AppSettings> = {}) => {
    await saveSettings({
      providerSettings: {
        openai: { providerId: "openai", enabled: true, defaultModel: "gpt-5.4", ...row },
      },
      ...more,
    })
    await useSettingsStore.getState().load()
  }
  const storedRow = async () => (await getSettings()).providerSettings?.openai

  const codeOf = (run: Promise<unknown>) =>
    run.then(
      () => "resolved",
      (error: ProviderDiagnosticError) => error.code
    )

  it("leaves the provider's own address, which no row spells out, and comes back to it", async () => {
    await loadRow({ apiKey: "sk-own" })

    const change = await applyProviderEndpoint({
      providerId: "openai",
      endpoint: "https://api.openai.com/v2",
      expectedCurrentEndpoint: OFFICIAL,
    })
    expect((await storedRow())?.baseURL).toBe("https://api.openai.com/v2")
    expect(await getDb().providerEndpointChanges.get(change.id)).toEqual(change)

    await rollbackProviderEndpoint(change.id)
    expect((await storedRow())?.baseURL).toBeUndefined()
    expect((await getDb().providerEndpointChanges.get(change.id))?.rolledBackAt).toBeDefined()
  })

  it("does not take a trailing slash or a space for a change", async () => {
    await loadRow({ apiKey: "sk-own", baseURL: " https://gw.example/v1/ " })
    await applyProviderEndpoint({
      providerId: "openai",
      endpoint: "https://gw.example/v2",
      expectedCurrentEndpoint: "https://gw.example/v1/",
    })
    expect((await storedRow())?.baseURL).toBe("https://gw.example/v2")
  })

  it("drops the models the old address listed", async () => {
    await loadRow({
      baseURL: "https://gw.example/v1",
      discoveredModels: [{ id: "only-on-v1" }],
      discoveredModelsLastFetched: 1,
    })
    await applyProviderEndpoint({
      providerId: "openai",
      endpoint: "https://gw.example/v2",
      expectedCurrentEndpoint: "https://gw.example/v1",
    })
    const row = await storedRow()
    expect(row?.discoveredModels).toBeUndefined()
    expect(row?.discoveredModelsLastFetched).toBeUndefined()
  })

  it("moves a custom provider in its own row", async () => {
    await loadRow(
      {},
      {
        customProviders: [
          {
            id: "mine",
            providerId: "mine",
            isCustom: true,
            customName: "Mine",
            name: "Mine",
            apiProtocol: "openai",
            models: ["m"],
            customModels: ["m"],
            defaultModel: "m",
            enabled: true,
            baseURL: "https://gw.example/v1",
          },
        ],
      }
    )
    await applyProviderEndpoint({
      providerId: "mine",
      endpoint: "https://gw.example/v2",
      expectedCurrentEndpoint: "https://gw.example/v1",
    })
    const settings = await getSettings()
    expect(settings.customProviders?.[0].baseURL).toBe("https://gw.example/v2")
    expect(settings.providerSettings?.mine?.baseURL).toBeUndefined()
  })

  it("does not overwrite an address that was edited in the meantime", async () => {
    await loadRow({ baseURL: "https://gw.example/v1" })
    const change = await applyProviderEndpoint({
      providerId: "openai",
      endpoint: "https://gw.example/v2",
      expectedCurrentEndpoint: "https://gw.example/v1",
    })
    await useSettingsStore
      .getState()
      .setProviderConfig("openai", { baseURL: "https://gw.example/mine" })

    await expect(codeOf(rollbackProviderEndpoint(change.id))).resolves.toBe("address-changed")
    await expect(
      codeOf(
        applyProviderEndpoint({
          providerId: "openai",
          endpoint: "https://gw.example/v3",
          expectedCurrentEndpoint: "https://gw.example/v2",
        })
      )
    ).resolves.toBe("address-changed")
    expect((await storedRow())?.baseURL).toBe("https://gw.example/mine")
    expect((await getDb().providerEndpointChanges.get(change.id))?.rolledBackAt).toBeUndefined()
  })

  it("does not take a key to a server it was not entered for", async () => {
    await loadRow({ apiKey: "sk-own" })
    await expect(
      codeOf(
        applyProviderEndpoint({
          providerId: "openai",
          endpoint: "https://relay.example/v1",
          expectedCurrentEndpoint: OFFICIAL,
        })
      )
    ).resolves.toBe("key-for-other-address")
    const row = await storedRow()
    expect(row?.baseURL).toBeUndefined()
    expect(await getDb().providerEndpointChanges.count()).toBe(0)
  })
})
