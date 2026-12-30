let capacitor = false
let webCompanion = false
jest.mock("@/lib/platform/detect", () => ({ isCapacitor: () => capacitor }))
jest.mock("@/lib/platform/web-companion", () => ({ hasWebCompanionTarget: () => webCompanion }))

import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
  UNNAMED_PHONE_TARGET_ID,
} from "@/lib/runtime/runtime-target-context"
import { isMirroredPluginClient } from "./mirrored-client"

describe("isMirroredPluginClient", () => {
  beforeEach(() => {
    capacitor = false
    webCompanion = false
  })

  afterEach(clearActiveRuntimeTargetContext)

  it("follows the current mobile owner independently of connectivity", () => {
    capacitor = true
    setActiveRuntimeTargetContext("acct_mobile_plugin", UNNAMED_PHONE_TARGET_ID)
    expect(isMirroredPluginClient()).toBe(false)
    setActiveRuntimeTargetContext("acct_mobile_plugin", "paired-host")
    expect(isMirroredPluginClient()).toBe(true)
  })

  it("is the authority on a host", () => {
    expect(isMirroredPluginClient()).toBe(false)
  })

  it("mirrors on the Capacitor shell and on a browser driving a host", () => {
    capacitor = true
    expect(isMirroredPluginClient()).toBe(true)
    capacitor = false
    webCompanion = true
    expect(isMirroredPluginClient()).toBe(true)
  })
})

it("stops projecting when the runtime target changes during commit delivery", async () => {
  const { subscribeMirroredPluginRows, publishMirroredPluginRows } =
    await import("./mirrored-client")
  const observed = jest.fn()
  const off = subscribeMirroredPluginRows(observed)
  try {
    await expect(
      publishMirroredPluginRows([], ["x"], () => {
        throw new Error("changed")
      })
    ).rejects.toThrow("changed")
    expect(observed).not.toHaveBeenCalled()
  } finally {
    off()
  }
})
