import { isJoinableRoom } from "../crypto"
import { testRoom } from "./room"

describe("testRoom", () => {
  it("makes joinable rooms that differ when their fields do", () => {
    expect(isJoinableRoom(testRoom())).toBe(true)
    expect(testRoom({ roomNonce: "other" }).roomId).not.toBe(testRoom().roomId)
  })
})
