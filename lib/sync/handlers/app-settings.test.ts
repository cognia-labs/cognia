/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import Dexie from "dexie"

import { getDb } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import type { Transport } from "@/lib/tauri/transport-types"
import type { SyncDelta } from "../types"

import { syncAppSettings, CROSS_PLATFORM_SETTING_KEYS } from "./app-settings"
import { RETRIEVAL_CONTENT_PROTOCOL_VERSION } from "./base"

function makeTransport(delta: SyncDelta<{ id: string }>): Transport {
  return {
    call: jest.fn(async () => delta) as unknown as Transport["call"],
    subscribe: jest.fn(() => () => {}) as unknown as Transport["subscribe"],
  }
}

describe("syncAppSettings", () => {
  beforeEach(async () => {
    await getDb().settings.clear()
  })

  it("calls sync_pull with table=settings", async () => {
    const tx = makeTransport({ rows: [], deleted_ids: [], next_since: 4 })
    const out = await syncAppSettings(tx, { since: 0 })
    expect(tx.call).toHaveBeenCalledWith("sync_pull", {
      table: "settings",
      since: 0,
      content_protocol_version: RETRIEVAL_CONTENT_PROTOCOL_VERSION,
    })
    expect(out.ok).toBe(true)
  })

  it("writes the cross-platform fields from the delta", async () => {
    const tx = makeTransport({
      rows: [{ id: "singleton", theme: "dark" } as never],
      deleted_ids: [],
      next_since: 7,
    })
    const out = await syncAppSettings(tx, { since: 0 })
    expect(out.ok).toBe(true)
    expect((await getDb().settings.get("singleton"))?.theme).toBe("dark")
  })

  it("mirrors and clears the Host's AI SDK policy for paired thread controls", async () => {
    const aiSdkRuntime = { engineMode: "minimal", minimalDisabled: true, bashMaxTimeoutMs: 60_000 }
    for (const value of [aiSdkRuntime, null]) {
      const tx = makeTransport({
        rows: [{ id: "singleton", aiSdkRuntime: value } as never],
        deleted_ids: [],
        next_since: 7,
      })
      expect((await syncAppSettings(tx, { since: 0 })).ok).toBe(true)
      expect((await getDb().settings.get("singleton"))?.aiSdkRuntime).toEqual(value ?? undefined)
    }
  })

  it("takes the Host's aliases over the ones this device had", async () => {
    const mapping = (alias: string) => ({
      id: alias,
      alias,
      providers: [{ providerId: "openai", modelId: "gpt-4o-mini" }],
      distribution: "priority" as const,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    })
    await getDb().settings.put({ id: "singleton", modelMappings: [mapping("mine")] } as never)
    const tx = makeTransport({
      rows: [{ id: "singleton", modelMappings: [mapping("drafts")] } as never],
      deleted_ids: [],
      next_since: 7,
    })
    expect((await syncAppSettings(tx, { since: 0 })).ok).toBe(true)
    expect((await getDb().settings.get("singleton"))?.modelMappings).toEqual([mapping("drafts")])
  })

  it("keeps a fresh phone in system mode when its first settings row comes from the host", async () => {
    const languages = jest.spyOn(navigator, "languages", "get").mockReturnValue(["zh-CN"])
    try {
      await syncAppSettings(
        makeTransport({
          rows: [{ id: "singleton", language: "en", languageMode: "manual" } as never],
          deleted_ids: [],
          next_since: 7,
        }),
        { since: 0 }
      )
      // The row keeps the Host's shared language as it came; this phone follows
      // its own system, which a read resolves (`lib/db/settings.ts`).
      expect(await getDb().settings.get("singleton")).toMatchObject({
        language: "en",
        languageMode: "system",
      })
      expect((await getSettings()).language).toBe("zh-CN")
    } finally {
      languages.mockRestore()
    }
  })

  it("drops a key the Host sent as cleared, and keeps one it did not send", async () => {
    // A Host clears an optional key (an appearance reset drops the colour
    // preset) by sending `null`: JSON cannot carry `undefined`.
    await getDb().settings.put({
      id: "singleton",
      colorTheme: "ocean",
      accentColor: "#123456",
      theme: "dark",
    } as never)
    await syncAppSettings(
      makeTransport({
        rows: [{ id: "singleton", colorTheme: null, theme: "light", updatedAt: 9 } as never],
        deleted_ids: [],
        next_since: 9,
      }),
      { since: 0 }
    )
    const row = (await getDb().settings.get("singleton")) as unknown as Record<string, unknown>
    expect(row).not.toHaveProperty("colorTheme")
    expect(row).toMatchObject({ theme: "light", accentColor: "#123456" })
  })

  it("preserves legacy manual mode while accepting a synchronized explicit locale", async () => {
    await getDb().settings.put({ id: "singleton", language: "en" } as never)
    await syncAppSettings(
      makeTransport({
        rows: [{ id: "singleton", language: "zh-CN", languageMode: "system" } as never],
        deleted_ids: [],
        next_since: 7,
      }),
      { since: 0 }
    )
    expect(await getDb().settings.get("singleton")).toMatchObject({
      language: "zh-CN",
      languageMode: "manual",
    })
  })

  it("merges only cross-platform fields, preserving device-local ones", async () => {
    await getDb().settings.put({
      id: "singleton",
      alwaysAllowTools: [],
      builtinTools: {},
      apiKey: "phone-secret",
      theme: "light",
    } as never)

    const tx = makeTransport({
      rows: [
        { id: "singleton", theme: "dark", defaultModel: "opus", apiKey: "desktop-key" } as never,
      ],
      deleted_ids: [],
      next_since: 10,
    })
    await syncAppSettings(tx, { since: 0 })

    const row = await getDb().settings.get("singleton")
    expect(row?.theme).toBe("dark") // allowlisted → applied
    expect(row?.defaultModel).toBe("opus") // allowlisted → applied
    expect(row?.apiKey).toBe("phone-secret") // device-local → preserved
  })

  it("no-ops on an empty delta (settings already warm)", async () => {
    await getDb().settings.put({ id: "singleton", theme: "light" } as never)
    const out = await syncAppSettings(makeTransport({ rows: [], deleted_ids: [], next_since: 0 }), {
      since: 5,
    })
    expect(out.ok).toBe(true)
    expect((await getDb().settings.get("singleton"))?.theme).toBe("light")
  })

  it("excludes device-local keys from the cross-platform allowlist", () => {
    expect(CROSS_PLATFORM_SETTING_KEYS).toContain("theme")
    expect(CROSS_PLATFORM_SETTING_KEYS).not.toContain("apiKey" as never)
    expect(CROSS_PLATFORM_SETTING_KEYS).not.toContain("defaultWorkingDir" as never)
  })

  it("mirrors transport config down so a self-hosted signaling server reaches this client", () => {
    // These used to be writable up and never mirrored down, so the client read
    // its own empty copy, fell back to the public default, and could not reach
    // an operator's own signaling server or TURN relay at all.
    expect(CROSS_PLATFORM_SETTING_KEYS).toContain("signalingUrl")
    expect(CROSS_PLATFORM_SETTING_KEYS).toContain("iceServers")
    expect(CROSS_PLATFORM_SETTING_KEYS).toContain("turnServers")
    expect(CROSS_PLATFORM_SETTING_KEYS).toContain("remoteBrowserEnabled")
  })

  describe("with an edit still in the outbound queue", () => {
    async function queue(status: string, patch: Record<string, unknown>) {
      await getDb().mobileOutboundQueue.put({
        id: `job-${status}-${Object.keys(patch).join("-")}`,
        command: "app_settings_update",
        payload: { patch },
        status,
        attempts: 0,
        createdAt: 1,
        nextAttemptAt: 1,
        idempotencyKey: `idem-${status}-${Object.keys(patch).join("-")}`,
      } as never)
    }

    beforeEach(async () => {
      await getDb().mobileOutboundQueue.clear()
    })

    it("does not overwrite a key whose write has not reached the host yet", async () => {
      // Editing settings offline used to look broken: the local write landed,
      // the job queued, and the first pull after reconnecting replaced it with
      // the host's older value — so the UI snapped back, then changed again
      // once the queue drained.
      await getDb().settings.put({ id: "singleton", theme: "dark", fontScale: "lg" } as never)
      await queue("pending", { theme: "dark" })

      const tx = makeTransport({
        rows: [{ id: "singleton", theme: "light", fontScale: "sm" } as never],
        deleted_ids: [],
        next_since: 20,
      })
      await syncAppSettings(tx, { since: 0 })

      const row = await getDb().settings.get("singleton")
      expect(row?.theme).toBe("dark") // in flight → left alone
      expect(row?.fontScale).toBe("sm") // untouched by the queue → mirrored
    })

    it.each(["sending", "failed"])("also masks a %s write", async (status) => {
      await getDb().settings.put({ id: "singleton", theme: "dark" } as never)
      await queue(status, { theme: "dark" })

      await syncAppSettings(
        makeTransport({
          rows: [{ id: "singleton", theme: "light" } as never],
          deleted_ids: [],
          next_since: 20,
        }),
        { since: 0 }
      )
      expect((await getDb().settings.get("singleton"))?.theme).toBe("dark")
    })

    it.each(["sent", "deadlettered"])(
      "lets the host value land once the write is %s",
      async (status) => {
        // `sent` already reached the host, so its delta is the newer truth.
        // `deadlettered` will never be retried — masking it forever would pin
        // this client to a value the host is never going to hold.
        await getDb().settings.put({ id: "singleton", theme: "dark" } as never)
        await queue(status, { theme: "dark" })

        await syncAppSettings(
          makeTransport({
            rows: [{ id: "singleton", theme: "light" } as never],
            deleted_ids: [],
            next_since: 20,
          }),
          { since: 0 }
        )
        expect((await getDb().settings.get("singleton"))?.theme).toBe("light")
      }
    )

    it("holds the cursor below a row it masked, so a refused write is caught up", async () => {
      // The cursor used to move past the masked row. When the write was then
      // dead-lettered, a normal pull from the saved cursor answered empty and
      // the phone kept a value the Host never took.
      await getDb().settings.put({ id: "singleton", theme: "dark" } as never)
      await queue("pending", { theme: "dark" })
      const host = {
        call: jest.fn(async (_name: string, args: { since: number }) => ({
          rows: args.since < 20 ? [{ id: "singleton", theme: "light", updatedAt: 20 }] : [],
          deleted_ids: [],
          next_since: Math.max(args.since, 20),
        })),
        subscribe: jest.fn(() => () => {}),
      } as unknown as Transport
      const masked = await syncAppSettings(host, { since: 0 })
      if (!masked.ok) throw new Error("expected a successful pull")
      expect(masked.result.nextSince).toBeLessThan(20)
      expect((await getDb().settings.get("singleton"))?.theme).toBe("dark")

      await getDb().mobileOutboundQueue.update("job-pending-theme", { status: "deadlettered" })
      const caughtUp = await syncAppSettings(host, { since: masked.result.nextSince })
      if (!caughtUp.ok) throw new Error("expected a successful pull")
      expect((await getDb().settings.get("singleton"))?.theme).toBe("light")
      expect(caughtUp.result.nextSince).toBe(20)
    })

    it("ignores queued jobs that are not settings writes", async () => {
      await getDb().settings.put({ id: "singleton", theme: "dark" } as never)
      await getDb().mobileOutboundQueue.put({
        id: "job-other",
        command: "workflow_trigger_manual",
        payload: { patch: { theme: "whatever" } },
        status: "pending",
        attempts: 0,
        createdAt: 1,
        nextAttemptAt: 1,
        idempotencyKey: "idem-other",
      } as never)

      await syncAppSettings(
        makeTransport({
          rows: [{ id: "singleton", theme: "light" } as never],
          deleted_ids: [],
          next_since: 20,
        }),
        { since: 0 }
      )
      expect((await getDb().settings.get("singleton"))?.theme).toBe("light")
    })
  })
})

