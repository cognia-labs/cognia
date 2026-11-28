/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { getDb, __resetDbForTesting } from "@/lib/db/schema"
import {
  ensureChatSurface,
  getChatSurface,
  markChatSurfaceSynced,
} from "@/lib/db/lark-chat-surfaces"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { resyncLarkChatSurfaces, sweepLarkChatSurfaces } from "./surface-sweep"

const ADAPTER_ID = "lark-sweep-1"

function adapterRow(settings: Record<string, unknown>) {
  return { id: ADAPTER_ID, platform: "lark", settings } as unknown as AdapterInstanceRow
}

const ctx = { adapterId: ADAPTER_ID, resolveCreds: async () => ({ appId: "cli", appSecret: "s" }) }

async function seedPending() {
  await ensureChatSurface({
    adapterId: ADAPTER_ID,
    chatId: "oc_a",
    surfaceType: "chat_tab",
    urlVersion: 1,
  })
  await ensureChatSurface({
    adapterId: ADAPTER_ID,
    chatId: "oc_b",
    surfaceType: "group_menu",
    urlVersion: 1,
  })
}

describe("sweepLarkChatSurfaces", () => {
  beforeEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })
  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })

  it("skips seeding and returns zero counts when both surface flags are off and nothing is due", async () => {
    const seed = jest.fn(async () => ({ chats: 0, seeded: 0 }))
    const listDue = jest.fn(async () => [])
    const counts = await sweepLarkChatSurfaces(ctx, {
      getAdapter: jest.fn(async () => adapterRow({ larkChatTab: false, larkGroupMenu: false })),
      seed,
      listDue,
    } as never)
    expect(counts).toEqual({ synced: 0, errors: 0, skipped: 0 })
    expect(seed).not.toHaveBeenCalled()
    expect(listDue).toHaveBeenCalledWith(ADAPTER_ID)
  })

  it("retries due withdrawal for disabled surfaces that still have a platformSurfaceId (F10)", async () => {
    await ensureChatSurface({
      adapterId: ADAPTER_ID,
      chatId: "oc_disabled",
      surfaceType: "chat_tab",
      urlVersion: 1,
    })
    const existing = await getChatSurface(ADAPTER_ID, "oc_disabled", "chat_tab")
    await getDb().larkChatSurfaces.put({
      ...existing!,
      platformSurfaceId: "tab_leftover",
      status: "error",
      nextAttemptAt: 0,
    })
    const removeSurface = jest.fn(async () => true)
    const seed = jest.fn(async () => ({ chats: 0, seeded: 0 }))
    const counts = await sweepLarkChatSurfaces(ctx, {
      getAdapter: jest.fn(async () => adapterRow({ larkChatTab: false, larkGroupMenu: false })),
      seed,
      removeSurface,
    } as never)
    expect(seed).not.toHaveBeenCalled()
    expect(removeSurface).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ chatId: "oc_disabled", platformSurfaceId: "tab_leftover" })
    )
    expect(counts).toEqual({ synced: 1, errors: 0, skipped: 0 })
  })

  it("routes due rows to the reconciler matching their surfaceType", async () => {
    await seedPending()
    const reconcileTab = jest.fn(async () => "synced" as const)
    const reconcileMenu = jest.fn(async () => "error" as const)
    const counts = await sweepLarkChatSurfaces(ctx, {
      getAdapter: jest.fn(async () => adapterRow({ larkChatTab: true, larkGroupMenu: true })),
      reconcileTab,
      reconcileMenu,
    } as never)
    expect(reconcileTab).toHaveBeenCalledWith(ctx, "oc_a", expect.anything())
    expect(reconcileMenu).toHaveBeenCalledWith(ctx, "oc_b", expect.anything())
    expect(counts).toEqual({ synced: 1, errors: 1, skipped: 0 })
  })

  it("skips surface types whose flag is off while running the enabled one", async () => {
    await seedPending()
    const reconcileTab = jest.fn(async () => "synced" as const)
    const reconcileMenu = jest.fn(async () => "synced" as const)
    const counts = await sweepLarkChatSurfaces(ctx, {
      getAdapter: jest.fn(async () => adapterRow({ larkChatTab: true, larkGroupMenu: false })),
      reconcileTab,
      reconcileMenu,
    } as never)
    expect(reconcileTab).toHaveBeenCalledTimes(1)
    expect(reconcileMenu).not.toHaveBeenCalled()
    expect(counts).toEqual({ synced: 1, errors: 0, skipped: 1 })
  })

  it("resync re-arms synced rows back to pending and sweeps them", async () => {
    await seedPending()
    await markChatSurfaceSynced(ADAPTER_ID, "oc_a", "chat_tab")
    const reconcileTab = jest.fn(async () => "synced" as const)
    const reconcileMenu = jest.fn(async () => "synced" as const)
    await resyncLarkChatSurfaces(ctx, {
      getAdapter: jest.fn(async () => adapterRow({ larkChatTab: true, larkGroupMenu: true })),
      reconcileTab,
      reconcileMenu,
    } as never)
    // The freshly-synced row was re-armed and reconciled again.
    expect(reconcileTab).toHaveBeenCalledWith(ctx, "oc_a", expect.anything())
    const rearmed = await getChatSurface(ADAPTER_ID, "oc_a", "chat_tab")
    expect(rearmed?.status).toBe("pending")
  })

  it("seeds before selecting, so a chat with no row yet still gets reconciled", async () => {
    // The regression this guards: `listDueChatSurfaces` only sees rows that
    // already exist, so without a seed pass a chat the bot was already in when
    // the flag flipped would never get a surface.
    const seed = jest.fn(async () => {
      await ensureChatSurface({
        adapterId: ADAPTER_ID,
        chatId: "oc_discovered",
        surfaceType: "chat_tab",
        urlVersion: 1,
      })
      return { chats: 1, seeded: 1 }
    })
    const reconcileTab = jest.fn(async () => "synced" as const)

    const counts = await sweepLarkChatSurfaces(ctx, {
      getAdapter: async () => adapterRow({ larkChatTab: true, larkGroupMenu: false }),
      seed,
      reconcileTab,
    })

    expect(seed).toHaveBeenCalledWith({ adapterId: ADAPTER_ID, resolveCreds: ctx.resolveCreds })
    expect(reconcileTab).toHaveBeenCalledWith(ctx, "oc_discovered", {})
    expect(counts.synced).toBe(1)
  })

  it("keeps reconciling known rows when seeding fails", async () => {
    await seedPending()
    const reconcileTab = jest.fn(async () => "synced" as const)

    const counts = await sweepLarkChatSurfaces(ctx, {
      getAdapter: async () => adapterRow({ larkChatTab: true, larkGroupMenu: false }),
      seed: jest.fn(async () => {
        throw new Error("missing im:chat:readonly")
      }),
      reconcileTab,
    })

    expect(reconcileTab).toHaveBeenCalledWith(ctx, "oc_a", {})
    expect(counts.synced).toBe(1)
  })

  it("counts a blocked reconcile as an error rather than a skip", async () => {
    await seedPending()
    const counts = await sweepLarkChatSurfaces(ctx, {
      getAdapter: async () => adapterRow({ larkChatTab: true, larkGroupMenu: false }),
      seed: jest.fn(async () => ({ chats: 0, seeded: 0 })),
      reconcileTab: jest.fn(async () => "blocked" as const),
    })
    // The seeded group_menu row is skipped (its flag is off); the chat_tab row
    // is blocked, which must land in `errors` so the settings card reports it.
    expect(counts).toEqual({ synced: 0, errors: 1, skipped: 1 })
  })
})
