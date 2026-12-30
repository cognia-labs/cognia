/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"
import {
  __resetBootCapabilitiesForTesting,
  invalidateBootCapability,
  isBootCapabilityRequested,
  markBootCapabilityReady,
} from "@/lib/boot/capabilities"
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"

import { getPluginRuntimeRevision, usePluginRuntimeRevision } from "./use-plugin-runtime-revision"

it("observes a settled owner without asking to boot and ignores other capabilities", async () => {
  __resetBootCapabilitiesForTesting("main")
  const watch = jest.fn(usePluginRuntimeRevision)
  const page = renderHook(watch)
  try {
    expect(isBootCapabilityRequested("plugin-runtime")).toBe(false)
    expect(page.result.current).toBeNull()
    act(() => markBootCapabilityReady("plugin-runtime"))
    const first = page.result.current!
    expect(first).toEqual(expect.any(Number))
    const renders = watch.mock.calls.length
    act(() => markBootCapabilityReady("integrations"))
    expect(watch).toHaveBeenCalledTimes(renders)
    await act(async () => {
      await runRuntimeTargetTransition(async () => {
        expect(getPluginRuntimeRevision()).toBeNull()
      })
    })
    expect(page.result.current).toBeGreaterThan(first)
    act(() => invalidateBootCapability("plugin-runtime"))
    expect(page.result.current).toBeNull()
  } finally {
    page.unmount()
    __resetBootCapabilitiesForTesting("eager")
  }
})
