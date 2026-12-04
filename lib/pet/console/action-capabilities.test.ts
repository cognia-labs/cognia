import { PET_CONSOLE_DESTINATIONS } from "@/lib/pet/console-tabs"
import {
  PET_CONSOLE_CAPABILITIES,
  PET_CONSOLE_CAPABILITY_IDS,
  petConsoleCapability,
  petConsoleDesktopOnlyTabs,
  petConsoleTabCapability,
} from "./action-capabilities"

describe("pet console capabilities (ADR-0219)", () => {
  it("classifies every capability exactly once", () => {
    expect(Object.keys(PET_CONSOLE_CAPABILITIES).sort()).toEqual(
      [...PET_CONSOLE_CAPABILITY_IDS].sort()
    )
  })

  it("has a capability for every console destination", () => {
    for (const tab of PET_CONSOLE_DESTINATIONS) {
      expect(PET_CONSOLE_CAPABILITY_IDS).toContain(petConsoleTabCapability(tab))
    }
  })

  it("gives the desktop console every capability", () => {
    for (const id of PET_CONSOLE_CAPABILITY_IDS) {
      expect(petConsoleCapability("local", id)).toBe("available")
    }
  })

  // The dormancy pin (CLAUDE.md rule 7): exactly these stay on the desktop. A
  // change here must come with the UI that labels it.
  it("keeps exactly the desktop-owned capabilities on the desktop in remote mode", () => {
    const desktopOnly = PET_CONSOLE_CAPABILITY_IDS.filter(
      (id) => petConsoleCapability("remote", id) === "desktop-only"
    )
    expect(desktopOnly.sort()).toEqual(
      [
        "appearance.customize",
        "binding.edit",
        "care.pause",
        "chat.enable",
        "desktop.toggle",
        "reset",
        "skin.configure",
        "skin.retry",
        "tab.insights",
        "tab.plugins",
      ].sort()
    )
  })

  it("keeps the care loop and the records available remotely", () => {
    for (const id of [
      "care",
      "shop.purchase",
      "item.use",
      "item.applyDecor",
      "rename",
      "hatch",
      "chat.send",
      "chat.clear",
      "tab.home",
      "tab.collection",
      "tab.activity",
      "tab.journal",
      "tab.dex",
      "tab.achievements",
      // Opens for the read-only character binding.
      "tab.appearance",
    ] as const) {
      expect(petConsoleCapability("remote", id)).toBe("available")
    }
  })

  it("lists the destinations that render the desktop-only notice", () => {
    expect([...petConsoleDesktopOnlyTabs("remote", PET_CONSOLE_DESTINATIONS)].sort()).toEqual([
      "insights",
      "plugins",
    ])
    expect(petConsoleDesktopOnlyTabs("local", PET_CONSOLE_DESTINATIONS).size).toBe(0)
    // Only among the destinations asked about.
    expect([...petConsoleDesktopOnlyTabs("remote", ["home", "plugins"])]).toEqual(["plugins"])
  })
})
