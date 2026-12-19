/** @jest-environment node */
import { readFileSync } from "node:fs"
import path from "node:path"

import {
  agentsMatch,
  ifConditionMatches,
  matcherMatches,
  resolveAgentIdentity,
  usesSdkModelMatcher,
} from "./matcher"

const MATCHER_TABLE = path.join(__dirname, "..", "..", "..", "hooks", "matcher-conformance.json")

describe("matcherMatches", () => {
  it("matches everything when omitted, empty or a star", () => {
    for (const m of [undefined, null, "", "   ", "*"]) expect(matcherMatches(m, "Bash")).toBe(true)
  })

  it("treats a pipe set as exact names", () => {
    expect(matcherMatches("Bash|Edit", "Bash")).toBe(true)
    expect(matcherMatches("Bash|Edit", "Edit")).toBe(true)
    expect(matcherMatches("Bash|Edit", "Read")).toBe(false)
  })

  it("falls back to an unanchored regex; an invalid one matches nothing", () => {
    expect(matcherMatches("^Notebook", "NotebookEdit")).toBe(true)
    expect(matcherMatches("^Notebook", "Read")).toBe(false)
    expect(matcherMatches("mcp__.*__write.*", "mcp__github__write_file")).toBe(true)
    expect(matcherMatches("(", "anything")).toBe(false)
  })

  it("follows the shared conformance table every runner reads", () => {
    const table = JSON.parse(readFileSync(MATCHER_TABLE, "utf8")) as {
      cases: { matcher: string | null; target: string; expected: boolean; why: string }[]
      narrowCases: { matcher: string | null; target: string; expected: boolean; why: string }[]
    }
    expect(table.cases.length).toBeGreaterThan(0)
    expect(table.narrowCases.length).toBeGreaterThan(0)
    for (const [cases, narrow] of [
      [table.cases, false],
      [table.narrowCases, true],
    ] as const) {
      for (const c of cases) {
        expect({ case: c, got: matcherMatches(c.matcher, c.target, narrow) }).toEqual({
          case: c,
          got: c.expected,
        })
      }
    }
  })
})

it("delegates model filters only to the SDK", () => {
  expect(usesSdkModelMatcher("PreModelSwitch")).toBe(true)
  expect(usesSdkModelMatcher("PostModelSwitch")).toBe(true)
  expect(usesSdkModelMatcher("Stop")).toBe(false)
  expect(usesSdkModelMatcher("PreToolUse")).toBe(false)
})

describe("resolveAgentIdentity", () => {
  const session = { agentKind: "teammate", agentRef: "reviewer" }

  it("uses the host identity for turns without a Task subagent", () => {
    expect(resolveAgentIdentity({ tool_name: "Bash" }, session)).toEqual({
      agent_kind: "teammate",
      agent_ref: "reviewer",
    })
    expect(resolveAgentIdentity({ tool_name: "Bash" })).toEqual({})
  })

  it("prefers the SDK subagent and uses its id when the type is missing", () => {
    expect(resolveAgentIdentity({ agent_id: "ag_1", agent_type: "explore" }, session)).toEqual({
      agent_kind: "subagent",
      agent_ref: "explore",
    })
    expect(resolveAgentIdentity({ agent_id: "ag_1" }, session)).toEqual({
      agent_kind: "subagent",
      agent_ref: "ag_1",
    })
  })
})

describe("agentsMatch", () => {
  const id = { agent_kind: "teammate", agent_ref: "reviewer" }

  it("matches everything when the selector is absent or a star", () => {
    for (const sel of [undefined, null, "", "*"]) expect(agentsMatch(sel, id)).toBe(true)
    // An absent selector keeps every pre-existing config running.
    expect(agentsMatch(undefined, {})).toBe(true)
  })

  it("matches the kind or the ref with matcher syntax", () => {
    expect(agentsMatch("teammate", id)).toBe(true)
    expect(agentsMatch("reviewer", id)).toBe(true)
    expect(agentsMatch("chat|teammate", id)).toBe(true)
    expect(agentsMatch("^review", id)).toBe(true)
    expect(agentsMatch("chat", id)).toBe(false)
    expect(agentsMatch("planner", id)).toBe(false)
  })

  it("never matches a present selector against an unidentified event", () => {
    expect(agentsMatch("teammate", {})).toBe(false)
    expect(agentsMatch("teammate", { agent_kind: "" })).toBe(false)
    expect(agentsMatch("teammate", undefined)).toBe(false)
  })
})

it("bounds matcher complexity", () => {
  expect(matcherMatches("(a+)+", "aa")).toBe(false)
  expect(matcherMatches("a?".repeat(300), "aa")).toBe(false)
})

describe("ifConditionMatches", () => {
  it("matches tool names, globs, domain rules, and parameter rules", () => {
    expect(ifConditionMatches(undefined, "Bash", { command: "ls" })).toBe(true)
    expect(ifConditionMatches("Bash", "Bash", { command: "ls" })).toBe(true)
    expect(ifConditionMatches("Bash(git *)", "Bash", { command: "git status" })).toBe(true)
    expect(ifConditionMatches("Bash(git *)", "Bash", { command: "rm -rf /" })).toBe(false)
    expect(ifConditionMatches("Edit(*.ts)", "Edit", { file_path: "src/app.ts" })).toBe(true)
    expect(ifConditionMatches("Edit(*.ts)", "Edit", { file_path: "src/app.rs" })).toBe(false)
    expect(
      ifConditionMatches("WebFetch(domain:example.com)", "WebFetch", {
        url: "https://example.com/docs",
      })
    ).toBe(true)
    expect(
      ifConditionMatches("WebFetch(domain:example.com)", "WebFetch", {
        url: "https://evil.test/docs",
      })
    ).toBe(false)
    expect(
      ifConditionMatches("mcp__github__create_pr(repo:acme*)", "mcp__github__create_pr", {
        repo: "acme-web",
      })
    ).toBe(true)
    expect(
      ifConditionMatches("mcp__github__create_pr(repo:acme*)", "mcp__github__create_pr", {
        repo: "other-org",
      })
    ).toBe(false)
    // A scoped tool rule never fires on a non-tool event.
    expect(ifConditionMatches("Bash(git *)", undefined, undefined)).toBe(false)
  })
})
