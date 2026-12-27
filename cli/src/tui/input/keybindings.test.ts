/**
 * @jest-environment node
 */
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDABLE_ACTIONS,
  findKeybindingConflict,
  legacyAliasedStep,
  formatKeySpec,
  matchKeySpec,
  parseKeySequence,
  parseKeySpec,
  resolveChordEvent,
  workflowInspectionFallback,
  resolveKeybindings,
} from "./keybindings"
import type { KeyFlags } from "./keymap"

const ctrl = (input: string): [string, KeyFlags] => [input, { ctrl: true }]

describe("parseKeySpec", () => {
  it("parses a ctrl chord", () => {
    expect(parseKeySpec("ctrl+o")).toEqual({ ctrl: true, shift: false, meta: false, key: "o" })
  })
  it("is case-insensitive and trims", () => {
    expect(parseKeySpec(" Ctrl + G ")).toEqual({ ctrl: true, shift: false, meta: false, key: "g" })
  })
  it("treats alt/option/cmd as meta", () => {
    expect(parseKeySpec("alt+x")?.meta).toBe(true)
    expect(parseKeySpec("cmd+x")?.meta).toBe(true)
  })
  it("rejects an empty or modifier-only spec", () => {
    expect(parseKeySpec("")).toBeNull()
    expect(parseKeySpec("ctrl")).toBeNull()
  })
  it("rejects a multi-character base key", () => {
    expect(parseKeySpec("ctrl+tab")).toBeNull()
  })
})

describe("formatKeySpec", () => {
  it("renders a canonical display form", () => {
    expect(formatKeySpec("ctrl+o")).toBe("Ctrl+O")
    expect(formatKeySpec("ctrl+shift+x")).toBe("Ctrl+Shift+X")
  })
  it("returns a dash for an invalid spec", () => {
    expect(formatKeySpec("bogus+")).toBe("—")
  })
})

describe("matchKeySpec", () => {
  it("matches a ctrl chord against an Ink key event", () => {
    expect(matchKeySpec("ctrl+o", ...ctrl("o"))).toBe(true)
  })
  it("does not match the wrong letter or missing modifier", () => {
    expect(matchKeySpec("ctrl+o", ...ctrl("p"))).toBe(false)
    expect(matchKeySpec("ctrl+o", "o", {})).toBe(false)
  })
  it("requires shift/meta to match exactly", () => {
    expect(matchKeySpec("ctrl+o", "o", { ctrl: true, shift: true })).toBe(false)
  })
})

describe("resolveKeybindings", () => {
  it("returns the defaults when no overrides", () => {
    expect(resolveKeybindings(undefined)).toEqual(DEFAULT_KEYBINDINGS)
  })
  it("overlays valid overrides and ignores invalid ones", () => {
    const r = resolveKeybindings({ inspect: "ctrl+j", verboseToggle: "nonsense+" })
    expect(r.inspect).toBe("ctrl+j")
    // Invalid spec is ignored → default kept.
    expect(r.verboseToggle).toBe(DEFAULT_KEYBINDINGS.verboseToggle)
  })
  it("ignores unknown action ids in overrides", () => {
    const r = resolveKeybindings({ notAnAction: "ctrl+z" } as Record<string, string>)
    expect(r).toEqual(DEFAULT_KEYBINDINGS)
  })
})

describe("default keybindings avoid terminal control conflicts (P30)", () => {
  it("never binds ctrl+i, ctrl+s, or ctrl+z by default", () => {
    const defaults = Object.values(DEFAULT_KEYBINDINGS).map((s) => s.toLowerCase())
    expect(defaults).not.toContain("ctrl+i")
    expect(defaults).not.toContain("ctrl+s")
    expect(defaults).not.toContain("ctrl+z")
    expect(DEFAULT_KEYBINDINGS.workflowInspect).toBe("ctrl+x ctrl+g")
    expect(DEFAULT_KEYBINDINGS.copySelection).toBe("ctrl+x ctrl+y")
    expect(DEFAULT_KEYBINDINGS.undo).toBe("alt+z")
    expect(DEFAULT_KEYBINDINGS.composeInEditor).toBe("ctrl+x ctrl+d")
  })
})

