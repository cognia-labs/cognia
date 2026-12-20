import type { RuntimeSnapshot } from "@/lib/runtime/operation-availability"
import { resolvePetSettingsMode, type PetSettingsModeInput } from "./settings-mode"

const offline: RuntimeSnapshot = {
  target: null,
  vaultState: "unlocked",
  connectionState: "online",
}

function companion(host?: { operations: string[]; compatible?: boolean }): RuntimeSnapshot {
  return {
    target: { kind: "companion" } as RuntimeSnapshot["target"],
    vaultState: "unlocked",
    connectionState: "online",
    host: host ? { compatible: host.compatible ?? true, operations: host.operations } : undefined,
  }
}

function input(over: Partial<PetSettingsModeInput> = {}): PetSettingsModeInput {
  return {
    localAvailability: { available: true },
    remoteHostActive: false,
    activeRemoteHostSupportsPet: false,
    snapshot: offline,
    ...over,
  }
}

describe("resolvePetSettingsMode", () => {
  it("configures the local pet in the desktop main window", () => {
    expect(resolvePetSettingsMode(input())).toEqual({ mode: "local" })
  })

  it("shows the host's pet on a companion whose host answers pet_get", () => {
    const mode = resolvePetSettingsMode(
      input({
        localAvailability: { available: false, reason: "unsupported-host" },
        snapshot: companion({ operations: ["pet_get", "pet_dnd_set"] }),
      })
    )
    expect(mode).toEqual({ mode: "remote" })
  })

  it("shows the driven host's pet on a desktop driving a host with the feature", () => {
    const mode = resolvePetSettingsMode(
      input({ remoteHostActive: true, activeRemoteHostSupportsPet: true })
    )
    expect(mode).toEqual({ mode: "remote" })
  })

  it("names the remedy when nothing reaches a pet", () => {
    const phone = { available: false, reason: "unsupported-host" } as const
    expect(resolvePetSettingsMode(input({ localAvailability: phone }))).toEqual({
      mode: "unavailable",
      reason: "unpaired",
    })
    expect(
      resolvePetSettingsMode(input({ localAvailability: phone, snapshot: companion() }))
    ).toEqual({ mode: "unavailable", reason: "host-pending" })
    expect(
      resolvePetSettingsMode(
        input({ localAvailability: phone, snapshot: companion({ operations: ["chat_list"] }) })
      )
    ).toEqual({ mode: "unavailable", reason: "host-without-feature" })
    expect(
      resolvePetSettingsMode(
        input({
          localAvailability: phone,
          snapshot: companion({ operations: ["pet_get"], compatible: false }),
        })
      )
    ).toEqual({ mode: "unavailable", reason: "host-without-feature" })
  })

  it("asks a desktop driving a host without the feature to update that host", () => {
    expect(resolvePetSettingsMode(input({ remoteHostActive: true }))).toEqual({
      mode: "unavailable",
      reason: "host-without-feature",
    })
  })

  it("sends a secondary window back to the main window", () => {
    expect(
      resolvePetSettingsMode(
        input({ localAvailability: { available: false, reason: "secondary-window" } })
      )
    ).toEqual({ mode: "unavailable", reason: "secondary-window" })
  })
})
