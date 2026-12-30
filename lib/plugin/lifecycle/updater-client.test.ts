const mockMirrored = jest.fn(() => false)
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => mockMirrored(),
}))
const desktop = { checkForUpdates: jest.fn() }
jest.mock("./updater", () => ({ getPluginUpdater: () => desktop }))
import { PairedHostUpdater } from "./paired-host-updater"
import { loadPluginUpdaterClient } from "./updater-client"
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"
import { PluginInstallCancelledError } from "./install-cancellation"

it("updates this machine's plugins, or the paired Host's", async () => {
  await expect(loadPluginUpdaterClient()).resolves.toBe(desktop)
  mockMirrored.mockReturnValue(true)
  const paired = await loadPluginUpdaterClient()
  expect(paired).toBeInstanceOf(PairedHostUpdater)
  // An install needs what the check before it found.
  await expect(loadPluginUpdaterClient()).resolves.toBe(paired)
})

it("keeps a paired updater and its release cache within a single target activation", async () => {
  mockMirrored.mockReturnValue(true)
  const first = await loadPluginUpdaterClient()
  await runRuntimeTargetTransition(async () => {})
  await expect(loadPluginUpdaterClient()).resolves.not.toBe(first)
})

it("does not hand out an updater for a route that changed while loading", async () => {
  mockMirrored.mockReturnValue(false)
  const pending = loadPluginUpdaterClient()
  await runRuntimeTargetTransition(async () => {})
  await expect(pending).rejects.toBeInstanceOf(PluginInstallCancelledError)
})
