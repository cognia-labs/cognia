jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(async (cmd: string) => `ok:${cmd}`),
}))

import { getInstallerInvoke } from "./installer-invoke"

describe("getInstallerInvoke", () => {
  it("loads and caches the Tauri invoke function", async () => {
    const first = await getInstallerInvoke()
    const second = await getInstallerInvoke()
    expect(first).toBe(second)
    await expect(first<string>("ping")).resolves.toBe("ok:ping")
  })
})
