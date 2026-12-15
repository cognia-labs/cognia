/** @jest-environment node */
import { readFileSync } from "node:fs"
import path from "node:path"

import {
  canonicalJson,
  entryEffect,
  entryResult,
  fnv1a64Hex,
  hookTimingsOf,
  hookEntryIdentity,
  hookEntryIds,
  refineEntryEffect,
  skippedBecause,
  type HookEntryAudit,
} from "./entry-audit"
import { fencedHookOutcome, hookFailure } from "./failure"
import type { HookGroup } from "./types"

// `hooks/entry-id-conformance.json` is read by this suite and by the Rust
// runner's (crates/cognia-hooks/src/audit.rs), so the two runners give one
// entry one id.
const TABLE = path.join(__dirname, "..", "..", "..", "hooks", "entry-id-conformance.json")

interface Case {
  name: string
  event: string
  groups: HookGroup[]
  identities: string[][]
  ids: string[][]
}

const table = JSON.parse(readFileSync(TABLE, "utf8")) as { cases: Case[] }

it("only forwards measured durations, including zero", () => {
  const raw = {
    spawnMs: 0,
    budgetWaitMs: -2,
    trustCheckMs: NaN,
    pluginRoundTripMs: 1.2,
    command: "private",
  }
  expect(hookTimingsOf(raw)).toEqual({ spawnMs: 0, pluginRoundTripMs: 1.2 })
})

describe("entry id conformance", () => {
  it.each(table.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(
      c.groups.map((group) =>
        (group.hooks ?? []).map((handler) => hookEntryIdentity(c.event, group, handler))
      )
    ).toEqual(c.identities)
    expect(hookEntryIds(c.event, c.groups)).toEqual(c.ids)
  })

  it("covers the cases each runner must agree on", () => {
    const names = table.cases.map((c) => c.name)
    expect(names).toEqual(
      expect.arrayContaining([
        "key order does not matter",
        "header values are left out",
        "a repeated entry is numbered",
        "selectors and non-ASCII text",
        "an integral float is written as an integer",
      ])
    )
  })
})

describe("fnv1a64Hex", () => {
  it.each(["中文与🪝", "\u0000\u0001\u007f\u0080", "\ud800", "0123456789abcdef".repeat(512)])(
    "matches the 64-bit reference including UTF-8 and carry propagation (case %#)",
    (text) => {
      let hash = BigInt("0xcbf29ce484222325")
      const prime = BigInt("0x100000001b3")
      for (const byte of new TextEncoder().encode(text)) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * prime)
      }
      expect(fnv1a64Hex(text)).toBe(hash.toString(16).padStart(16, "0"))
    }
  )

  it("matches the published FNV-1a 64 vectors", () => {
    expect(fnv1a64Hex("")).toBe("cbf29ce484222325")
    expect(fnv1a64Hex("a")).toBe("af63dc4c8601ec8c")
    expect(fnv1a64Hex("foobar")).toBe("85944171f73967e8")
  })
})

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 0, y: undefined }], c: null } })).toBe(
      '{"a":{"c":null,"d":[1,{"z":0}]},"b":1}'
    )
  })
})

describe("hookEntryIds", () => {
  it("never carries a header value, and an edited entry is a different entry", () => {
    const handler = { type: "http", url: "https://x", headers: { Authorization: "Bearer secret" } }
    const group: HookGroup = { source: "user", hooks: [handler] }
    expect(hookEntryIdentity("Stop", group, handler)).not.toContain("secret")
    const [[before]] = hookEntryIds("Stop", [group])
    const [[after]] = hookEntryIds("Stop", [
      { ...group, hooks: [{ ...handler, url: "https://y" }] },
    ])
    expect(before).toMatch(/^hk_[0-9a-f]{16}$/)
    expect(after).not.toBe(before)
  })

  it("leaves a malformed group without ids and keeps the others aligned", () => {
    const ids = hookEntryIds("Stop", [
      null,
      { hooks: "x" as unknown as HookGroup["hooks"] },
      { hooks: [{ type: "command", command: "a" }] },
    ])
    expect(ids[0]).toEqual([])
    expect(ids[1]).toEqual([])
    expect(ids[2]).toHaveLength(1)
  })
})

describe("entry outcome", () => {
  it("names a handler that never ran as skipped", () => {
    expect(skippedBecause(hookFailure.unavailable("mcp_tool"))).toBe("unavailable")
    expect(skippedBecause(fencedHookOutcome("PreToolUse", "http"))).toBe("fenced")
    expect(skippedBecause(hookFailure.invalid("no command"))).toBe("invalid")
    expect(skippedBecause(hookFailure.exit(1))).toBeUndefined()
  })

  it("reads what a handler decided, strongest first", () => {
    expect(entryResult({ block: "no", failure: "exit" }, false)).toBe("blocked")
    expect(entryResult(hookFailure.timeout(5), false)).toBe("failed")
    expect(entryResult({}, true)).toBe("detached")
    expect(entryResult({ permissionDecision: "ask" }, false)).toBe("asked")
    expect(entryResult({ permissionDecision: "defer" }, false)).toBe("deferred")
    expect(entryResult({ permissionDecision: "allow" }, false)).toBe("allowed")
    expect(entryResult({ updatedInput: { a: 1 } }, false)).toBe("rewrote")
    expect(entryResult({ updatedToolOutput: "x" }, false)).toBe("rewrote")
    expect(entryResult({ additionalContext: "ctx" }, false)).toBe("context")
    expect(entryResult({}, false)).toBe("none")
  })

  it("says a decision took effect only where the entry point acts on it", () => {
    // No cell: the runner's caller acts on the decision.
    expect(entryEffect("blocked")).toBe("applied")
    expect(entryEffect("blocked", ["deny", "inject"])).toBe("applied")
    expect(entryEffect("blocked", ["observe"])).toBe("observed")
    expect(entryEffect("rewrote", ["deny", "inject"])).toBe("observed")
    expect(entryEffect("allowed", ["deny", "ask"])).toBe("applied")
    expect(entryEffect("failed", ["deny"])).toBe("none")
    expect(entryEffect("detached")).toBe("none")
    expect(entryEffect("none")).toBe("none")
  })

  it("refines a runner's applied record by where the event ran", () => {
    const record: HookEntryAudit = {
      entryId: "hk_1",
      event: "SessionEnd",
      stage: "ran",
      result: "context",
      effect: "applied",
    }
    expect(refineEntryEffect(record, ["observe"]).effect).toBe("observed")
    expect(refineEntryEffect(record, ["inject"])).toEqual(record)
    const quiet: HookEntryAudit = { ...record, result: "none", effect: "none" }
    expect(refineEntryEffect(quiet, [])).toBe(quiet)
  })
})
