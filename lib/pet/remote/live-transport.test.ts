/** @jest-environment jsdom */
import type { Transport } from "@/lib/tauri/transport-types"
import { setTransport } from "@/lib/tauri/transport-instance"
import { PET_REMOTE_COMMANDS } from "./commands"
import { livePetRemoteClient } from "./live-transport"

function fakeTransport(): Transport & { call: jest.Mock } {
  return {
    call: jest.fn().mockResolvedValue({ ok: true, dndUntil: null }),
    subscribe: jest.fn(() => () => {}),
  } as unknown as Transport & { call: jest.Mock }
}

describe("live pet transport", () => {
  it("calls whichever transport is installed when the call is made", async () => {
    const client = livePetRemoteClient()
    const first = fakeTransport()
    setTransport(first)
    await client.setDnd(null)
    expect(first.call).toHaveBeenCalledWith(PET_REMOTE_COMMANDS.dndSet, { action: "end" })
    const second = fakeTransport()
    setTransport(second)
    await livePetRemoteClient().setDnd(60_000)
    expect(second.call).toHaveBeenCalledWith(PET_REMOTE_COMMANDS.dndSet, {
      action: "start",
      durationMs: 60_000,
    })
  })
})
