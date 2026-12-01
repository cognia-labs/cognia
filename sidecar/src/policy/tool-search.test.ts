import { test } from "node:test"
import assert from "node:assert/strict"
import {
  CORE_ALWAYS_LOAD_HOST_TOOLS,
  makeServerAlwaysLoad,
  alwaysLoadToolSet,
  resolveToolSearchMode,
  stampUserServersAlwaysLoad,
} from "./tool-search.ts"

type Json = Record<string, unknown>

test("tool search OFF (default) → every server stays always-load", () => {
  const pred = makeServerAlwaysLoad({})
  assert.equal(pred("cognia-tools"), true)
  assert.equal(pred("anything"), true)
})

test("tool search OFF ignores alwaysLoadServers (everything resident anyway)", () => {
  const pred = makeServerAlwaysLoad({ alwaysLoadServers: ["x"] })
  assert.equal(pred("x"), true)
  assert.equal(pred("y"), true)
})

test("tool search ON → only listed servers stay always-load, rest defer", () => {
  const pred = makeServerAlwaysLoad({
    toolSearchEnabled: true,
    alwaysLoadServers: ["cognia-tools", "a2ui-bridge"],
  })
  assert.equal(pred("cognia-tools"), true)
  assert.equal(pred("a2ui-bridge"), true)
  assert.equal(pred("some-mcp"), false)
})

test("tool search ON with empty list → everything defers", () => {
  const pred = makeServerAlwaysLoad({ toolSearchEnabled: true })
  assert.equal(pred("cognia-tools"), false)
  assert.equal(pred("x"), false)
})

test("alwaysLoadToolSet returns the configured names as a Set", () => {
  assert.deepEqual([...alwaysLoadToolSet({ alwaysLoadTools: ["a", "b"] })], ["a", "b"])
  assert.equal(alwaysLoadToolSet({}).size, 0)
  assert.equal(alwaysLoadToolSet({ alwaysLoadTools: "nope" }).size, 0)
})

test("stampUserServersAlwaysLoad stamps only servers the predicate keeps resident", () => {
  const servers = {
    keep: { type: "stdio", command: "x" },
    defer: { type: "http", url: "u" },
  }
  const pred = (name: string) => name === "keep"
  const out = stampUserServersAlwaysLoad(servers, pred)
  assert.deepEqual(out.keep, { type: "stdio", command: "x", alwaysLoad: true })
  assert.deepEqual(out.defer, { type: "http", url: "u" })
  // Input is not mutated.
  assert.equal("alwaysLoad" in servers.keep, false)
})

test("stampUserServersAlwaysLoad passes through non-object configs untouched", () => {
  const out = stampUserServersAlwaysLoad({ a: null, b: "str" }, () => true)
  assert.equal(out.a, null)
  assert.equal(out.b, "str")
})

test("stampUserServersAlwaysLoad handles undefined/empty maps", () => {
  assert.deepEqual(
    stampUserServersAlwaysLoad(undefined, () => true),
    {}
  )
  assert.deepEqual(
    stampUserServersAlwaysLoad({}, () => true),
    {}
  )
})

test("end-to-end: OFF policy stamps every user server resident", () => {
  const sendOptions = { mcpServers: { a: { type: "stdio" }, b: { type: "http" } } }
  const pred = makeServerAlwaysLoad(sendOptions)
  const out = stampUserServersAlwaysLoad(sendOptions.mcpServers, pred) as Record<string, Json>
  assert.equal(out.a?.alwaysLoad, true)
  assert.equal(out.b?.alwaysLoad, true)
})

test("end-to-end: ON policy stamps only the allowlisted user server", () => {
  const sendOptions = {
    toolSearchEnabled: true,
    alwaysLoadServers: ["a"],
    mcpServers: { a: { type: "stdio" }, b: { type: "http" } },
  }
  const pred = makeServerAlwaysLoad(sendOptions)
  const out = stampUserServersAlwaysLoad(sendOptions.mcpServers, pred) as Record<string, Json>
  assert.equal(out.a?.alwaysLoad, true)
  assert.equal("alwaysLoad" in (out.b ?? {}), false)
})

test("3-state toolSearchMode: auto does not force-stamp unpinned servers; off stamps all; core host tools are pinned", () => {
  assert.equal(resolveToolSearchMode({ toolSearchMode: "auto" }), "auto")
  assert.equal(resolveToolSearchMode({ toolSearchMode: "on" }), "on")
  assert.equal(resolveToolSearchMode({ toolSearchMode: "off" }), "off")
  assert.equal(resolveToolSearchMode({ toolSearchEnabled: true }), "on")
  assert.equal(resolveToolSearchMode({}), "off")

  const autoPred = makeServerAlwaysLoad({ toolSearchMode: "auto", alwaysLoadServers: ["pinned"] })
  assert.equal(autoPred("pinned"), true)
  assert.equal(autoPred("other-mcp"), false)

  const offPred = makeServerAlwaysLoad({ toolSearchMode: "off" })
  assert.equal(offPred("other-mcp"), true)

  for (const name of [
    "ask_user",
    "load_skill",
    "load_skill_resource",
    "web_search",
    "web_fetch",
    "dispatch_agent",
    "working_set",
  ]) {
    assert.equal(CORE_ALWAYS_LOAD_HOST_TOOLS.has(name), true, `${name} should be pinned resident`)
  }
})
