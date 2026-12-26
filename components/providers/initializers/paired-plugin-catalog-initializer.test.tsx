/** @jest-environment jsdom */
import { render, waitFor } from "@testing-library/react"

import { PairedPluginCatalogInitializer } from "./paired-plugin-catalog-initializer"

const stop = jest.fn()
const follow = jest.fn(() => stop)
jest.mock("@/lib/plugin/agent-catalog/paired-catalog", () => ({
  followPairedAgentCatalog: () => follow(),
}))
let platform = "web"
jest.mock("@/lib/platform/detect", () => ({ detectPlatform: () => platform }))

beforeEach(() => {
  jest.clearAllMocks()
  platform = "web"
})

it("follows the paired Host's plugins until it unmounts", async () => {
  const { unmount } = render(<PairedPluginCatalogInitializer />)
  await waitFor(() => expect(follow).toHaveBeenCalledTimes(1))
  unmount()
  expect(stop).toHaveBeenCalledTimes(1)
})

it.each(["tauri", "web"])(
  "follows nothing on %s when it is a desktop or already gone",
  async (on) => {
    platform = on
    const { unmount } = render(<PairedPluginCatalogInitializer />)
    if (on === "web") unmount()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(follow).not.toHaveBeenCalled()
  }
)
