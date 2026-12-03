import { createDbTestFixture } from "@/lib/db/test-fixture"
import { refreshConnectorConversationDeliveryTarget } from "@/lib/db/connector-conversation-state"
import { pruneOldest, recordInbound } from "@/lib/db/inbound-ledger"
import {
  confirmQQGroupLink,
  findCandidateUnionGroups,
  listConfirmedQQGroupLinks,
  QQGroupLinkError,
  unlinkQQGroupLink,
} from "./group-links"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

async function seedGroup(
  adapterId: string,
  groupOpenId: string,
  unionGroupOpenId?: string,
  scopeKind: "group" | "private" = "group"
) {
  const conversationKey = `qq-official:${adapterId}:${groupOpenId}`
  await refreshConnectorConversationDeliveryTarget({
    address: {
      conversationKey,
      platform: "qq-official",
      adapterId,
      scopeKind,
      containerId: groupOpenId,
    },
    conversationRef: {
      platform: "qq-official",
      adapterId,
      scene: scopeKind === "group" ? "group" : "c2c",
      sceneId: groupOpenId,
      ...(unionGroupOpenId ? { unionGroupOpenId } : {}),
    },
    sourceMessageId: `m-${adapterId}-${groupOpenId}`,
    refreshedAt: Date.now(),
  })
  return conversationKey
}

describe("QQ Official cross-app union_group_openid group linking (QQ-12)", () => {
  it("discovers candidates, requires explicit operator confirmation, survives pruning, and unlinks cleanly", async () => {
    const keyA = await seedGroup("qq-app-a", "GRP_A", "UNION_SHARED_1")
    const keyB = await seedGroup("qq-app-b", "GRP_B", "UNION_SHARED_1")
    await seedGroup("qq-app-c", "GRP_C", "UNION_OTHER_2")
    await seedGroup("qq-app-a", "GRP_A2", "UNION_SHARED_1") // same adapter must be excluded

    const beforeCandidates = await findCandidateUnionGroups(keyA)
    expect(beforeCandidates).toEqual([
      {
        conversationKey: keyB,
        adapterId: "qq-app-b",
        groupOpenId: "GRP_B",
        unionGroupOpenId: "UNION_SHARED_1",
        alreadyLinked: false,
      },
    ])
    expect(await listConfirmedQQGroupLinks(keyA)).toEqual([])

    const confirmed = await confirmQQGroupLink({
      primaryConversationKey: keyA,
      linkedConversationKey: keyB,
      unionGroupOpenId: "UNION_SHARED_1",
      confirmedBy: "operator-1",
      now: 123_456,
    })
    expect(confirmed).toEqual({
      unionGroupOpenId: "UNION_SHARED_1",
      primaryConversationKey: keyA,
      linkedConversationKey: keyB,
      confirmedBy: "operator-1",
      confirmedAt: 123_456,
    })

    // Candidate discovery marks alreadyLinked = true; symmetric listing works from either side.
    expect((await findCandidateUnionGroups(keyA))[0]!.alreadyLinked).toBe(true)
    expect(await listConfirmedQQGroupLinks(keyB)).toEqual([confirmed])

    // Survives aggressive inboundLedger pruning.
    await recordInbound("qq-app-a", "in-1")
    await recordInbound("qq-app-a", "in-2")
    await pruneOldest(1, 1)
    expect(await listConfirmedQQGroupLinks(keyA)).toEqual([confirmed])

    // Unlink works symmetrically regardless of argument order.
    expect(await unlinkQQGroupLink(keyB, keyA)).toBe(true)
    expect(await unlinkQQGroupLink(keyA, keyB)).toBe(false)
    expect(await listConfirmedQQGroupLinks(keyA)).toEqual([])
  })

  it("fails closed on same adapter, missing observation, mismatched union id, or non-group scope", async () => {
    const keyA = await seedGroup("qq-app-a", "GRP_A", "UNION_1")
    const keyA2 = await seedGroup("qq-app-a", "GRP_A2", "UNION_1")
    const keyB = await seedGroup("qq-app-b", "GRP_B", "UNION_2")
    const keyC = await seedGroup("qq-app-c", "GRP_C", undefined)
    const keyDm = await seedGroup("qq-app-d", "USER_D", "UNION_1", "private")

    await expect(
      confirmQQGroupLink({
        primaryConversationKey: keyA,
        linkedConversationKey: keyA2,
        unionGroupOpenId: "UNION_1",
        confirmedBy: "op",
      })
    ).rejects.toThrow(QQGroupLinkError)

    await expect(
      confirmQQGroupLink({
        primaryConversationKey: keyA,
        linkedConversationKey: keyB,
        unionGroupOpenId: "UNION_1",
        confirmedBy: "op",
      })
    ).rejects.toThrow(/matching union_group_openid/)

    await expect(
      confirmQQGroupLink({
        primaryConversationKey: keyA,
        linkedConversationKey: keyC,
        unionGroupOpenId: "UNION_1",
        confirmedBy: "op",
      })
    ).rejects.toThrow(/matching union_group_openid/)

    await expect(
      confirmQQGroupLink({
        primaryConversationKey: keyA,
        linkedConversationKey: keyDm,
        unionGroupOpenId: "UNION_1",
        confirmedBy: "op",
      })
    ).rejects.toThrow(/group conversations/)

    await expect(
      confirmQQGroupLink({
        primaryConversationKey: keyA,
        linkedConversationKey: "qq-official:qq-app-z:UNSEEN",
        unionGroupOpenId: "UNION_1",
        confirmedBy: "op",
      })
    ).rejects.toThrow(/observed state/)
  })
})