describe("findKeybindingConflict (T25)", () => {
  it("refuses Ctrl+C alone or as either step, since the interrupt route consumes it first", () => {
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "ctrl+c")).toEqual({
      kind: "reserved",
      key: "Ctrl+C",
    })
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "ctrl+x ctrl+c")).toEqual({
      kind: "reserved",
      key: "Ctrl+C",
    })
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "ctrl+c ctrl+q")).toEqual({
      kind: "reserved",
      key: "Ctrl+C",
    })
    // The interrupt route ignores Shift/Alt, so those variants never fire either.
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "ctrl+shift+c")).toEqual({
      kind: "reserved",
      key: "Ctrl+Shift+C",
    })
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "alt+c")).toBeNull()
  })

  it("reports another action bound to the same whole sequence", () => {
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "ctrl+o")).toEqual({
      kind: "duplicate",
      key: "Ctrl+O",
      actions: ["verboseToggle"],
    })
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "Ctrl+X  Ctrl+A")).toEqual({
      kind: "duplicate",
      key: "Ctrl+X Ctrl+A",
      actions: ["copyTranscript"],
    })
  })

  it("reports a sequence whose first step is another action's whole binding", () => {
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "ctrl+f ctrl+b")).toEqual({
      kind: "shadowed",
      key: "Ctrl+F",
      sequence: "Ctrl+F Ctrl+B",
      actions: ["find"],
    })
    // That is exactly what the dispatcher does with such a table: Ctrl+F fires
    // find and the sequence never arms.
    const table = { ...DEFAULT_KEYBINDINGS, inspect: "ctrl+f ctrl+b" }
    expect(resolveChordEvent(table, ...ctrl("f"), null)).toEqual({ kind: "action", action: "find" })
  })

  it("reports a single key that is the first step of other actions' sequences", () => {
    const conflict = findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "ctrl+x")
    expect(conflict).toMatchObject({ kind: "shadows", key: "Ctrl+X" })
    expect(conflict?.kind === "shadows" && conflict.actions).toEqual(
      expect.arrayContaining(["sidebar", "attachmentsPanel", "copyLastUser", "selectionCycle"])
    )
  })

  it("accepts free keys, the action's own key, and leaves parsing to the caller", () => {
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "ctrl+g")).toBeNull()
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "ctrl+n")).toBeNull()
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "ctrl+x ctrl+r")).toBeNull()
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "ctrl+x ctrl+n")).toMatchObject({
      kind: "duplicate",
      actions: ["queueSubmit"],
    })
    expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, "inspect", "nonsense+")).toBeNull()
  })

  it("finds no conflict for any default binding", () => {
    for (const action of KEYBINDABLE_ACTIONS) {
      expect(findKeybindingConflict(DEFAULT_KEYBINDINGS, action, DEFAULT_KEYBINDINGS[action])).toBe(
        null
      )
    }
  })
})

