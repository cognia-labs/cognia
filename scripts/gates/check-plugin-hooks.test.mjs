import { test } from "node:test"
import assert from "node:assert/strict"

import {
  evaluate,
  hasFireSite,
  parseContract,
  parseNormalizedHookPoints,
  runAudit,
} from "./check-plugin-hooks.mjs"

const CONTRACT_FIXTURE = `
export const CANONICAL_HOOK_POINTS = [
  "onLoad",
  // a comment naming "onGhost" must not be parsed as a hook
  "onScheduledTaskCreate",
] as const

const VIRTUAL_HOOK_POINTS = new Set<CanonicalHookPoint>([
  // "onCommented" is a comment, not an entry
  "onScheduledTaskCreate",
])

export const HOOK_POINT_BINDING = "lib/plugin/messaging/hooks-system.ts"
`

test("parseContract reads hooks, virtual set and binding, ignoring comments", () => {
  const parsed = parseContract(CONTRACT_FIXTURE)
  assert.deepEqual(parsed.hooks, ["onLoad", "onScheduledTaskCreate"])
  assert.deepEqual(parsed.virtual, ["onScheduledTaskCreate"])
  assert.equal(parsed.binding, "lib/plugin/messaging/hooks-system.ts")
})

test("hasFireSite matches whole words only", () => {
  assert.equal(hasFireSite("hooks.onLoad(x)", "onLoad"), true)
  // onLoadExtra must not satisfy onLoad
  assert.equal(hasFireSite("hooks.onLoadExtra(x)", "onLoad"), false)
  assert.equal(hasFireSite("// hooks.onLoad()", "onLoad"), false)
  assert.equal(hasFireSite("const description = 'onLoad';", "onLoad"), false)
})

// F11: the message dispatchers call through a non-null assertion, which the
// gate used to read as no call at all.
test("hasFireSite sees a call through a non-null assertion, parentheses or a cast", () => {
  assert.equal(hasFireSite("registered.hooks.onMessageSend!(message)", "onMessageSend"), true)
  assert.equal(hasFireSite("(registered.hooks.onMessageSend)(message)", "onMessageSend"), true)
  assert.equal(
    hasFireSite("(registered.hooks.onMessageSend as Handler)(message)", "onMessageSend"),
    true
  )
})

test("hasFireSite does not count a hook that is only checked, never called", () => {
  assert.equal(
    hasFireSite("if (registered?.hooks.onMessageSend) log('present')", "onMessageSend"),
    false
  )
  assert.equal(
    hasFireSite("const handler = registered.hooks.onMessageSend!", "onMessageSend"),
    false
  )
})

test("parses an empty virtual set after formatter compaction", () => {
  const source = CONTRACT_FIXTURE.replace(
    /new Set<CanonicalHookPoint>\(\[[\s\S]*?\]\)/,
    "new Set<CanonicalHookPoint>([])"
  )
  assert.deepEqual(parseContract(source).virtual, [])
})

test("green: implemented hook fires, virtual hook does not", () => {
  const report = evaluate({
    hooks: ["onLoad", "onScheduledTaskCreate"],
    virtual: ["onScheduledTaskCreate"],
    bindingSource: "await this.executeHook('onLoad', ...)",
    binding: "hooks-system.ts",
  })
  assert.equal(report.ok, true)
  assert.deepEqual(report.errors, [])
  assert.equal(report.total, 2)
  assert.equal(report.virtual, 1)
})

test("red: a hook contracted as implemented that nothing fires", () => {
  const report = evaluate({
    hooks: ["onLoad"],
    virtual: [],
    bindingSource: "// nothing here",
    binding: "hooks-system.ts",
  })
  assert.equal(report.ok, false)
  assert.equal(report.errors.length, 1)
  assert.match(report.errors[0], /\[implemented-never-fired\]/)
  assert.match(report.errors[0], /onLoad/)
})

test("red: a hook still marked virtual after it was wired up", () => {
  const report = evaluate({
    hooks: ["onScheduledTaskCreate"],
    virtual: ["onScheduledTaskCreate"],
    bindingSource: "await this.executeHook('onScheduledTaskCreate', ...)",
    binding: "hooks-system.ts",
  })
  assert.equal(report.ok, false)
  assert.equal(report.errors.length, 1)
  assert.match(report.errors[0], /\[virtual-but-fired\]/)
})

test("red: VIRTUAL_HOOK_POINTS naming a hook that is not canonical", () => {
  const report = evaluate({
    hooks: ["onLoad"],
    virtual: ["onTypoed"],
    bindingSource: "hooks.onLoad()",
    binding: "hooks-system.ts",
  })
  assert.equal(report.ok, false)
  assert.match(report.errors[0], /\[virtual-unknown\]/)
})

test("the real repo passes with all hooks backed by dispatchers", () => {
  const report = runAudit()
  assert.equal(report.ok, true, report.errors.join("\n"))
  assert.ok(report.total > 100, `expected the full hook catalog, saw ${report.total}`)
  assert.equal(report.virtual, 0)
})

test("normalized hooks require a mapping and a live semantic dispatch", () => {
  const mapping = parseNormalizedHookPoints(`
const LEGACY_HOOK_POINTS: Readonly<Record<NormalizedLegacyHook, string>> = Object.freeze({
  onPostToolUse: "tool.result.project",
})
`)
  assert.deepEqual(mapping, { onPostToolUse: "tool.result.project" })
  const base = {
    hooks: ["onPostToolUse"],
    virtual: [],
    binding: "hooks-system.ts",
    normalizedHookPoints: mapping,
  }
  assert.equal(
    evaluate({ ...base, bindingSource: 'dispatchTransform("tool.result.project", value)' }).ok,
    true
  )
  assert.equal(
    evaluate({ ...base, bindingSource: 'dispatchTransform("tool.other", value)' }).ok,
    false
  )
  assert.equal(
    evaluate({
      ...base,
      bindingSource: 'dispatchTransform("tool.result.project", value)',
      virtual: ["onPostToolUse"],
    }).ok,
    false
  )
})
