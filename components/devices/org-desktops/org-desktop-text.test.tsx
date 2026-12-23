import { renderHook } from "@testing-library/react"

import en from "@/i18n/messages/en/devices.json"
import zh from "@/i18n/messages/zh-CN/devices.json"
import { ORG_DESKTOP_REFUSALS } from "@/lib/remote-host/org-desktops"

import { desktopPhase, useDesktopError } from "./org-desktop-text"

it("has words for every refusal in both languages", () => {
  for (const messages of [en, zh]) {
    expect(Object.keys(messages.orgDesktops.errors).sort()).toEqual(
      [...ORG_DESKTOP_REFUSALS, "unknown"].sort()
    )
  }
})

it("keeps the text of an error it has no words for", () => {
  const { result } = renderHook(() => useDesktopError())
  expect(result.current(new Error("socket closed"))).toContain("socket closed")
  expect(result.current("member_desktop_cap_reached")).not.toContain("member_desktop")
})

it("never shows an unconfirmed desktop as running", () => {
  expect(desktopPhase("pending_reconcile")).toBe("attention")
  expect(desktopPhase("quarantined")).toBe("attention")
  expect(desktopPhase("provisioning")).toBe("starting")
})
