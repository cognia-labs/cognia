import { hostInstallerEnabled } from "./feature-flag"

describe("hostInstallerEnabled", () => {
  it("is enabled by default across builds unless explicitly disabled (D1.5)", () => {
    expect(hostInstallerEnabled({ nodeEnv: "production" })).toBe(true)
    expect(hostInstallerEnabled({ flag: "", nodeEnv: "production" })).toBe(true)
    expect(hostInstallerEnabled({ flag: "1", nodeEnv: "production" })).toBe(true)
    expect(hostInstallerEnabled({ flag: " ON ", nodeEnv: "production" })).toBe(true)
    expect(hostInstallerEnabled({ nodeEnv: "development" })).toBe(true)
    expect(hostInstallerEnabled({ nodeEnv: "test" })).toBe(true)
    expect(hostInstallerEnabled()).toBe(true)
  })

  it("honors an explicit kill-switch flag (0 / false / off)", () => {
    expect(hostInstallerEnabled({ flag: "0", nodeEnv: "production" })).toBe(false)
    expect(hostInstallerEnabled({ flag: "false", nodeEnv: "production" })).toBe(false)
    expect(hostInstallerEnabled({ flag: " OFF ", nodeEnv: "development" })).toBe(false)
  })
})
