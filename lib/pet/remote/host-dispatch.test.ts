import type { AppSettings } from "@cognia/agent-config-types"
import { dispatchPetHostCommand } from "./host-dispatch"

jest.mock("@/lib/db/pet", () => ({
  getPetState: jest.fn(async () => ({
    id: "pet",
    characterId: null,
    conversationId: null,
    dndUntil: null,
    updatedAt: 0,
  })),
}))
jest.mock("@/lib/pet/settings", () => ({ petSettingsView: { get: jest.fn(() => null) } }))

function deps(overrides: { enabled?: boolean; platform?: "tauri" | "headless" } = {}) {
  const startDnd = jest.fn(async (ms: number, now: number = 0) => ({
    ok: true as const,
    dndUntil: now + ms,
  }))
  const endDnd = jest.fn(async (_now?: number) => ({ ok: true as const, dndUntil: null }))
  return {
    startDnd,
    endDnd,
    value: {
      startDnd,
      endDnd,
      snapshot: {
        now: () => 1_000,
        platform: overrides.platform ?? ("tauri" as const),
        role: "main" as const,
        getSettings: () =>
          ({
            installUuid: "i",
            petSettings: { enabled: overrides.enabled ?? true, motion: "auto" },
          }) as AppSettings,
      },
    },
  }
}

describe("dispatchPetHostCommand", () => {
  it("answers pet_get with the snapshot", async () => {
    const d = deps()
    await expect(dispatchPetHostCommand("pet_get", {}, d.value)).resolves.toMatchObject({
      availability: { available: true },
      hostTime: 1_000,
    })
  })

  it("starts and ends do not disturb", async () => {
    const d = deps()
    await expect(
      dispatchPetHostCommand("pet_dnd_set", { action: "start", durationMs: 60_000 }, d.value)
    ).resolves.toEqual({ ok: true, dndUntil: 61_000 })
    expect(d.startDnd).toHaveBeenCalledWith(60_000, 1_000)
    await expect(
      dispatchPetHostCommand("pet_dnd_set", { action: "end" }, d.value)
    ).resolves.toEqual({ ok: true, dndUntil: null })
    expect(d.endDnd).toHaveBeenCalledWith(1_000)
  })

  it("takes do not disturb for a switched-off pet", async () => {
    const d = deps({ enabled: false })
    await expect(
      dispatchPetHostCommand("pet_dnd_set", { action: "start", durationMs: 60_000 }, d.value)
    ).resolves.toEqual({ ok: true, dndUntil: 61_000 })
  })

  it("refuses the write on a host with no pet", async () => {
    const d = deps({ platform: "headless" })
    await expect(
      dispatchPetHostCommand("pet_dnd_set", { action: "end" }, d.value)
    ).resolves.toEqual({ ok: false, refusal: { code: "headless-host" } })
    expect(d.endDnd).not.toHaveBeenCalled()
  })

  it("rejects a malformed request and an unknown command", async () => {
    const d = deps()
    await expect(
      dispatchPetHostCommand("pet_dnd_set", { action: "start", durationMs: -1 }, d.value)
    ).rejects.toThrow(/durationMs/)
    await expect(dispatchPetHostCommand("pet_act", {}, d.value)).rejects.toThrow(/unsupported/)
  })
})
