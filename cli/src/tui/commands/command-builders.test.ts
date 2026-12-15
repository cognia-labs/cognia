/** @jest-environment node */
import {
  createEnumPickerHandler,
  enumCompleteArg,
  openContentPartEffect,
  parseBooleanToggle,
  parsePositiveIntFlag,
} from "./command-builders"
import type { ContentPartCell } from "../state/types"
import type { CommandContext } from "./types"

function ctx(args = "", config: Record<string, unknown> = {}): CommandContext {
  return {
    args,
    config,
    state: {},
    version: "0.0.0",
  } as unknown as CommandContext
}

describe("createEnumPickerHandler", () => {
  const MODES = ["alpha", "beta", "gamma"] as const
  type Mode = (typeof MODES)[number]

  it("opens a select overlay with hints map and preselects the current item", () => {
    const handler = createEnumPickerHandler<Mode>({
      modes: MODES,
      title: "Pick mode",
      noun: "mode",
      onSelectCommand: "pick",
      getCurrent: (c) => (c.config as unknown as { mode?: Mode }).mode ?? "alpha",
      hints: { alpha: "first", beta: "second", gamma: "third" },
      effect: (mode) => ({ kind: "notice", message: `picked:${mode}` }),
    })

    const eff = handler(ctx("", { mode: "beta" }))
    expect(eff).toEqual({
      kind: "openOverlay",
      overlay: {
        kind: "select",
        title: "Pick mode",
        items: [
          { id: "alpha", label: "alpha", hint: "first" },
          { id: "beta", label: "beta", hint: "current — second" },
          { id: "gamma", label: "gamma", hint: "third" },
        ],
        index: 1,
        onSelectCommand: "pick",
      },
    })
  })

  it("uses bare 'current' hint when no hints map is supplied and honors selectCurrentIndex=false", () => {
    const handler = createEnumPickerHandler<Mode>({
      modes: MODES,
      title: "Style",
      noun: "style",
      onSelectCommand: "style",
      getCurrent: () => "gamma",
      selectCurrentIndex: false,
      effect: (mode) => ({ kind: "notice", message: mode }),
    })

    const eff = handler(ctx(""))
    expect(eff).toEqual({
      kind: "openOverlay",
      overlay: {
        kind: "select",
        title: "Style",
        items: [
          { id: "alpha", label: "alpha", hint: undefined },
          { id: "beta", label: "beta", hint: undefined },
          { id: "gamma", label: "gamma", hint: "current" },
        ],
        index: 0,
        onSelectCommand: "style",
      },
    })
  })

  it("supports dynamic modes, hint functions, custom unknown notice, and alreadyOnCurrentNotice", () => {
    const handler = createEnumPickerHandler<string>({
      modes: () => ["one", "two"],
      title: "Dynamic",
      noun: "choice",
      onSelectCommand: "dyn",
      getCurrent: () => "one",
      hints: (m) => `desc:${m}`,
      alreadyOnCurrentNotice: (cur) => `Already on ${cur}.`,
      effect: (mode) => ({ kind: "notice", message: `switched:${mode}` }),
    })

    expect(handler(ctx("  TWO  "))).toEqual({ kind: "notice", message: "switched:two" })
    expect(handler(ctx("one"))).toEqual({ kind: "notice", message: "Already on one." })
    expect(handler(ctx("three"))).toEqual({
      kind: "notice",
      message: 'Unknown choice "three" — choose: one, two',
    })
  })

  it("supports custom unknownNotice override and clamps missing current index to 0", () => {
    const handler = createEnumPickerHandler<Mode>({
      modes: MODES,
      title: "Mode",
      noun: "mode",
      onSelectCommand: "m",
      getCurrent: () => "missing" as Mode,
      unknownNotice: (val, list) => `Bad ${val}: ${list.join("|")}`,
      effect: (mode) => ({ kind: "notice", message: mode }),
    })

    const overlay = handler(ctx(""))
    expect(overlay).toMatchObject({ kind: "openOverlay", overlay: { index: 0 } })
    expect(handler(ctx("nope"))).toEqual({ kind: "notice", message: "Bad nope: alpha|beta|gamma" })
  })
})

describe("enumCompleteArg", () => {
  it("completes the first argument case-insensitively with optional hints", () => {
    const withHints = enumCompleteArg(["off", "manual", "auto-copy"] as const, {
      off: "disabled",
      manual: "highlight only",
      "auto-copy": "copy on release",
    })
    expect(withHints({ config: {} as never, state: {} as never }, 0, "A")).toEqual([
      { value: "auto-copy", description: "copy on release" },
    ])
    expect(withHints({ config: {} as never, state: {} as never }, 1, "a")).toEqual([])

    const plain = enumCompleteArg(["status", "on", "off"] as const)
    expect(plain({ config: {} as never, state: {} as never }, 0, "o")).toEqual([
      { value: "on" },
      { value: "off" },
    ])
  })
})

describe("parseBooleanToggle", () => {
  it("inverts current when arg is empty or whitespace", () => {
    expect(parseBooleanToggle("", false)).toBe(true)
    expect(parseBooleanToggle("   ", true)).toBe(false)
  })

  it("parses truthy and falsy synonyms case-insensitively", () => {
    for (const word of ["on", "ON", "true", "True", "enable", "  ENABLE "]) {
      expect(parseBooleanToggle(word, false)).toBe(true)
      expect(parseBooleanToggle(word, true)).toBe(true)
    }
    for (const word of ["off", "OFF", "false", "False", "disable", "  Disable "]) {
      expect(parseBooleanToggle(word, true)).toBe(false)
      expect(parseBooleanToggle(word, false)).toBe(false)
    }
  })

  it("returns null for unrecognised words", () => {
    expect(parseBooleanToggle("maybe", false)).toBeNull()
    expect(parseBooleanToggle("status", true)).toBeNull()
  })
})

