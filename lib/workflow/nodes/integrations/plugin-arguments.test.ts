import { parsePluginArguments } from "./plugin-arguments"

it("preserves object templates and whole-value expressions until the step runs", () => {
  const value = "{{ $trigger.payload.input }}"
  expect(parsePluginArguments(JSON.stringify({ value }))).toEqual({ value })
  expect(parsePluginArguments(JSON.stringify(value))).toBe(value)
})

it.each([
  "",
  "{",
  "[]",
  "null",
  '"{{ }}"',
  '"{{ trigger.payload }}"',
  '"{{ $trigger.payload. }}"',
  '"pre {{ $trigger.payload }}"',
])("keeps %p out of executable plugin arguments", (text) => {
  expect(parsePluginArguments(text)).toBeUndefined()
})
