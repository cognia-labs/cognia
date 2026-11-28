/** @jest-environment node */
import { readFileSync } from "node:fs"
import path from "node:path"

import { runHookGroups } from "./run-groups"
import {
  BUILTIN_TOOL_PREFIX,
  DECLARED_TOOL_KIND_ALIASES,
  HOOK_TOOL_KINDS,
  hookToolKind,
  isToolHookEvent,
  NATIVE_TOOL_KINDS,
  toolKindsMatch,
  withToolKind,
} from "./tool-kind"

// `hooks/tool-kinds.json` is the copy the Rust runner reads (ADR-0040, D18):
// these constants must equal it, and both suites run its cases.
const TABLE = path.join(__dirname, "..", "..", "..", "hooks", "tool-kinds.json")

interface Table {
  kinds: string[]
  aliases: Record<string, string>
  builtinToolPrefix: string
  tools: Record<string, { kind: string; runtimes: string[] }>
  kindCases: { tool: string | null; declared: string | null; kind: string }[]
  selectorCases: { selector: string | null; kind: string | null; expected: boolean }[]
}

const table = JSON.parse(readFileSync(TABLE, "utf8")) as Table

describe("tool kinds", () => {
  it("equal the cross-runner table", () => {
    expect([...HOOK_TOOL_KINDS]).toEqual(table.kinds)
    expect(DECLARED_TOOL_KIND_ALIASES).toEqual(table.aliases)
    expect(BUILTIN_TOOL_PREFIX).toBe(table.builtinToolPrefix)
    expect(NATIVE_TOOL_KINDS).toEqual(table.tools)
  })

  it("name only canonical kinds", () => {
    const kinds = new Set<string>(table.kinds)
    for (const entry of Object.values(table.tools)) expect(kinds.has(entry.kind)).toBe(true)
    for (const kind of Object.values(table.aliases)) expect(kinds.has(kind)).toBe(true)
  })

  it.each(table.kindCases.map((c) => [c.tool, c.declared, c.kind] as const))(
    "%p declared %p is %p",
    (tool, declared, kind) => {
      expect(hookToolKind(tool, declared)).toBe(kind)
    }
  )

  it.each(table.selectorCases.map((c) => [c.selector, c.kind, c.expected] as const))(
    "selector %p on kind %p matches: %p",
    (selector, kind, expected) => {
      expect(toolKindsMatch(selector, kind)).toBe(expected)
    }
  )
})

describe("withToolKind", () => {
  it("adds the kind to a tool event and keeps one already set", () => {
    expect(withToolKind("PreToolUse", { tool_name: "bash" })).toEqual({
      tool_name: "bash",
      tool_kind: "execute",
    })
    expect(withToolKind("PostToolUse", { tool_name: "x" }, "edit")).toMatchObject({
      tool_kind: "edit",
    })
    expect(withToolKind("PreToolUse", { tool_name: "Bash", tool_kind: "read" })).toMatchObject({
      tool_kind: "read",
    })
  })

  it("leaves any other event alone", () => {
    expect(isToolHookEvent("UserPromptSubmit")).toBe(false)
    expect(withToolKind("UserPromptSubmit", { prompt: "Bash" })).toEqual({ prompt: "Bash" })
  })
})

describe("toolKinds groups", () => {
  it("run on every agent's shell and on nothing else", async () => {
    const ran: string[] = []
    const run = (toolKind: string | undefined) =>
      runHookGroups({
        eventName: "PreToolUse",
        groups: [{ toolKinds: "execute", hooks: [{ type: "command", command: "guard" }] }],
        target: "shell",
        ...(toolKind ? { toolKind } : {}),
        execute: () => {
          ran.push(toolKind ?? "none")
          return {}
        },
        policyOf: () => ({ policyClass: "user", failClosed: false }),
      })
    await run("execute")
    await run("edit")
    await run(undefined)
    expect(ran).toEqual(["execute"])
  })
})
