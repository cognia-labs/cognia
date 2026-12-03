/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { LarkApiError } from "@cognia/feishu-protocol"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { ensureChatSurface, getChatSurface } from "@/lib/db/lark-chat-surfaces"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { removeChatSurface, removeDisabledLarkSurfaces } from "./surface-removal"

const ADAPTER_ID = "lark-rm-1"
const ctx = { adapterId: ADAPTER_ID, resolveCreds: async () => ({ appId: "cli", appSecret: "s" }) }

function adapterRow(settings: Record<string, unknown>) {
  return { id: ADAPTER_ID, platform: "lark", settings } as unknown as AdapterInstanceRow
}

function makeDeps(overrides: Record<string, unknown> = {}) {
  return {
    request: jest.fn(async () => ({})),
    audit: jest.fn(async () => undefined),
    now: () => 1_700_000_000_000,
    ...overrides,
  } as never
}

async function seed(
  chatId: string,
  surfaceType: "chat_tab" | "group_menu",
  platformSurfaceId?: string
) {
  await ensureChatSurface({ adapterId: ADAPTER_ID, chatId, surfaceType, urlVersion: 1 })
  if (platformSurfaceId) {
    const row = await getChatSurface(ADAPTER_ID, chatId, surfaceType)
    await getDb().larkChatSurfaces.put({ ...row!, platformSurfaceId, status: "synced" })
  }
}

describe("removeChatSurface", () => {
  it.each(["chat_tab", "group_menu"] as const)(
    "labels %s removal as service data",
    async (surfaceType) => {
      const request = jest.fn(
        async (
          _creds: unknown,
          _method: string,
          _path: string,
          _body: unknown,
          _purpose: string
        ) => ({})
      )
      expect(
        await removeChatSurface(
          ctx,
          { chatId: "oc_purpose", surfaceType, platformSurfaceId: "surface_1" },
          makeDeps({ request })
        )
      ).toBe(true)
      expect(request).toHaveBeenCalledWith(
        { appId: "cli", appSecret: "s" },
        "DELETE",
        `/im/v1/chats/oc_purpose/${surfaceType === "chat_tab" ? "chat_tabs/delete_tabs" : "menu_tree"}`,
        surfaceType === "chat_tab"
          ? { tab_ids: ["surface_1"] }
          : { chat_menu_top_level_ids: ["surface_1"] },
        "service-data"
      )
    }
  )

  beforeEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })
  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })

  it("deletes a chat tab by tab_ids and retires the row", async () => {
    await seed("oc_1", "chat_tab", "tab_9")
    const deps = makeDeps()

    const ok = await removeChatSurface(
      ctx,
      { chatId: "oc_1", surfaceType: "chat_tab", platformSurfaceId: "tab_9" },
      deps
    )

    expect(ok).toBe(true)
    const [, method, urlPath, body] = (deps as never as { request: jest.Mock }).request.mock
      .calls[0]
    expect(method).toBe("DELETE")
    expect(urlPath).toBe("/im/v1/chats/oc_1/chat_tabs/delete_tabs")
    expect(body).toEqual({ tab_ids: ["tab_9"] })
    expect((await getChatSurface(ADAPTER_ID, "oc_1", "chat_tab"))?.status).toBe("removed")
  })

  it("deletes a group menu by chat_menu_top_level_ids", async () => {
    await seed("oc_2", "group_menu", "menu_3")
    const deps = makeDeps()

    await removeChatSurface(
      ctx,
      { chatId: "oc_2", surfaceType: "group_menu", platformSurfaceId: "menu_3" },
      deps
    )

    const [, method, urlPath, body] = (deps as never as { request: jest.Mock }).request.mock
      .calls[0]
    expect(method).toBe("DELETE")
    expect(urlPath).toBe("/im/v1/chats/oc_2/menu_tree")
    expect(body).toEqual({ chat_menu_top_level_ids: ["menu_3"] })
  })

  it("retires the row without calling the platform when no id is known", async () => {
    await seed("oc_3", "chat_tab")
    const deps = makeDeps()

    const ok = await removeChatSurface(ctx, { chatId: "oc_3", surfaceType: "chat_tab" }, deps)

    expect(ok).toBe(true)
    expect((deps as never as { request: jest.Mock }).request).not.toHaveBeenCalled()
    expect((await getChatSurface(ADAPTER_ID, "oc_3", "chat_tab"))?.status).toBe("removed")
  })

  it("still retires the row on terminal platform delete errors (e.g. bot not in chat)", async () => {
    await seed("oc_4", "chat_tab", "tab_1")
    const deps = makeDeps({
      request: jest.fn(async () => {
        throw new Error("bot is not in the chat")
      }),
    })

    const ok = await removeChatSurface(
      ctx,
      { chatId: "oc_4", surfaceType: "chat_tab", platformSurfaceId: "tab_1" },
      deps
    )

    expect(ok).toBe(false)
    expect((await getChatSurface(ADAPTER_ID, "oc_4", "chat_tab"))?.status).toBe("removed")
    const audit = (deps as never as { audit: jest.Mock }).audit.mock.calls[0][0]
    expect(audit).toMatchObject({ kind: "chat_tab.removed", reason: "platform_delete_failed" })
  })

  it("keeps row in error backoff and retains platformSurfaceId on transient delete failure (F10)", async () => {
    await seed("oc_5", "chat_tab", "tab_5")
    const deps = makeDeps({
      request: jest.fn(async () => {
        throw Object.assign(new Error("503 upstream unavailable"), { status: 503 })
      }),
    })

    const ok = await removeChatSurface(
      ctx,
      { chatId: "oc_5", surfaceType: "chat_tab", platformSurfaceId: "tab_5" },
      deps
    )

    expect(ok).toBe(false)
    const row = await getChatSurface(ADAPTER_ID, "oc_5", "chat_tab")
    expect(row?.status).toBe("error")
    expect(row?.platformSurfaceId).toBe("tab_5")
    expect(row?.nextAttemptAt).toBeGreaterThan(1_700_000_000_000)
    const audit = (deps as never as { audit: jest.Mock }).audit.mock.calls[0][0]
    expect(audit).toMatchObject({
      kind: "chat_tab.sync_failed",
      reason: "platform_delete_failed",
    })
  })

  it("marks row blocked when delete fails with missing write scope (F10)", async () => {
    await seed("oc_6", "group_menu", "menu_6")
    const deps = makeDeps({
      request: jest.fn(async () => {
        throw new LarkApiError({ status: 403, code: 99991672, message: "permission denied" })
      }),
    })

    const ok = await removeChatSurface(
      ctx,
      { chatId: "oc_6", surfaceType: "group_menu", platformSurfaceId: "menu_6" },
      deps
    )

    expect(ok).toBe(false)
    const row = await getChatSurface(ADAPTER_ID, "oc_6", "group_menu")
    expect(row?.status).toBe("blocked")
    expect(row?.platformSurfaceId).toBe("menu_6")
  })

  it("discovers Cognia's exact owned surface ID via list when a legacy row lacks platformSurfaceId (IM09)", async () => {
    await seed("oc_7", "chat_tab")
    const ownedUrl = "https://cognia.example/lark/entry?surface=tok_legacy"
    const calls: Array<[string, string, unknown]> = []
    const request = jest.fn(
      async (_creds: unknown, method: string, path: string, body?: unknown) => {
        calls.push([method, path, body])
        if (method === "GET") {
          return {
            data: {
              chat_tabs: [
                {
                  tab_id: "tab_human",
                  tab_type: "url",
                  tab_content: { url: "https://docs.example/human" },
                },
                {
                  tab_id: "tab_owned_legacy",
                  tab_type: "url",
                  tab_content: { url: ownedUrl },
                },
              ],
            },
          }
        }
        return {}
      }
    )

    const ok = await removeChatSurface(
      ctx,
      { chatId: "oc_7", surfaceType: "chat_tab", desiredUrl: ownedUrl },
      makeDeps({ request })
    )

    expect(ok).toBe(true)
    expect(calls).toEqual([
      ["GET", "/im/v1/chats/oc_7/chat_tabs/list_tabs", undefined],
      ["DELETE", "/im/v1/chats/oc_7/chat_tabs/delete_tabs", { tab_ids: ["tab_owned_legacy"] }],
    ])
    expect((await getChatSurface(ADAPTER_ID, "oc_7", "chat_tab"))?.status).toBe("removed")
  })
})

