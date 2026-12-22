import type { AppSettings } from "@cognia/agent-config-types"
import type { PetCharacterBinding } from "@cognia/plugin-contract/types/pet/index"
import { generateBones } from "@/lib/pet/bones/generate"
import { buildPetRemoteSnapshot, resolveHostPetAvailability } from "./host-snapshot"

jest.mock("@/lib/db/pet", () => ({ getPetState: jest.fn(), getPetBinding: jest.fn() }))
jest.mock("@/lib/pet/settings", () => ({ petSettingsView: { get: jest.fn(() => null) } }))

function settings(patch: Partial<AppSettings["petSettings"]> = {}): AppSettings {
  return {
    installUuid: "install-1",
    petSettings: { enabled: true, motion: "auto", ...patch },
  } as AppSettings
}

const state = (dndUntil: number | null) => async () => ({
  id: "pet" as const,
  pushLedger: { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: null },
  watchList: [],
  declinedTopics: [],
  deliveryLedger: { day: "", counts: {} },
  stoppedSources: [],
  characterId: null,
  conversationId: null,
  dndUntil,
  updatedAt: 1,
})

describe("resolveHostPetAvailability", () => {
  it("answers headless before anything else", () => {
    expect(resolveHostPetAvailability(settings(), { platform: "headless" })).toEqual({
      available: false,
      reason: "headless-host",
    })
  })

  it("follows the desktop's own availability rule", () => {
    expect(resolveHostPetAvailability(settings(), { platform: "tauri", role: "main" })).toEqual({
      available: true,
    })
    expect(
      resolveHostPetAvailability(settings({ enabled: false }), { platform: "tauri", role: "main" })
    ).toEqual({ available: false, reason: "disabled" })
  })
})

describe("buildPetRemoteSnapshot", () => {
  it("draws the desktop's look and reports a running do not disturb", async () => {
    await expect(
      buildPetRemoteSnapshot({
        now: () => 100,
        platform: "tauri",
        role: "main",
        getSettings: () =>
          settings({ desktopPet: { enabled: true, clickThrough: false, size: 200 } }),
        getState: state(500),
      })
    ).resolves.toEqual({
      availability: { available: true },
      figure: { visible: true, bones: generateBones("install-1") },
      dndUntil: 500,
      hostTime: 100,
      conversationId: null,
    })
  })

  it("names the pet's conversation while the pet is on and has an agent", async () => {
    const withPet = async () => ({
      ...(await state(null)()),
      characterId: "char-1",
      conversationId: "s-pet",
    })
    const on = await buildPetRemoteSnapshot({
      now: () => 1,
      platform: "tauri",
      role: "main",
      getSettings: () => settings(),
      getState: withPet,
      getBinding: async () => undefined,
    })
    expect(on.conversationId).toBe("s-pet")
    // Switched off, the conversation is an ordinary one, as on the desktop.
    const off = await buildPetRemoteSnapshot({
      now: () => 1,
      platform: "tauri",
      role: "main",
      getSettings: () => settings({ enabled: false }),
      getState: withPet,
      getBinding: async () => undefined,
    })
    expect(off.conversationId).toBeNull()
    // A pointer left without an agent names nothing.
    const orphan = await buildPetRemoteSnapshot({
      now: () => 1,
      platform: "tauri",
      role: "main",
      getSettings: () => settings(),
      getState: async () => ({ ...(await state(null)()), conversationId: "s-pet" }),
    })
    expect(orphan.conversationId).toBeNull()
  })

  it("hides an ended do not disturb and a figure of a switched-off pet", async () => {
    const snapshot = await buildPetRemoteSnapshot({
      now: () => 600,
      platform: "tauri",
      role: "main",
      getSettings: () =>
        settings({ enabled: false, desktopPet: { enabled: true, clickThrough: false, size: 200 } }),
      getState: state(500),
    })
    expect(snapshot.dndUntil).toBeNull()
    expect(snapshot.figure?.visible).toBe(false)
  })

  it("draws the pet Agent's binding, as the figure window does", async () => {
    const getBinding = jest.fn(async (characterId: string): Promise<PetCharacterBinding> => ({
      characterId,
      species: "owl",
      hat: "crown",
      updatedAt: "2026-12-20T00:00:00.000Z",
    }))
    const snapshot = await buildPetRemoteSnapshot({
      now: () => 1,
      platform: "tauri",
      role: "main",
      getSettings: () => settings(),
      getState: async () => ({ ...(await state(null)()), characterId: "char-1" }),
      getBinding,
    })
    expect(getBinding).toHaveBeenCalledWith("char-1")
    expect(snapshot.figure?.bones).toEqual({
      ...generateBones("install-1"),
      species: "owl",
      hat: "crown",
    })
  })

  it("reads no binding while no Agent is the pet", async () => {
    const getBinding = jest.fn(async () => undefined)
    const snapshot = await buildPetRemoteSnapshot({
      now: () => 1,
      platform: "tauri",
      role: "main",
      getSettings: () => settings(),
      getState: state(null),
      getBinding,
    })
    expect(getBinding).not.toHaveBeenCalled()
    expect(snapshot.figure?.bones).toEqual(generateBones("install-1"))
  })

  it("has no figure before the settings name an account", async () => {
    const snapshot = await buildPetRemoteSnapshot({
      now: () => 1,
      platform: "tauri",
      role: "main",
      getSettings: () => ({}) as AppSettings,
      getState: state(null),
    })
    expect(snapshot.figure).toBeNull()
  })

  it("has no pet on a headless host", async () => {
    await expect(buildPetRemoteSnapshot({ now: () => 7, platform: "headless" })).resolves.toEqual({
      availability: { available: false, reason: "headless-host" },
      figure: null,
      dndUntil: null,
      hostTime: 7,
      conversationId: null,
    })
  })
})
