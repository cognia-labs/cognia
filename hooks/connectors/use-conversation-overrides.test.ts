/**
 * @jest-environment jsdom
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { renderHook, waitFor } from "@testing-library/react"
import { getDb } from "@/lib/db/schema"
import {
  useConversationOverride,
  useConversationOverrides,
  useConversationRoomRoster,
} from "./use-conversation-overrides"
import { ROOM_ROSTER_REVISION } from "@/lib/connectors/room-roster"
import type { ConversationOverrideRow } from "@/lib/db/connector-types"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

const NOW = 1_700_000_000_000

function makeRow(partial: Partial<ConversationOverrideRow>): ConversationOverrideRow {
  return {
    id: partial.id ?? "co-1",
    conversationKey: partial.conversationKey ?? "lark:lark-1:oc_x",
    sessionId: partial.sessionId ?? "s1",
    createdAt: NOW,
    updatedAt: NOW,
    ...partial,
  } as ConversationOverrideRow
}

describe("useConversationOverride", () => {
  it("returns the row for the requested conversationKey", async () => {
    await getDb().conversationOverrides.put(
      makeRow({ conversationKey: "lark:lark-1:oc_target", allowComputerUse: true })
    )
    const { result } = renderHook(() => useConversationOverride("lark:lark-1:oc_target"))
    await waitFor(() => {
      expect(result.current?.allowComputerUse).toBe(true)
    })
  })

  it("returns undefined for an unmatched key", async () => {
    const { result } = renderHook(() => useConversationOverride("lark:lark-1:missing"))
    await waitFor(() => {
      expect(result.current).toBeUndefined()
    })
  })

  it("returns undefined when the key is null", async () => {
    const { result } = renderHook(() => useConversationOverride(null))
    await waitFor(() => {
      expect(result.current).toBeUndefined()
    })
  })
})

describe("useConversationRoomRoster", () => {
  const members = [{ remoteUserId: "ou_a" }, { remoteUserId: "ou_b", displayName: "Bo" }]

  it("returns a current roster as stored", async () => {
    await getDb().conversationOverrides.put(
      makeRow({
        conversationKey: "lark:lark-1:oc_room",
        roomRoster: { tier: "full", members, readAt: 1, revision: ROOM_ROSTER_REVISION },
      })
    )
    const { result } = renderHook(() => useConversationRoomRoster("lark:lark-1:oc_room", "lark"))
    await waitFor(() => {
      expect(result.current).toEqual({
        tier: "full",
        members,
        readAt: 1,
        revision: ROOM_ROSTER_REVISION,
      })
    })
  })

  it("shows a legacy roster the way its platform says", async () => {
    await getDb().conversationOverrides.put(
      makeRow({
        conversationKey: "discord:d-1:channel",
        roomRoster: { tier: "partial", members, memberCount: 10_000, readAt: 1 },
      })
    )
    const { result } = renderHook(() => useConversationRoomRoster("discord:d-1:channel", "discord"))
    await waitFor(() => {
      expect(result.current).toEqual({ tier: "partial", members, readAt: 1 })
    })
  })

  it("returns undefined without a conversation", async () => {
    const { result } = renderHook(() => useConversationRoomRoster(null, "lark"))
    await waitFor(() => {
      expect(result.current).toBeUndefined()
    })
  })
})

describe("useConversationOverrides", () => {
  it("returns all rows ordered newest-first when no adapter filter", async () => {
    await getDb().conversationOverrides.bulkPut([
      makeRow({ id: "co-a", conversationKey: "lark:l1:oc_a", updatedAt: NOW - 100 }),
      makeRow({ id: "co-b", conversationKey: "lark:l1:oc_b", updatedAt: NOW - 50 }),
      makeRow({ id: "co-c", conversationKey: "telegram:t1:c", updatedAt: NOW - 10 }),
    ])
    const { result } = renderHook(() => useConversationOverrides())
    await waitFor(() => {
      expect(result.current).toHaveLength(3)
      expect(result.current.map((r) => r.id)).toEqual(["co-c", "co-b", "co-a"])
    })
  })

  it("filters by adapterId via the conversationKey middle segment", async () => {
    await getDb().conversationOverrides.bulkPut([
      makeRow({ id: "co-lark1", conversationKey: "lark:lark-A:oc_1" }),
      makeRow({ id: "co-lark2", conversationKey: "lark:lark-A:oc_2" }),
      makeRow({ id: "co-other", conversationKey: "lark:lark-B:oc_3" }),
      makeRow({ id: "co-tg", conversationKey: "telegram:lark-A:tg_4" }),
    ])
    const { result } = renderHook(() => useConversationOverrides("lark-A"))
    await waitFor(() => {
      const ids = result.current.map((r) => r.id)
      expect(ids).toContain("co-lark1")
      expect(ids).toContain("co-lark2")
      expect(ids).toContain("co-tg") // telegram:lark-A:... also matches the middle segment
      expect(ids).not.toContain("co-other")
    })
  })

  it("returns [] when no rows exist", async () => {
    const { result } = renderHook(() => useConversationOverrides())
    await waitFor(() => {
      expect(result.current).toEqual([])
    })
  })
})
