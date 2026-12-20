import { generateBones } from "@/lib/pet/bones/generate"
import type { Transport } from "@/lib/tauri/transport-types"
import { createPetRemoteClient, PetRemoteSnapshotError } from "./client"
import { PET_REMOTE_COMMANDS } from "./commands"

function transportAnswering(value: unknown): Transport & { call: jest.Mock } {
  return { call: jest.fn().mockResolvedValue(value) } as unknown as Transport & {
    call: jest.Mock
  }
}

describe("createPetRemoteClient", () => {
  it("returns a valid snapshot", async () => {
    const snapshot = {
      availability: { available: true },
      figure: { visible: false, bones: generateBones("acct") },
      dndUntil: 50,
      hostTime: 10,
      conversationId: "s-pet",
    }
    const transport = transportAnswering(snapshot)
    await expect(createPetRemoteClient(transport).getSnapshot()).resolves.toEqual(snapshot)
    expect(transport.call).toHaveBeenCalledWith(PET_REMOTE_COMMANDS.get, {})
  })

  it("rejects an answer that is not a snapshot", async () => {
    await expect(
      createPetRemoteClient(transportAnswering({ summary: null })).getSnapshot()
    ).rejects.toBeInstanceOf(PetRemoteSnapshotError)
  })

  it("starts and ends do not disturb", async () => {
    const transport = transportAnswering({ ok: true, dndUntil: null })
    const client = createPetRemoteClient(transport)
    await client.setDnd(1_800_000)
    await client.setDnd(null)
    expect(transport.call.mock.calls).toEqual([
      [PET_REMOTE_COMMANDS.dndSet, { action: "start", durationMs: 1_800_000 }],
      [PET_REMOTE_COMMANDS.dndSet, { action: "end" }],
    ])
  })
})