describe("resolveKeybindings applies the same conflict rule at runtime (T25)", () => {
  const reachable = (table: ReturnType<typeof resolveKeybindings>) =>
    KEYBINDABLE_ACTIONS.every((a) => findKeybindingConflict(table, a, table[a]) === null)

  it("ignores an override hidden behind another action's key and keeps its default reachable", () => {
    const table = resolveKeybindings({ inspect: "ctrl+f ctrl+b" })
    expect(table.inspect).toBe(DEFAULT_KEYBINDINGS.inspect)
    expect(resolveChordEvent(table, ...ctrl("g"), null)).toEqual({
      kind: "action",
      action: "inspect",
    })
    expect(reachable(table)).toBe(true)
  })

  it("ignores reserved, duplicate and prefix-shadowing overrides", () => {
    expect(resolveKeybindings({ inspect: "ctrl+c" }).inspect).toBe(DEFAULT_KEYBINDINGS.inspect)
    expect(resolveKeybindings({ find: "ctrl+g" }).find).toBe(DEFAULT_KEYBINDINGS.find)
    const shadowing = resolveKeybindings({ inspect: "ctrl+x" })
    expect(shadowing.inspect).toBe(DEFAULT_KEYBINDINGS.inspect)
    expect(resolveChordEvent(shadowing, ...ctrl("x"), null)).toEqual({
      kind: "prefix",
      prefix: "Ctrl+X",
    })
  })

  it("keeps overrides that only make sense together", () => {
    const table = resolveKeybindings({ inspect: "ctrl+q", find: "ctrl+g" })
    expect(table).toMatchObject({ inspect: "ctrl+q", find: "ctrl+g" })
    expect(reachable(table)).toBe(true)
  })

  it("settles a chain where restoring one default exposes the next clash", () => {
    // inspect and verboseToggle collide, so both return to their defaults; inspect's
    // default Ctrl+G then collides with find's override, which is dropped too.
    const table = resolveKeybindings({ inspect: "ctrl+q", verboseToggle: "ctrl+q", find: "ctrl+g" })
    expect(table).toEqual(DEFAULT_KEYBINDINGS)
    const partial = resolveKeybindings({ inspect: "ctrl+q", find: "ctrl+g", undo: "ctrl+q" })
    expect(partial.find).toBe(DEFAULT_KEYBINDINGS.find)
    expect(reachable(partial)).toBe(true)
  })
})

describe("DEFAULT_KEYBINDINGS", () => {
  it("has a binding for every keybindable action", () => {
    for (const action of KEYBINDABLE_ACTIONS) {
      expect(parseKeySpec(DEFAULT_KEYBINDINGS[action])).not.toBeNull()
    }
  })
})

describe("parseKeySequence", () => {
  it("parses a single chord and a two-step leader sequence", () => {
    expect(parseKeySequence("ctrl+o")).toHaveLength(1)
    const seq = parseKeySequence("ctrl+x n")
    expect(seq).toHaveLength(2)
    expect(seq?.[0]).toMatchObject({ ctrl: true, key: "x" })
    expect(seq?.[1]).toMatchObject({ ctrl: false, key: "n" })
  })

  it("rejects empty, three-step, and malformed sequences", () => {
    expect(parseKeySequence("")).toBeNull()
    expect(parseKeySequence("ctrl+x n m")).toBeNull()
    expect(parseKeySequence("ctrl+x nn")).toBeNull()
  })

  it("formats a sequence for display", () => {
    expect(formatKeySpec("ctrl+x n")).toBe("Ctrl+X N")
  })
})

describe("resolveChordEvent (leader chords)", () => {
  it("routes coalesced terminal control bytes through the configured chord table", () => {
    expect(resolveChordEvent(DEFAULT_KEYBINDINGS, "\x18\x05", {}, null)).toEqual({
      kind: "action",
      action: "sidebar",
    })
    expect(resolveChordEvent(DEFAULT_KEYBINDINGS, "\x18\x0e", {}, null)).toEqual({
      kind: "action",
      action: "queueSubmit",
    })
    const custom = resolveKeybindings({ sidebar: "ctrl+x ctrl+r" })
    expect(resolveChordEvent(custom, "\x18\x05", {}, null)).toEqual({ kind: "none" })
    expect(resolveChordEvent(custom, "\x18\x12", {}, null)).toEqual({
      kind: "action",
      action: "sidebar",
    })
    expect(resolveChordEvent(custom, "xr", {}, null)).toEqual({ kind: "none" })
  })

  const b = resolveKeybindings({ agentsPanel: "ctrl+x a" })

  it("focuses the sidebar on Ctrl+X Ctrl+E without stealing plain Ctrl+E", () => {
    expect(resolveChordEvent(b, "e", { ctrl: true }, "Ctrl+X")).toEqual({
      kind: "action",
      action: "sidebar",
    })
    expect(resolveChordEvent(b, "e", { ctrl: true }, null)).toEqual({
      kind: "action",
      action: "lineEnd",
    })
  })

  it("matches single-step bindings directly", () => {
    expect(resolveChordEvent(b, "g", { ctrl: true }, null)).toEqual({
      kind: "action",
      action: "inspect",
    })
  })

  it("arms the prefix on the leader key and completes on the second", () => {
    const first = resolveChordEvent(b, "x", { ctrl: true }, null)
    expect(first).toEqual({ kind: "prefix", prefix: "Ctrl+X" })
    if (first.kind !== "prefix") throw new Error("expected prefix")
    expect(resolveChordEvent(b, "a", {}, first.prefix)).toEqual({
      kind: "action",
      action: "agentsPanel",
    })
  })

  it("a non-matching second key resolves to none (key flows on normally)", () => {
    expect(resolveChordEvent(b, "q", {}, "Ctrl+X")).toEqual({ kind: "none" })
  })

  it("resolveKeybindings accepts a leader-sequence override", () => {
    expect(b.agentsPanel).toBe("ctrl+x a")
    // Ctrl+B no longer triggers the panel once rebound to the sequence.
    expect(resolveChordEvent(b, "b", { ctrl: true }, null)).toEqual({ kind: "none" })
  })
})

