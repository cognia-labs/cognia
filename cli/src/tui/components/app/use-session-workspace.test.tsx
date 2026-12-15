import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { act, renderHook } from "@testing-library/react"

import { DEFAULT_RESOLVED_CONFIG } from "../../../config/schema"
import { trustFolder } from "../../../config/trusted-folders"
import { LAUNCH_PANE_KEY, useSessionWorkspace } from "./use-session-workspace"

let home: string
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "tui-project-"))
})
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
})

const firstConfig = () => ({
  ...DEFAULT_RESOLVED_CONFIG,
  cwd: path.join(home, "first"),
  permissionMode: "bypassPermissions" as const,
  sidebar: true,
  mouse: "scroll" as const,
  additionalRoots: ["/first-only"],
})

function projectWithConfig(name: string) {
  const cwd = path.join(home, name)
  fs.mkdirSync(path.join(cwd, ".cognia"), { recursive: true })
  fs.writeFileSync(
    path.join(cwd, ".cognia", "config.json"),
    JSON.stringify({ permissionMode: "default", locale: "zh-CN" })
  )
  return cwd
}

function mintFrom(ids: string[]) {
  let next = 0
  return () => ids[next++] ?? `extra-${next}`
}

describe("opening a session in another project", () => {
  it("carries terminal preferences but no permissions into an untrusted project", () => {
    const config = firstConfig()
    const cwd = projectWithConfig("other")
    const { result } = renderHook(() =>
      useSessionWorkspace({ sessionId: "a", trusted: true, config }, home, false, mintFrom([]))
    )
    act(() => result.current.open("b", config, cwd))
    const opened = result.current.panes[1]!
    expect(result.current.selected).toBe(opened.paneKey)
    expect(opened).toMatchObject({ sessionId: "b", trusted: false, replay: true })
    // An untrusted project's own permission mode is ignored and the source's
    // bypass is not inherited: the pane runs on the global default.
    expect(opened.config).toMatchObject({
      cwd,
      permissionMode: DEFAULT_RESOLVED_CONFIG.permissionMode,
      locale: "zh-CN",
      sidebar: true,
      mouse: "scroll",
    })
    expect(opened.config.permissionMode).not.toBe("bypassPermissions")
    expect(opened.config.additionalRoots ?? []).toEqual([])
    act(() => result.current.open("new", config))
    expect(result.current.panes[2]).toMatchObject({ config, trusted: true, replay: false })
  })

  it("applies a trusted project's own permission mode", () => {
    const config = firstConfig()
    const cwd = projectWithConfig("trusted")
    trustFolder(home, cwd)
    const { result } = renderHook(() =>
      useSessionWorkspace({ sessionId: "a", trusted: true, config }, home, false, mintFrom([]))
    )
    act(() => result.current.open("b", config, cwd))
    expect(result.current.panes[1]).toMatchObject({
      trusted: true,
      config: { cwd, permissionMode: "default", locale: "zh-CN" },
    })
  })
})

describe("closing panes", () => {
  function workspace(mint: () => string) {
    const config = { ...DEFAULT_RESOLVED_CONFIG, cwd: path.join(home, "first") }
    const hook = renderHook(() =>
      useSessionWorkspace({ sessionId: "a", trusted: true, config }, home, false, mint)
    )
    return { ...hook, config }
  }

  it("keeps every other pane's key, selection and owner when an earlier pane closes", async () => {
    const { result, config } = workspace(mintFrom(["unused"]))
    act(() => result.current.open("b", config))
    act(() => result.current.open("c", config))
    const [first, second, third] = result.current.panes.map((pane) => pane.paneKey)
    const closeFirst = jest.fn(async () => {})
    const closeThird = jest.fn(async () => {})
    act(() => {
      result.current.owners.set(first!, { dispatch: jest.fn(), close: closeFirst })
      result.current.owners.set(third!, { dispatch: jest.fn(), close: closeThird })
      result.current.ids.set("a", first!)
      result.current.ids.set("c", third!)
    })
    await act(async () => result.current.closePane("a"))
    expect(closeFirst).toHaveBeenCalledTimes(1)
    expect(closeThird).not.toHaveBeenCalled()
    expect(result.current.panes.map((pane) => pane.paneKey)).toEqual([second, third])
    expect(result.current.selected).toBe(third)
    expect(result.current.owners.get(third!)?.close).toBe(closeThird)
    expect(result.current.ids.get("c")).toBe(third)
  })

  it("replaces the last pane with a fresh session in the same project", async () => {
    const { result, config } = workspace(mintFrom(["fresh"]))
    const close = jest.fn(async () => {})
    act(() => {
      result.current.owners.set(LAUNCH_PANE_KEY, { dispatch: jest.fn(), close })
      result.current.ids.set("a", LAUNCH_PANE_KEY)
    })
    await act(async () => result.current.closePane("a"))
    expect(close).toHaveBeenCalledTimes(1)
    expect(result.current.panes).toHaveLength(1)
    const replacement = result.current.panes[0]!
    expect(replacement).toMatchObject({ sessionId: "fresh", config, trusted: true })
    expect(replacement.paneKey).not.toBe(LAUNCH_PANE_KEY)
    expect(result.current.selected).toBe(replacement.paneKey)
  })

  it("routes a launch prompt with a session opened for its own project", () => {
    const { result, config } = workspace(mintFrom([]))
    act(() => result.current.open("b", config, path.join(home, "first"), "continue"))
    expect(result.current.panes[1]).toMatchObject({ sessionId: "b", launchPrompt: "continue" })
  })
})
