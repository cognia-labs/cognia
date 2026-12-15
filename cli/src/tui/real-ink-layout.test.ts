/** @jest-environment node */
import path from "node:path"
import { mkdtempSync, rmSync } from "node:fs"
import { execFileSync, spawnSync } from "node:child_process"

import { stringWidth } from "./markdown/width"

// Run every probe through the same split bundle as the interactive PTY. Lazy
// imports keep the probes isolated while esbuild shares their dependencies.
const dir = mkdtempSync(path.join(process.cwd(), "cli/node_modules/.ink-layout-"))
const runner = path.join(dir, "probe.mjs")
beforeAll(() => {
  const source = `await import('./cli/src/tui/fixtures/real-ink-' + process.argv[2] + '-probe.tsx')`
  execFileSync(process.execPath, ["--input-type=module"], {
    input: `import {bundleInkProbe} from './scripts/build/bundle-tui-fixture.mjs';
      await bundleInkProbe(${JSON.stringify(runner)}, ${JSON.stringify(source)});`,
    timeout: 30_000,
  })
}, 30_000)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

interface ProbeFrame {
  columns: number
  rows: number
  frame: string
}

interface CursorProbe {
  positions: Array<{
    cursor: { row: number; column: number } | null
    line?: string
    visualCaret: boolean
    bounds: (string | null)[]
  }>
  hasVisualCaret: boolean
  showsNativeCursor: boolean
  invertedCaret: boolean
  caretContext: string
}

/** Render the real composer through real Ink with colour forced on — chalk
 * disables styling for a non-TTY sink, which would hide the caret's escapes. */
function runCursorProbe(mode = ""): CursorProbe {
  const result = spawnSync(process.execPath, [runner, "cursor"], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      ...process.env,
      CI: "true",
      GITHUB_ACTIONS: "true",
      FORCE_COLOR: "3",
      COGNIA_TUI_CURSOR: mode,
    },
  })
  expect(result.status).toBe(0)
  return JSON.parse(result.stdout) as CursorProbe
}

