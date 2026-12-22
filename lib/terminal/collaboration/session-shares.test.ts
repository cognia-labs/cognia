import { transport } from "@/lib/tauri"
import {
  listTerminalShares,
  revokeTerminalShare,
  setTerminalShare,
  shareExpiresAt,
  TERMINAL_SHARE_DURATIONS,
} from "./session-shares"

describe("terminal session shares", () => {
  it("ends every offered duration within the Host's seven-day limit", () => {
    const now = 1_800_000_000_999
    const ends = TERMINAL_SHARE_DURATIONS.map((d) => shareExpiresAt(d, now) - 1_800_000_000)
    expect(ends).toEqual([900, 3_600, 28_800, 86_400, 604_800])
  })

  it("speaks the desktop's share commands", async () => {
    const call = jest.spyOn(transport, "call").mockResolvedValue([] as never)
    const target = { deviceId: "d", sessionId: "s" }
    await listTerminalShares("s")
    await setTerminalShare({ ...target, mode: "view", expiresAt: 5 })
    await revokeTerminalShare(target)
    expect(call.mock.calls).toEqual([
      ["companion_terminal_share_list", { sessionId: "s" }],
      ["companion_terminal_share_set", { ...target, mode: "view", expiresAt: 5 }],
      ["companion_terminal_share_revoke", target],
    ])
    call.mockRestore()
  })
})
