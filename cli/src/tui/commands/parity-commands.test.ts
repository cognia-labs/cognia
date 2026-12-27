import { PARITY_COMMANDS } from "./parity-commands"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"
import type { CommandContext, CommandDescriptor } from "./types"
import type { TuiState } from "../state/types"

function find(name: string): CommandDescriptor {
  const d = PARITY_COMMANDS.find((c) => c.name === name)
  if (!d) throw new Error(`missing descriptor ${name}`)
  return d
}

function ctx(args = "", provider = "anthropic"): CommandContext {
  const config = { ...DEFAULT_RESOLVED_CONFIG, cwd: "/work", provider }
  return { state: { usage: undefined } as TuiState, config, version: "1.0.0", args }
}

describe("PARITY_COMMANDS", () => {
  it("has unique names and aliases with non-empty descriptions", () => {
    const seen = new Set<string>()
    for (const c of PARITY_COMMANDS) {
      expect(c.description.length).toBeGreaterThan(0)
      for (const id of [c.name, ...(c.aliases ?? [])]) {
        expect(seen.has(id)).toBe(false)
        seen.add(id)
      }
    }
  })

  it("/context routes through the runtime (so it can append the SDK breakdown)", () => {
    expect(find("context").handler!(ctx())).toEqual({
      kind: "runtime",
      runtime: { feature: "context", action: "run" },
    })
  })

  it("/compact emits a compact effect (path-agnostic) carrying any focus", () => {
    expect(find("compact").argumentHint).toContain("--from")
    expect(find("compact").handler!(ctx("--from 0 focus", "openai"))).toEqual({
      kind: "compact",
      fromCheckpoint: 0,
      focus: "focus",
    })
    expect(find("compact").handler!(ctx(""))).toEqual({ kind: "compact", focus: undefined })
    expect(find("compact").handler!(ctx("the API changes", "deepseek"))).toEqual({
      kind: "compact",
      focus: "the API changes",
    })
  })

  it("/diff emits a gitDiff effect (App shells git diff)", () => {
    expect(find("diff").handler!(ctx())).toEqual({ kind: "gitDiff" })
    expect(find("diff").aliases).toContain("changes")
    expect(find("diff").handler!(ctx("-w"))).toEqual({ kind: "gitDiff", ignoreWhitespace: true })
    expect(find("diff").handler!(ctx(" -w main "))).toEqual({
      kind: "gitDiff",
      baseRef: "main",
      ignoreWhitespace: true,
    })
    expect(find("diff").handler!(ctx(" main "))).toEqual({ kind: "gitDiff", baseRef: "main" })
  })

  it("/analyze emits an analyzeBash effect (App debugs the last failed !command)", () => {
    expect(find("analyze").handler!(ctx())).toEqual({ kind: "analyzeBash" })
    expect(find("analyze").aliases).toContain("debug")
  })

  it("/export emits a run runtime request carrying the format arg", () => {
    expect(find("export").handler!(ctx("jsonl"))).toEqual({
      kind: "runtime",
      runtime: { feature: "export", action: "run", arg: "jsonl" },
    })
  })

  it("/resume opens the session picker (openSessions effect)", () => {
    expect(find("resume").handler!(ctx())).toEqual({ kind: "openSessions" })
  })

  it("/resume <id> resumes that session directly (resumeSession effect)", () => {
    expect(find("resume").handler!(ctx("s-42"))).toEqual({ kind: "resumeSession", id: "s-42" })
  })

  it("/continue resumes the most recent session directly (resumeLast effect)", () => {
    expect(find("continue").handler!(ctx())).toEqual({ kind: "resumeLast" })
  })

  it("/doctor and /init emit their runtime requests", () => {
    expect(find("doctor").handler!(ctx())).toEqual({
      kind: "runtime",
      runtime: { feature: "doctor", action: "run" },
    })
    expect(find("init").handler!(ctx())).toEqual({
      kind: "runtime",
      runtime: { feature: "init", action: "run" },
    })
  })

  it("/init subcommands route to their init actions", () => {
    const init = find("init")
    const sub = (name: string) => {
      const s = init.subcommands?.find((c) => c.name === name)
      if (!s) throw new Error(`missing /init subcommand ${name}`)
      return s.handler(ctx())
    }
    expect(sub("create")).toEqual({
      kind: "runtime",
      runtime: { feature: "init", action: "create" },
    })
    expect(sub("rewrite")).toEqual({
      kind: "runtime",
      runtime: { feature: "init", action: "rewrite" },
    })
    expect(init.subcommands?.some((c) => c.name === "regenerate" || c.name === "optimize")).toBe(
      false
    )
    expect(sub("preview")).toEqual({
      kind: "runtime",
      runtime: { feature: "init", action: "preview" },
    })
    expect(sub("scaffold")).toEqual({
      kind: "runtime",
      runtime: { feature: "init", action: "scaffold" },
    })
    expect(sub("apply")).toEqual({ kind: "runtime", runtime: { feature: "init", action: "apply" } })
  })

  it("/permissions lists by default and routes its clear subcommand", () => {
    const cmd = find("permissions")
    expect(cmd.handler!(ctx())).toEqual({
      kind: "runtime",
      runtime: { feature: "permissions", action: "list" },
    })
    const clear = cmd.subcommands?.find((s) => s.name === "clear")
    expect(clear?.handler(ctx())).toEqual({
      kind: "runtime",
      runtime: { feature: "permissions", action: "clear" },
    })
    const remove = cmd.subcommands?.find((s) => s.name === "remove")
    expect(remove?.handler(ctx("Bash"))).toEqual({
      kind: "runtime",
      runtime: { feature: "permissions", action: "remove", arg: "Bash" },
    })
  })

  it("/rewind <scope> without a number opens the picker instead of rewinding to #0 (R01)", () => {
    const rewind = find("rewind")
    const sub = (name: string) => rewind.subcommands!.find((s) => s.name === name)!
    expect(sub("apply").handler(ctx(""))).toEqual({ kind: "rewindList", scope: "both" })
    expect(sub("files").handler(ctx("  "))).toEqual({ kind: "rewindList", scope: "files" })
    expect(sub("conversation").handler(ctx(""))).toEqual({
      kind: "rewindList",
      scope: "conversation",
    })
    // An explicit 0 still means checkpoint #0.
    expect(sub("files").handler(ctx("0"))).toEqual({ kind: "rewind", seq: 0, scope: "files" })
    expect(sub("apply").handler(ctx(" 12 "))).toEqual({ kind: "rewind", seq: 12, scope: "both" })
    for (const bad of ["-1", "1.5", "1e2", "0x1", "two"]) {
      expect(sub("files").handler(ctx(bad))).toEqual({
        kind: "notice",
        message: "Usage: /rewind files [seq] — without a number it opens the list.",
      })
    }
  })

  it("bare /rewind opens the list, and /rewind <seq> asks for the scope", () => {
    const rewind = find("rewind")
    expect(rewind.aliases).toContain("undo")
    expect(rewind.handler!(ctx(""))).toEqual({ kind: "rewindList" })
    expect(rewind.handler!(ctx("3"))).toEqual({ kind: "rewindScopes", seq: 3 })
    expect(rewind.handler!(ctx("both"))).toEqual({
      kind: "notice",
      message: "Usage: /rewind apply [seq] — without a number it opens the list.",
    })
  })

  it("/rewind patch lists snapshots without args and targets a recovery id when supplied", () => {
    const rewind = find("rewind")
    const patch = rewind.subcommands?.find((s) => s.name === "patch")
    expect(patch).toBeDefined()
    expect(patch?.handler(ctx(""))).toEqual({ kind: "recoverPatch" })
    expect(patch?.handler(ctx("  rec-123  "))).toEqual({
      kind: "recoverPatch",
      recoveryId: "rec-123",
    })
  })

  it("/sandbox preserves status, on, off, completion, and usage semantics", () => {
    const sandbox = find("sandbox")
    expect(sandbox.handler!(ctx(""))).toEqual({ kind: "sandboxControl", action: "status" })
    expect(sandbox.handler!(ctx("status"))).toEqual({ kind: "sandboxControl", action: "status" })
    expect(sandbox.handler!(ctx("on"))).toEqual({ kind: "sandboxControl", action: "on" })
    expect(sandbox.handler!(ctx("enable"))).toEqual({ kind: "sandboxControl", action: "on" })
    expect(sandbox.handler!(ctx("off"))).toEqual({ kind: "sandboxControl", action: "off" })
    expect(sandbox.handler!(ctx("disable"))).toEqual({ kind: "sandboxControl", action: "off" })
    expect(sandbox.handler!(ctx("bogus"))).toEqual({
      kind: "notice",
      message: "Usage: /sandbox [status | on | off]",
    })
    expect(sandbox.completeArg?.({ config: {} as never, state: {} as never }, 0, "o")).toEqual([
      { value: "on" },
      { value: "off" },
    ])
  })
})

it("routes /redo to session rewind recovery", () => {
  expect(find("redo").handler!(ctx())).toEqual({ kind: "redo" })
})
