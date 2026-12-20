import type { RoomMember } from "@cognia/plugin-contract/types/connectors/room-members"
import { collectRoomMemberPages, type RoomMemberPage } from "./room-member-pages"

const m = (id: string): RoomMember => ({ remoteUserId: id })

function pages(...list: RoomMemberPage[]) {
  const fetchPage = jest.fn(async (cursor: string | undefined) => {
    const index = cursor === undefined ? 0 : Number(cursor)
    return list[index]!
  })
  return fetchPage
}

describe("collectRoomMemberPages", () => {
  it("follows the cursor to the end and calls the list full", async () => {
    const fetchPage = pages(
      { members: [m("a"), m("b")], nextCursor: "1" },
      { members: [m("b"), m("c")] }
    )
    await expect(collectRoomMemberPages(fetchPage, { maxMembers: 10 })).resolves.toEqual({
      tier: "full",
      members: [m("a"), m("b"), m("c")],
    })
    expect(fetchPage.mock.calls.map(([cursor]) => cursor)).toEqual([undefined, "1"])
  })

  it("stops at the caller's limit and reports the room's size", async () => {
    const fetchPage = pages(
      { members: [m("a"), m("b")], nextCursor: "1", total: 9 },
      { members: [m("c")] }
    )
    await expect(collectRoomMemberPages(fetchPage, { maxMembers: 2 })).resolves.toEqual({
      tier: "partial",
      members: [m("a"), m("b")],
      memberCount: 9,
    })
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it("calls a read cut by the page budget partial without inventing a count", async () => {
    const fetchPage = pages(
      { members: [m("a")], nextCursor: "1" },
      { members: [m("b")], nextCursor: "2" }
    )
    await expect(collectRoomMemberPages(fetchPage, { maxMembers: 10 }, 1)).resolves.toEqual({
      tier: "partial",
      members: [m("a")],
    })
  })

  it("trusts a platform total larger than what it listed", async () => {
    await expect(
      collectRoomMemberPages(pages({ members: [m("a")], total: 3 }), { maxMembers: 10 })
    ).resolves.toEqual({ tier: "partial", members: [m("a")], memberCount: 3 })
  })

  it("stops on a cursor that does not move and reports partial instead of full (QQ-A13)", async () => {
    const stuck = jest.fn(async () => ({ members: [m("a")], nextCursor: "same" }))
    await expect(collectRoomMemberPages(stuck, { maxMembers: 10 })).resolves.toEqual({
      tier: "partial",
      members: [m("a")],
    })
    expect(stuck).toHaveBeenCalledTimes(2)

    const cyclic = jest
      .fn<Promise<RoomMemberPage>, [string | undefined]>()
      .mockResolvedValueOnce({ members: [m("a")], nextCursor: "c1" })
      .mockResolvedValueOnce({ members: [m("b")], nextCursor: "c2" })
      .mockResolvedValueOnce({ members: [m("c")], nextCursor: "c1" })
    await expect(collectRoomMemberPages(cyclic, { maxMembers: 10 })).resolves.toEqual({
      tier: "partial",
      members: [m("a"), m("b"), m("c")],
    })
    expect(cyclic).toHaveBeenCalledTimes(3)
  })

  it("rejects on pre-aborted or mid-fetch aborted signal instead of marking full (QQ-A13)", async () => {
    const preAborted = new AbortController()
    preAborted.abort(new Error("timeout"))
    await expect(
      collectRoomMemberPages(pages({ members: [m("a")] }), {
        maxMembers: 10,
        signal: preAborted.signal,
      })
    ).rejects.toThrow("timeout")

    const midFetch = new AbortController()
    await expect(
      collectRoomMemberPages(
        async () => {
          midFetch.abort(new Error("cancelled-in-flight"))
          return { members: [m("a")] }
        },
        { maxMembers: 10, signal: midFetch.signal }
      )
    ).rejects.toThrow("cancelled-in-flight")
  })
})
