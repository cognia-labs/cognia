import { READING_BOUNDS, resolveReadingSettings } from "./settings"

it("preserves compatible defaults and resolves app, character, then session overrides", () => {
  expect(resolveReadingSettings()).toMatchObject({ enabled: false, maxCalls: 32 })
  expect(
    resolveReadingSettings({ enabled: true, maxCalls: 10 }, { maxCalls: 5 }, { maxCalls: 2 })
  ).toMatchObject({ enabled: true, maxCalls: 2 })
})
it("clamps budgets, rejects invalid numeric overrides and permits explicit zero budgets", () => {
  expect(
    resolveReadingSettings({
      maxCalls: 99999,
      totalReadChars: 0,
      summaryMaxChars: NaN,
      maxReadChars: -1,
    })
  ).toMatchObject({ maxCalls: 1000, totalReadChars: 0, summaryMaxChars: 500, maxReadChars: 1 })
})

it("shares every numeric control bound with runtime clamping", () => {
  for (const [field, [min, max]] of Object.entries(READING_BOUNDS)) {
    expect(resolveReadingSettings({ [field]: -1 })).toHaveProperty(field, min)
    expect(resolveReadingSettings({ [field]: max + 1 })).toHaveProperty(field, max)
  }
})