describe("parsePositiveIntFlag", () => {
  const clamp = (n: number) => Math.max(1, Math.min(10, n))

  it("parses --flag=N and --flag N forms while preserving remaining tokens", () => {
    expect(
      parsePositiveIntFlag(["--rounds=6", "pnpm", "test"], ["--rounds", "--n"], clamp)
    ).toEqual({ value: 6, rest: ["pnpm", "test"] })
    expect(parsePositiveIntFlag(["jest", "x", "--n", "3"], ["--rounds", "--n"], clamp)).toEqual({
      value: 3,
      rest: ["jest", "x"],
    })
  })

  it("leaves value undefined when the flag is absent", () => {
    expect(parsePositiveIntFlag(["pnpm", "test"], ["--rounds"], clamp)).toEqual({
      rest: ["pnpm", "test"],
    })
  })

  it("clamps parsed integers via the supplied clamp function", () => {
    expect(parsePositiveIntFlag(["--n", "0"], ["--n"], clamp)).toEqual({ value: 1, rest: [] })
    expect(parsePositiveIntFlag(["--n=999"], ["--n"], clamp)).toEqual({ value: 10, rest: [] })
  })

  it("rejects non-integer or missing values with the standard error message", () => {
    expect(parsePositiveIntFlag(["--rounds=abc"], ["--rounds", "--n"], clamp)).toEqual({
      rest: [],
      error: 'Invalid --rounds value "abc" — expected a positive integer.',
    })
    expect(parsePositiveIntFlag(["--n="], ["--n"], clamp)).toEqual({
      rest: [],
      error: 'Invalid --n value "" — expected a positive integer.',
    })
    expect(parsePositiveIntFlag(["foo", "--n"], ["--n"], clamp)).toEqual({
      rest: ["foo"],
      error: 'Invalid --n value "" — expected a positive integer.',
    })
    expect(parsePositiveIntFlag(["--n", "-5"], ["--n"], clamp)).toEqual({
      rest: [],
      error: 'Invalid --n value "-5" — expected a positive integer.',
    })
  })
})

describe("openContentPartEffect", () => {
  const makeCell = (part: unknown): ContentPartCell =>
    ({
      id: "cp-1",
      kind: "content-part",
      partId: "part-1",
      part,
    }) as ContentPartCell

  it("handles local file, remote file, and canvas-ref when handleFileAndCanvas is enabled", () => {
    expect(
      openContentPartEffect(
        "part-1",
        makeCell({ type: "file", name: "a.ts", uri: "file:///tmp/a.ts" }),
        "en",
        { handleFileAndCanvas: true }
      )
    ).toEqual({ kind: "openFile", file: "/tmp/a.ts" })

    expect(
      openContentPartEffect(
        "part-1",
        makeCell({
          type: "file",
          name: "doc.pdf",
          uri: "https://example.com/doc.pdf",
          mediaType: "application/pdf",
          preview: "Summary",
        }),
        "en",
        { handleFileAndCanvas: true }
      )
    ).toEqual({
      kind: "openOverlay",
      overlay: {
        kind: "document",
        title: "File · doc.pdf",
        body: "Name: doc.pdf\nURI: https://example.com/doc.pdf\nMedia type: application/pdf\n\nSummary",
        format: "text",
      },
    })

    expect(
      openContentPartEffect(
        "part-1",
        makeCell({ type: "canvas-ref", canvasId: "cv-1", title: "Plan" }),
        "en",
        { handleFileAndCanvas: true }
      )
    ).toMatchObject({
      kind: "openOverlay",
      overlay: { kind: "document", title: "Canvas · Plan", format: "markdown" },
    })
  })

  it("falls through to JSON fallback for file/canvas-ref when handleFileAndCanvas is omitted", () => {
    expect(
      openContentPartEffect(
        "part-1",
        makeCell({ type: "canvas-ref", canvasId: "cv-1", title: "Plan" }),
        "en"
      )
    ).toMatchObject({
      kind: "openOverlay",
      overlay: { kind: "document", title: "Content part · part-1", format: "text" },
    })
  })

  it("validates a2ui surfaces and localizes failures", () => {
    expect(
      openContentPartEffect(
        "part-1",
        makeCell({
          type: "a2ui",
          surfaceId: "s",
          source: "external",
          payload: {
            rootId: "root",
            components: { root: { id: "root", component: "Text", text: "Hi" } },
          },
        }),
        "en"
      )
    ).toMatchObject({ kind: "openOverlay", overlay: { kind: "a2ui" } })

    expect(
      openContentPartEffect(
        "part-1",
        makeCell({ type: "a2ui", surfaceId: "bad", payload: {} }),
        "zh-CN"
      )
    ).toMatchObject({
      kind: "notice",
      message: expect.stringContaining("无法打开"),
    })
  })

  it("sanitizes fallback JSON output and handles unserializable circular parts", () => {
    const ansi = openContentPartEffect(
      "part-1",
      makeCell({ type: "custom", summary: "Hi\u001b[2Jthere" }),
      "en"
    )
    expect(ansi).toMatchObject({
      kind: "openOverlay",
      overlay: { kind: "document", body: expect.not.stringContaining("\u001b") },
    })

    const circular: Record<string, unknown> = { type: "custom" }
    circular.self = circular
    expect(openContentPartEffect("part-1", makeCell(circular), "zh-CN")).toMatchObject({
      kind: "openOverlay",
      overlay: { kind: "document", body: "结构化内容不可用。" },
    })
  })
})
