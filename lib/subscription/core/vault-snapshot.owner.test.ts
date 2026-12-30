import { activateAccountDatabase } from "@/lib/db/schema"
import { transport } from "@/lib/tauri"
import {
  applyVaults,
  captureVaultOwner,
  snapshotCustomSubscriptionProviders,
  snapshotVaults,
} from "./vault-snapshot"
import { SubscriptionAccountChangedError } from "./transport"
import type {
  Account,
  ProviderId,
  ProviderVault,
} from "@cognia/plugin-contract/types/subscription/index"

jest.mock("@/lib/tauri", () => ({ transport: { call: jest.fn() } }))
jest.mock("@/lib/subscription/retry/failover", () => ({ clearCredentialBlocks: jest.fn() }))
const accountState: { unlockedAccountId: string | null } = { unlockedAccountId: "local_a" }
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: { getState: () => accountState },
}))
const upsertCustomProvider = jest.fn(async () => undefined)
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: { getState: () => ({ settings: {}, upsertCustomProvider }) },
}))

const call = transport.call as jest.MockedFunction<typeof transport.call>
/** Every vault call the run made, as `<command>@<local account>`. */
const calls: string[] = []
/** Runs after the numbered vault call has been answered. */
let afterCall: (count: number) => void = () => {}

function switchTo(localAccountId: string) {
  accountState.unlockedAccountId = localAccountId
  activateAccountDatabase(localAccountId)
}

function account(id: string): Account {
  return {
    id,
    credential: { provider: "opencode-zen", accessToken: "sk", storedAtMs: 0 },
    createdAtMs: 0,
    lastUsedAtMs: 0,
  } as Account
}

const PRESET = { id: "p1", label: "Relay", baseUrl: "https://r.example" }
const vault = (id: string): ProviderVault => ({
  schemaVersion: 4,
  accounts: [account(`${id}-1`), account(`${id}-2`)],
  activeAccountId: `${id}-1`,
  presets: [PRESET],
  defaultPresetId: "p1",
})
const BACKUP: Partial<Record<ProviderId, ProviderVault>> = {
  codex: vault("codex"),
  opencode: vault("opencode"),
}

beforeEach(() => {
  calls.length = 0
  afterCall = () => {}
  upsertCustomProvider.mockClear()
  switchTo("local_a")
  call.mockImplementation(async (command: string, args?: unknown) => {
    const { localAccountId, accountId } = args as { localAccountId: string; accountId?: string }
    calls.push(`${command}@${localAccountId}`)
    const answers: Record<string, unknown> = {
      subscription_list_provider_ids: ["codex", "opencode"],
      subscription_list_accounts: [{ id: `${localAccountId}-1` }, { id: `${localAccountId}-2` }],
      subscription_get_account: account(accountId ?? ""),
      subscription_get_active: { activeAccountId: `${localAccountId}-1`, env: [] },
      subscription_list_presets: [PRESET],
      subscription_get_preset: PRESET,
    }
    const answer = answers[command]
    afterCall(calls.length)
    return answer as never
  })
})

/** How many vault calls an undisturbed run makes. */
async function countCalls(run: () => Promise<unknown>): Promise<number> {
  await run()
  const total = calls.length
  calls.length = 0
  return total
}

describe("a backup belongs to the account it started in", () => {
  it("never mixes two accounts, whichever call the switch lands on", async () => {
    const total = await countCalls(() => snapshotVaults(captureVaultOwner()))
    expect(total).toBeGreaterThan(8)
    for (let at = 1; at <= total; at += 1) {
      switchTo("local_a")
      calls.length = 0
      afterCall = (count) => {
        if (count === at) switchTo("local_b")
      }
      await expect(snapshotVaults(captureVaultOwner())).rejects.toThrow(
        SubscriptionAccountChangedError
      )
      expect(calls.filter((entry) => !entry.endsWith("@local_a"))).toEqual([])
    }
  })

  it("refuses a switch that was switched back, because settings may have moved", async () => {
    const owner = captureVaultOwner()
    switchTo("local_b")
    switchTo("local_a")
    await expect(snapshotVaults(owner)).rejects.toThrow(SubscriptionAccountChangedError)
    await expect(snapshotCustomSubscriptionProviders(owner)).rejects.toThrow(
      SubscriptionAccountChangedError
    )
  })
})

describe("a restore belongs to the account it started in", () => {
  it("never writes to the account switched to, whichever call the switch lands on", async () => {
    const total = await countCalls(() => applyVaults(BACKUP, undefined, captureVaultOwner()))
    expect(total).toBe(10)
    // After the last write there is nothing left to refuse.
    for (let at = 1; at < total; at += 1) {
      switchTo("local_a")
      calls.length = 0
      afterCall = (count) => {
        if (count === at) switchTo("local_b")
      }
      await expect(applyVaults(BACKUP, undefined, captureVaultOwner())).rejects.toThrow(
        SubscriptionAccountChangedError
      )
      expect(calls).toHaveLength(at)
      expect(calls.filter((entry) => !entry.endsWith("@local_a"))).toEqual([])
    }
  })

  it("writes nothing at all when the preview outlived its account", async () => {
    const owner = captureVaultOwner()
    switchTo("local_b")
    const custom = {
      id: "relay",
      name: "Relay",
      baseUrl: "https://relay.example/v1",
      protocol: "openai" as const,
      models: ["m"],
    }
    await expect(applyVaults(BACKUP, [custom], owner)).rejects.toThrow(
      SubscriptionAccountChangedError
    )
    expect(calls).toEqual([])
    expect(upsertCustomProvider).not.toHaveBeenCalled()
  })

  it("stops between two custom providers when the account changes", async () => {
    const custom = (id: string) => ({
      id,
      name: id,
      baseUrl: "https://relay.example/v1",
      protocol: "openai" as const,
      models: ["m"],
    })
    upsertCustomProvider.mockImplementationOnce(async () => switchTo("local_b") as undefined)
    await expect(
      applyVaults(BACKUP, [custom("relay-1"), custom("relay-2")], captureVaultOwner())
    ).rejects.toThrow(SubscriptionAccountChangedError)
    expect(upsertCustomProvider).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([])
  })
})
