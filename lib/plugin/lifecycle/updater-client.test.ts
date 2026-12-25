const mockMirrored = jest.fn(() => false)
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => mockMirrored(),
}))
const desktop = { checkForUpdates: jest.fn() }
jest.mock("./updater", () => ({ getPluginUpdater: () => desktop }))
class MockPairedHostUpdater {}
jest.mock("./paired-host-updater", () => ({
  get PairedHostUpdater() {
    return MockPairedHostUpdater
  },
}))

import { loadPluginUpdaterClient } from "./updater-client"

it("updates this machine's plugins, or the paired Host's", async () => {
  await expect(loadPluginUpdaterClient()).resolves.toBe(desktop)
  mockMirrored.mockReturnValue(true)
  const paired = await loadPluginUpdaterClient()
  expect(paired).toBeInstanceOf(MockPairedHostUpdater)
  // An install needs what the check before it found.
  await expect(loadPluginUpdaterClient()).resolves.toBe(paired)
})
