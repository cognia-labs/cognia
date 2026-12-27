import { validatePersistentProcesses } from "@cognia/plugin-contract/lib/plugin/core/persistent-process-validation"
import fixtures from "@/protocol/persistent-process-fixtures.json"
import { isValidPluginId, isValidPluginVersion, validatePluginConfig } from "./basic-validation"

describe("lib/plugin/core/basic-validation re-export", () => {
  it("re-exports lightweight plugin validators", () => {
    expect(isValidPluginId("my-plugin")).toBe(true)
    expect(isValidPluginVersion("1.0.0")).toBe(true)
    expect(validatePluginConfig({}, undefined).valid).toBe(true)
  })
})

it.each(fixtures.declarations)("agrees with the desktop Host on $name", ({ change, valid }) => {
  const found: string[] = []
  validatePersistentProcesses(
    {
      permissions: ["process:persistent"],
      persistentProcesses: [{ ...fixtures.base, ...change }],
    },
    (_field, code) => found.push(code)
  )
  expect(found.length === 0).toBe(valid)
})