it("rejects cancellation after asynchronous merge preparation", async () => {
  const table = getDb().settings
  let current = true
  const read = jest.spyOn(table, "get").mockImplementation(() =>
    Dexie.Promise.resolve().then(() => {
      current = false
      return undefined
    })
  )
  const write = jest.spyOn(table, "put")
  const assertCurrent = () => {
    if (!current) throw new Error("scope cancelled")
  }
  try {
    expect(
      (
        await syncAppSettings(
          makeTransport({
            rows: [{ id: "singleton", theme: "dark" } as never],
            deleted_ids: [],
            next_since: 1,
          }),
          { since: 0, assertCurrent }
        )
      ).ok
    ).toBe(false)
    expect(read).toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  } finally {
    read.mockRestore()
    write.mockRestore()
  }
})

it("seals synced TURN credentials into secure storage instead of writing plaintext into Dexie (F31)", async () => {
  const { __setTurnCredentialBackend, isKeyringSentinel, resolveTurnServerCredentials } =
    await import("@/lib/credentials/turn-credentials")
  const stored = new Map<string, { username: string; credential: string }>()
  __setTurnCredentialBackend({
    save: async (k, v) => void stored.set(k, { ...v }),
    load: async (k) => (stored.has(k) ? { ...stored.get(k)! } : null),
    delete: async (k) => void stored.delete(k),
  })
  try {
    const outcome = await syncAppSettings(
      makeTransport({
        rows: [
          {
            id: "singleton",
            updatedAt: 42,
            turnServers: [
              {
                urls: "turn:relay.example:3478",
                username: "desktop-user",
                credential: "desktop-secret-turn-pass",
              },
            ],
          } as never,
        ],
        deleted_ids: [],
        next_since: 42,
      }),
      { since: 0 }
    )
    expect(outcome.ok).toBe(true)
    const rawRow = await getDb().settings.get("singleton")
    expect(JSON.stringify(rawRow)).not.toContain("desktop-secret-turn-pass")
    expect(JSON.stringify(rawRow)).not.toContain("desktop-user")
    expect(rawRow?.turnServers).toHaveLength(1)
    expect(isKeyringSentinel(String(rawRow?.turnServers?.[0]?.credential))).toBe(true)

    const resolved = await resolveTurnServerCredentials(rawRow!.turnServers!)
    expect(resolved).toEqual([
      {
        urls: "turn:relay.example:3478",
        username: "desktop-user",
        credential: "desktop-secret-turn-pass",
      },
    ])
  } finally {
    __setTurnCredentialBackend(null)
  }
})