describe("real Ink layout probe", () => {
  it("keeps required regions inside the terminal-size matrix", () => {
    const result = spawnSync(process.execPath, [runner, "layout"], {
      cwd: process.cwd(),
      encoding: "utf8",
    })
    expect(result.status).toBe(0)
    const frames = JSON.parse(String(result.stdout)) as ProbeFrame[]
    expect(frames).toHaveLength(4)

    for (const { columns, rows, frame } of frames) {
      const lines = frame.split("\n")
      expect(lines.length).toBeLessThanOrEqual(rows)
      expect(lines.every((line) => stringWidth(line) <= columns)).toBe(true)
      expect(frame).toContain("SELECTED")
      expect(frame).toContain("COMPOSER")
      if (rows >= 12) expect(frame).toContain("FOOTER")
    }
  })

  it("keeps the native terminal cursor hidden when the composer draws its own caret", () => {
    const probe = runCursorProbe()
    expect(probe.hasVisualCaret).toBe(true)
    expect(probe.showsNativeCursor).toBe(false)
  })

  it("anchors an opt-in native caret to the visible CJK row and releases it when inactive", () => {
    const { positions } = runCursorProbe("native")
    // Three columns of margin, border + padding, then the two-cell prompt.
    // The second visible row starts with two full-width Chinese characters.
    expect(positions.map((frame) => frame.cursor)).toEqual([
      { row: 3, column: 7 },
      { row: 4, column: 11 },
      { row: 6, column: 11 },
      null,
      null,
      { row: 21, column: 8 },
      { row: 21, column: 6 },
      { row: 27, column: 6 },
    ])
    expect(positions[1].line).toContain("中文x")
    expect(positions[5].bounds).toEqual(["item-11", "item-29"])
    expect(positions[7].bounds).toEqual(["item-5", "item-29"])
    expect(positions.every((frame) => !frame.visualCaret)).toBe(true)
  })

  // The composer hides the hardware cursor and draws its own, so a caret that
  // renders as nothing leaves the user with no cursor at all — which is exactly
  // what reverse video does to a full-block glyph.
  it("draws the end-of-line caret as a coloured block, not as reverse video", () => {
    const probe = runCursorProbe()
    expect(probe.invertedCaret).toBe(false)
    expect(probe.caretContext).toMatch(/\u001b\[[0-9;]*m$/)
  })
})

it("keeps MCP diagnostics and both action footers inside English and Chinese terminal budgets", () => {
  const result = spawnSync(process.execPath, [runner, "mcp"], { encoding: "utf8" })
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
  const frames = JSON.parse(String(result.stdout)) as ProbeFrame[]
  expect(frames).toHaveLength(4)
  for (const { columns, rows, frame } of frames) {
    expect(frame.split("\n").length).toBeLessThanOrEqual(rows - 3)
    expect(frame.split("\n").every((line) => stringWidth(line) <= columns)).toBe(true)
    expect(frame).toContain("server-0")
    expect(frame).toContain("^R")
    expect(frame).toContain("^A")
  }
})

it("keeps workspace directory trees within English and Chinese terminal budgets", () => {
  const result = spawnSync(process.execPath, [runner, "workspace"], { encoding: "utf8" })
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
  const frames = JSON.parse(String(result.stdout)) as ProbeFrame[]
  expect(frames).toHaveLength(4)
  for (const { columns, rows, frame } of frames) {
    expect(frame.split("\n").length).toBeLessThanOrEqual(rows - 3)
    expect(frame.split("\n").every((line) => stringWidth(line) <= columns)).toBe(true)
    expect(frame).toContain("workspace")
    expect(frame).toContain("project-")
  }
})

it("keeps hook inventories within English and Chinese terminal budgets", () => {
  const result = spawnSync(process.execPath, [runner, "hooks"], { encoding: "utf8" })
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
  const frames = JSON.parse(String(result.stdout)) as ProbeFrame[]
  expect(frames).toHaveLength(4)
  for (const { columns, rows, frame } of frames) {
    expect(frame.split("\n").length).toBeLessThanOrEqual(rows - 3)
    expect(frame.split("\n").every((line) => stringWidth(line) <= columns)).toBe(true)
    expect(frame).toContain("hook-")
  }
})

it("keeps paginated tool catalogs within English and Chinese terminal budgets", () => {
  const result = spawnSync(process.execPath, [runner, "tools"], { encoding: "utf8" })
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
  const frames = JSON.parse(String(result.stdout)) as ProbeFrame[]
  expect(frames).toHaveLength(4)
  for (const { columns, rows, frame } of frames) {
    expect(frame.split("\n").length).toBeLessThanOrEqual(rows - 3)
    expect(frame.split("\n").every((line) => stringWidth(line) <= columns)).toBe(true)
    expect(frame).toContain("tool-")
  }
})

it("keeps detailed context reports within English and Chinese terminal budgets", () => {
  const result = spawnSync(process.execPath, [runner, "context"], { encoding: "utf8" })
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
  const frames = JSON.parse(String(result.stdout)) as ProbeFrame[]
  expect(frames).toHaveLength(4)
  for (const { columns, rows, frame } of frames) {
    expect(frame.split("\n").length).toBeLessThanOrEqual(rows - 3)
    expect(frame.split("\n").every((line) => stringWidth(line) <= columns)).toBe(true)
    expect(frame).toContain("Context details")
  }
})

it("follows the tail when content grows through a child's own state", () => {
  // Ink restores the cursor on stderr when the probe unmounts, so only the
  // exit status and the captured screen are checked.
  const result = spawnSync(process.execPath, [runner, "scroll"], { encoding: "utf8" })
  expect(result.status).toBe(0)
  const probe = JSON.parse(String(result.stdout)) as { first: string | null; last: string | null }
  expect(probe).toEqual({ first: "line-88", last: "line-99" })
})

it("delivers Kitty, iTerm2, and tmux inline graphics through real Ink 8 without stripping", () => {
  const result = spawnSync(process.execPath, [runner, "graphics"], { encoding: "utf8" })
  expect(result.status).toBe(0)
  const probe = JSON.parse(String(result.stdout)) as {
    staticKitty: {
      hasApc: boolean
      hasPayload: boolean
      hasDims: boolean
      sentinelLeaked: boolean
      plainHasRawEsc: boolean
    }
    staticIterm2: {
      hasOsc1337: boolean
      hasBounds: boolean
      hasPayload: boolean
      sentinelLeaked: boolean
    }
    staticTmux: { hasDcs: boolean }
    staticScreenReader: { hasApc: boolean; hasPlaceholder: boolean }
    fullscreenKitty: {
      hasPositionedApc: boolean
      hasPayload: boolean
      hasDims: boolean
      plainHasRawEsc: boolean
      deletedOnOverlay: boolean
    }
    fullscreenIterm2: { hasPositionedOsc1337: boolean; hasPayload: boolean }
    fullscreenScreenReader: { hasApc: boolean }
  }
  expect(probe.staticKitty).toEqual({
    hasApc: true,
    hasPayload: true,
    hasDims: true,
    sentinelLeaked: false,
    plainHasRawEsc: false,
  })
  expect(probe.staticIterm2).toEqual({
    hasOsc1337: true,
    hasBounds: true,
    hasPayload: true,
    sentinelLeaked: false,
  })
  expect(probe.staticTmux.hasDcs).toBe(true)
  expect(probe.staticScreenReader).toEqual({ hasApc: false, hasPlaceholder: true })
  expect(probe.fullscreenKitty).toEqual({
    hasPositionedApc: true,
    hasPayload: true,
    hasDims: true,
    plainHasRawEsc: false,
    deletedOnOverlay: true,
  })
  expect(probe.fullscreenIterm2).toEqual({ hasPositionedOsc1337: true, hasPayload: true })
  expect(probe.fullscreenScreenReader.hasApc).toBe(false)
})
