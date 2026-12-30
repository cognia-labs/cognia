import fs from "node:fs"
import path from "node:path"

describe("platform host packages", () => {
  const sdk = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8")
  ) as { optionalDependencies: Record<string, string> }
  const hostVersion = sdk.optionalDependencies["@cognia/agent-host-linux-x64"]

  it("names an exact Host version, which need not be the SDK's own", () => {
    expect(hostVersion).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  })

  it.each([
    ["darwin-arm64", "darwin", "arm64", "cognia-agent"],
    ["linux-x64", "linux", "x64", "cognia-agent"],
    ["win32-x64", "win32", "x64", "cognia-agent.exe"],
  ])(
    "names one exact version of %s, the same for every platform",
    (suffix, os, cpu, executable) => {
      const manifest = JSON.parse(
        fs.readFileSync(
          path.resolve(import.meta.dirname, `../../agent-host-${suffix}/package.json`),
          "utf8"
        )
      ) as {
        name: string
        version: string
        os: string[]
        cpu: string[]
        bin: Record<string, string>
        scripts?: Record<string, string>
      }
      expect(manifest).toMatchObject({
        name: `@cognia/agent-host-${suffix}`,
        version: hostVersion,
        os: [os],
        cpu: [cpu],
        bin: { "cognia-agent": `bin/${executable}` },
      })
      expect(sdk.optionalDependencies[manifest.name]).toBe(hostVersion)
      expect(manifest.scripts).toEqual({
        prepack: `node ../../scripts/build/verify-agent-host-package.mjs ${suffix}`,
      })
    }
  )
})