describe("defaultModel / defaultProvider coherence in syncAppSettings", () => {
  it("applies defaultProvider together with defaultModel and rejects legacy external-agent markers", async () => {
    await getDb().settings.put({
      id: "singleton",
      defaultModel: "claude-sonnet-4-6",
      defaultProvider: "anthropic",
      updatedAt: 1,
    } as never)

    await syncAppSettings(
      makeTransport({
        rows: [
          {
            id: "singleton",
            defaultModel: "gpt-5.4",
            defaultProvider: "openai",
            updatedAt: 10,
          } as never,
        ],
        deleted_ids: [],
        next_since: 10,
      }),
      { since: 1 }
    )
    const synced = await getSettings()
    expect(synced.defaultModel).toBe("gpt-5.4")
    expect(synced.defaultProvider).toBe("openai")

    // Legacy external-agent marker must never overwrite local built-in default pair
    await syncAppSettings(
      makeTransport({
        rows: [
          {
            id: "singleton",
            defaultModel: "commandcode/x",
            defaultProvider: "cognia:external-agent:pi-local",
            updatedAt: 20,
          } as never,
        ],
        deleted_ids: [],
        next_since: 20,
      }),
      { since: 10 }
    )
    const afterMarker = await getSettings()
    expect(afterMarker.defaultModel).toBe("gpt-5.4")
    expect(afterMarker.defaultProvider).toBe("openai")
  })
})
