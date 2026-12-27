import { detectPlatform } from "@/lib/platform/detect"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { setRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import type { RuntimeTarget } from "@/lib/runtime/runtime-target"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
  UNNAMED_PHONE_TARGET_ID,
} from "@/lib/runtime/runtime-target-context"

import { aliasesFollowHost } from "./alias-authority"

jest.mock("@/lib/platform/detect", () => ({ detectPlatform: jest.fn() }))
jest.mock("@/lib/platform/web-companion", () => ({ hasWebCompanionTarget: jest.fn() }))

const on = (platform: ReturnType<typeof detectPlatform>, pairedBrowser = false) => {
  jest.mocked(detectPlatform).mockReturnValue(platform)
  jest.mocked(hasWebCompanionTarget).mockReturnValue(pairedBrowser)
}

const connectTo = (target: RuntimeTarget | null) =>
  setRuntimeSnapshot({ target, vaultState: "unavailable", connectionState: "offline" })

const HOST: RuntimeTarget = {
  id: "host-1",
  kind: "companion",
  platform: "mobile",
  hostKind: "desktop",
}

afterEach(() => {
  connectTo(null)
  clearActiveRuntimeTargetContext()
})

it.each(["tauri", "headless"] as const)("is this device's own on %s", (platform) => {
  on(platform)
  expect(aliasesFollowHost({})).toBe(false)
})

it("follows the Host in a paired browser and not in one of its own", () => {
  on("web", true)
  expect(aliasesFollowHost(null)).toBe(true)
  on("web")
  expect(aliasesFollowHost(null)).toBe(false)
})

it("goes by the mode the phone stored, before anything is connected", () => {
  on("mobile")
  expect(aliasesFollowHost({ mobileRuntimeMode: "paired" })).toBe(true)
  // Left over from the Host the phone was switched away from.
  connectTo(HOST)
  expect(aliasesFollowHost({ mobileRuntimeMode: "standalone" })).toBe(false)
})

it("goes by the connected Host on a phone that never chose a mode", () => {
  on("mobile")
  expect(aliasesFollowHost({})).toBe(false)
  connectTo(HOST)
  expect(aliasesFollowHost({})).toBe(true)
})

it("knows the Host of such a phone while it starts, before the connection is announced", () => {
  on("mobile")
  setActiveRuntimeTargetContext("local-account", UNNAMED_PHONE_TARGET_ID)
  expect(aliasesFollowHost({})).toBe(false)
  setActiveRuntimeTargetContext("local-account", HOST.id)
  expect(aliasesFollowHost({})).toBe(true)
  expect(aliasesFollowHost({ mobileRuntimeMode: "standalone" })).toBe(false)
  // A desktop pointed at another Host keeps its own.
  on("tauri")
  expect(aliasesFollowHost({})).toBe(false)
})