describe("legacyAliasedStep (T25)", () => {
  it("names the step a legacy terminal sends as another key", () => {
    expect(legacyAliasedStep("ctrl+j")).toEqual({ key: "Ctrl+J", sentAs: "enter" })
    expect(legacyAliasedStep("ctrl+m")).toEqual({ key: "Ctrl+M", sentAs: "enter" })
    expect(legacyAliasedStep("ctrl+i")).toEqual({ key: "Ctrl+I", sentAs: "tab" })
    expect(legacyAliasedStep("ctrl+x ctrl+h")).toEqual({ key: "Ctrl+H", sentAs: "backspace" })
    expect(legacyAliasedStep("ctrl+[")).toEqual({ key: "Ctrl+[", sentAs: "escape" })
  })

  it("leaves every other chord alone", () => {
    for (const spec of ["ctrl+n", "alt+j", "ctrl+alt+j", "j", "ctrl+x n", "not a key"]) {
      expect(legacyAliasedStep(spec)).toBeUndefined()
    }
  })
})

describe("workflow terminal fallback", () => {
  it("allows Ctrl+X Ctrl+G when Ctrl+I is also Tab", () => {
    const bindings = resolveKeybindings(undefined)
    expect(resolveChordEvent(bindings, "x", { ctrl: true }, null)).toEqual({
      kind: "prefix",
      prefix: "Ctrl+X",
    })
    expect(resolveChordEvent(bindings, "g", { ctrl: true }, "Ctrl+X")).toEqual({
      kind: "action",
      action: "workflowInspect",
    })
  })
  it("respects explicit sequence ownership and workflow overrides", () => {
    // With the historic Ctrl+I binding, Ctrl+X Ctrl+G is only an implicit
    // fallback, so an explicit binding may claim it.
    const bindings = resolveKeybindings({ workflowInspect: "ctrl+i", find: "ctrl+x ctrl+g" })
    expect(bindings.find).toBe("ctrl+x ctrl+g")
    expect(resolveChordEvent(bindings, "g", { ctrl: true }, "Ctrl+X")).toEqual({
      kind: "action",
      action: "find",
    })
    expect(
      resolveChordEvent(
        resolveKeybindings({ workflowInspect: "ctrl+j" }),
        "g",
        { ctrl: true },
        "Ctrl+X"
      )
    ).toEqual({ kind: "none" })
  })
})

it("does not advertise a fallback when its leader is a bound action", () => {
  const historic = { ...DEFAULT_KEYBINDINGS, workflowInspect: "ctrl+i" }
  expect(workflowInspectionFallback(historic)).toBe("ctrl+x ctrl+g")
  expect(workflowInspectionFallback({ ...historic, find: "ctrl+x" })).toBeUndefined()
})
