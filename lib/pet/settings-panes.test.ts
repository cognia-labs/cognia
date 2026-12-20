/** @jest-environment jsdom */
import {
  DEFAULT_PET_SETTINGS_PANE,
  isPetSettingsPane,
  onPetSettingsRequest,
  PET_SETTINGS_PANES,
  PET_SETTINGS_REQUEST_EVENT,
  petSettingsHref,
  petSettingsPaneFromParam,
  requestPetSettings,
} from "./settings-panes"

describe("petSettingsHref", () => {
  it("opens the section on its default pane without a pane param", () => {
    expect(petSettingsHref()).toBe("/settings?section=pet")
    expect(petSettingsHref(DEFAULT_PET_SETTINGS_PANE)).toBe("/settings?section=pet")
  })

  it("opens on the pet itself, where a first pick happens", () => {
    expect(DEFAULT_PET_SETTINGS_PANE).toBe("pet")
    expect(PET_SETTINGS_PANES[0]).toBe("pet")
    expect(petSettingsHref("pet")).toBe("/settings?section=pet")
  })

  it("names any other pane", () => {
    expect(petSettingsHref("dnd")).toBe("/settings?section=pet&petPane=dnd")
    expect(petSettingsHref("windows")).toBe("/settings?section=pet&petPane=windows")
    expect(petSettingsHref("appearance")).toBe("/settings?section=pet&petPane=appearance")
  })

  it("builds the phone's Me sub-page link", () => {
    expect(petSettingsHref(undefined, { phone: true })).toBe("/me/pet")
    expect(petSettingsHref("dnd", { phone: true })).toBe("/me/pet?petPane=dnd")
  })
})

describe("pane params", () => {
  it("knows every pane and nothing else", () => {
    for (const pane of PET_SETTINGS_PANES) expect(isPetSettingsPane(pane)).toBe(true)
    // The nurture console's places are gone (ADR-0273 §3).
    expect(isPetSettingsPane("shop")).toBe(false)
    expect(isPetSettingsPane(undefined)).toBe(false)
  })

  it("falls back to the default pane for a missing or unknown value", () => {
    expect(petSettingsPaneFromParam("windows")).toBe("windows")
    expect(petSettingsPaneFromParam("appearance")).toBe("appearance")
    expect(petSettingsPaneFromParam("journal")).toBe(DEFAULT_PET_SETTINGS_PANE)
    expect(petSettingsPaneFromParam(null)).toBe(DEFAULT_PET_SETTINGS_PANE)
  })
})

describe("requestPetSettings", () => {
  it("reaches a subscribed shell with the pane", () => {
    const handler = jest.fn()
    const off = onPetSettingsRequest(handler)
    expect(requestPetSettings({ pane: "dnd" })).toBe(true)
    expect(requestPetSettings()).toBe(true)
    expect(handler).toHaveBeenNthCalledWith(1, { pane: "dnd" })
    expect(handler).toHaveBeenNthCalledWith(2, {})
    off()
    requestPetSettings()
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it("drops a pane a foreign dispatcher made up", () => {
    const handler = jest.fn()
    const off = onPetSettingsRequest(handler)
    window.dispatchEvent(new CustomEvent(PET_SETTINGS_REQUEST_EVENT, { detail: { pane: "shop" } }))
    window.dispatchEvent(new CustomEvent(PET_SETTINGS_REQUEST_EVENT, { detail: "x" }))
    expect(handler).toHaveBeenNthCalledWith(1, {})
    expect(handler).toHaveBeenNthCalledWith(2, {})
    off()
  })
})