describe("removeDisabledLarkSurfaces", () => {
  beforeEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })
  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
  })

  it("withdraws only the surfaces whose flag is now off", async () => {
    await seed("oc_1", "chat_tab", "tab_1")
    await seed("oc_1", "group_menu", "menu_1")
    const deps = makeDeps({
      getAdapter: async () => adapterRow({ larkChatTab: true, larkGroupMenu: false }),
    })

    const result = await removeDisabledLarkSurfaces(ctx, deps)

    expect(result).toEqual({ removed: 1, failed: 0 })
    expect((await getChatSurface(ADAPTER_ID, "oc_1", "chat_tab"))?.status).toBe("synced")
    expect((await getChatSurface(ADAPTER_ID, "oc_1", "group_menu"))?.status).toBe("removed")
  })

  it("skips rows already removed", async () => {
    await seed("oc_1", "chat_tab", "tab_1")
    await getDb().larkChatSurfaces.put({
      ...(await getChatSurface(ADAPTER_ID, "oc_1", "chat_tab"))!,
      status: "removed",
    })
    const deps = makeDeps({
      getAdapter: async () => adapterRow({ larkChatTab: false, larkGroupMenu: false }),
    })

    expect(await removeDisabledLarkSurfaces(ctx, deps)).toEqual({ removed: 0, failed: 0 })
    expect((deps as never as { request: jest.Mock }).request).not.toHaveBeenCalled()
  })

  it("counts a failed platform delete separately", async () => {
    await seed("oc_1", "chat_tab", "tab_1")
    const deps = makeDeps({
      getAdapter: async () => adapterRow({ larkChatTab: false, larkGroupMenu: false }),
      request: jest.fn(async () => {
        throw new Error("gone")
      }),
    })

    expect(await removeDisabledLarkSurfaces(ctx, deps)).toEqual({ removed: 0, failed: 1 })
  })

  it("does nothing when both flags are still on", async () => {
    await seed("oc_1", "chat_tab", "tab_1")
    await seed("oc_1", "group_menu", "menu_1")
    const deps = makeDeps({
      getAdapter: async () => adapterRow({ larkChatTab: true, larkGroupMenu: true }),
    })

    expect(await removeDisabledLarkSurfaces(ctx, deps)).toEqual({ removed: 0, failed: 0 })
  })
})
