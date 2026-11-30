import { DEFAULT_CONFIG, configSchema, parseConfig } from "./config"

it("fills every default for an empty installation", () => {
  expect(parseConfig(undefined)).toEqual(DEFAULT_CONFIG)
  expect(parseConfig({})).toEqual(DEFAULT_CONFIG)
})

it("keeps valid settings and dedupes required checks", () => {
  expect(
    parseConfig({
      profile: "merged",
      baseRef: " develop ",
      branchPrefix: "deliveries/",
      maxAttempts: 5,
      requiredChecks: ["unit", "unit", "lint:ts"],
      decisionDueHours: 8,
      watchIntervalMs: 30_000,
    })
  ).toEqual({
    profile: "merged",
    baseRef: "develop",
    branchPrefix: "deliveries/",
    maxAttempts: 5,
    requiredChecks: ["unit", "lint:ts"],
    decisionDueHours: 8,
    watchIntervalMs: 30_000,
  })
})

it.each([
  [{ profile: "released" }, /profile/],
  [{ baseRef: "a..b" }, /baseRef/],
  [{ baseRef: "-x" }, /baseRef/],
  [{ branchPrefix: "no-slash" }, /branchPrefix/],
  [{ maxAttempts: 0 }, /maxAttempts/],
  [{ maxAttempts: 1.5 }, /maxAttempts/],
  [{ requiredChecks: ["has space"] }, /requiredChecks/],
  [{ decisionDueHours: 721 }, /decisionDueHours/],
  [{ watchIntervalMs: 1_000 }, /watchIntervalMs/],
])("refuses %j, naming the field", (raw, pattern) => {
  expect(() => parseConfig(raw)).toThrow(pattern)
})

it("declares the same bounds in the schema the console renders", () => {
  expect(configSchema.properties.maxAttempts).toMatchObject({ minimum: 1, maximum: 10 })
  expect(configSchema.properties.profile.enum).toEqual(["pr-reviewed", "merged"])
  expect(configSchema.properties.watchIntervalMs.minimum).toBe(30_000)
})
