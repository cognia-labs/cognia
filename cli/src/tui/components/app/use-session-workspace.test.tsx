import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { act, renderHook } from "@testing-library/react"

import {
  appendTranscript,
  createTransientTranscriptFs,
  readTranscript,
  sessionTranscriptPath,
  type TranscriptFs,
} from "../../../agent/transcript"
import { DEFAULT_RESOLVED_CONFIG } from "../../../config/schema"
import { trustFolder } from "../../../config/trusted-folders"
import { createInitialState } from "../../state/initial"
import { LAUNCH_PANE_KEY, useSessionSidebar, useSessionWorkspace } from "./use-session-workspace"
import React from "react"
import { render, waitFor } from "@testing-library/react"
import type { Key } from "ink"
import { __resetSessionSummariesForTesting } from "../sessions-list"
import { __resetSessionBodyIndexForTesting } from "../../runtime/session-body-index"
import type { Cell, TuiState } from "../../state/types"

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

describe("branching a session off an edited message (G04)", () => {
  function seed(fsx?: TranscriptFs) {
    for (const [role, content] of [
      ["user", "Q1"],
      ["assistant", "A1"],
      ["user", "Q2"],
      ["assistant", "A2"],
    ] as const) {
      appendTranscript(home, "src", { role, content }, fsx)
    }
  }

  function sidebar(transcriptFs?: TranscriptFs) {
    const config = { ...DEFAULT_RESOLVED_CONFIG, cwd: path.join(home, "first") }
    const state = createInitialState(config, "src", true, [])
    const dispatch = jest.fn()
    const mint = mintFrom(["forked"])
    const hook = renderHook(() => {
      const workspace = useSessionWorkspace(
        { sessionId: "src", trusted: true, config },
        home,
        false,
        mint
      )
      const panel = useSessionSidebar({
        workspace,
        paneKey: LAUNCH_PANE_KEY,
        state,
        dispatch,
        close: async () => {},
        fullscreen: false,
        status: "ready",
        persist: () => true,
        mintId: mint,
        shortcut: "ctrl+b",
        onCopyId: () => {},
        ...(transcriptFs ? { transcriptFs } : {}),
      })
      return { workspace, panel }
    })
    return { ...hook, dispatch }
  }

  const contents = (id: string, fsx?: TranscriptFs) =>
    readTranscript(home, id, fsx, "stored").map((entry) => entry.content)

  it("opens the history before the edit in a new pane and sends the edit there", () => {
    seed()
    const { result, dispatch } = sidebar()
    let opened = false
    act(() => {
      opened = result.current.panel.fork("src", { keepUserTurns: 1, prompt: "Q2 edited" })
    })
    expect(opened).toBe(true)
    const [source, fork] = result.current.workspace.panes
    expect(fork).toMatchObject({ sessionId: "forked", replay: true, launchPrompt: "Q2 edited" })
    expect(result.current.workspace.selected).toBe(fork!.paneKey)
    expect(contents("forked")).toEqual(["Q1", "A1"])
    // The original line is untouched and keeps its own pane.
    expect(source).toMatchObject({ sessionId: "src", paneKey: LAUNCH_PANE_KEY })
    expect(contents("src")).toEqual(["Q1", "A1", "Q2", "A2"])
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("keeps an incognito fork in memory", () => {
    const tx = createTransientTranscriptFs()
    seed(tx)
    const { result } = sidebar(tx)
    act(() => {
      result.current.panel.fork("src", { keepUserTurns: 1, prompt: "Q2 edited" })
    })
    expect(contents("forked", tx)).toEqual(["Q1", "A1"])
    expect(fs.existsSync(sessionTranscriptPath(home, "forked"))).toBe(false)
    expect(fs.existsSync(sessionTranscriptPath(home, "src"))).toBe(false)
  })

  it("starts a fresh session with the edit when the first message is edited", () => {
    seed()
    const { result, dispatch } = sidebar()
    act(() => {
      result.current.panel.fork("src", { keepUserTurns: 0, prompt: "Q1 edited" })
    })
    expect(result.current.workspace.panes[1]).toMatchObject({
      sessionId: "forked",
      replay: false,
      launchPrompt: "Q1 edited",
    })
    expect(fs.existsSync(sessionTranscriptPath(home, "forked"))).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("says why and opens nothing when there is no history to carry", () => {
    const { result, dispatch } = sidebar()
    let opened = true
    act(() => {
      opened = result.current.panel.fork("src", { keepUserTurns: 1, prompt: "Q2 edited" })
    })
    expect(opened).toBe(false)
    expect(result.current.workspace.panes).toHaveLength(1)
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ severity: "error" }))
  })
})

describe("landing on a message-text hit (G02)", () => {
  const config = () => ({
    ...DEFAULT_RESOLVED_CONFIG,
    cwd: path.join(home, "first"),
    sidebar: true,
  })
  const said = (text: string): Cell => ({ id: "r0", kind: "user", text, turn: 0 })

  function pane(persistent: boolean, initial: TuiState) {
    const current: {
      workspace?: ReturnType<typeof useSessionWorkspace>
      sidebar?: ReturnType<typeof useSessionSidebar>
    } = {}
    function Pane({ state }: { state: TuiState }) {
      const workspace = useSessionWorkspace(
        { sessionId: "a", trusted: true, config: state.config },
        home,
        persistent,
        mintFrom([])
      )
      const sidebar = useSessionSidebar({
        workspace,
        paneKey: LAUNCH_PANE_KEY,
        state,
        dispatch: jest.fn(),
        close: async () => {},
        fullscreen: true,
        status: "ready",
        persist: () => true,
        mintId: mintFrom([]),
        shortcut: "ctrl+b",
        onCopyId: () => {},
      })
      current.workspace = workspace
      current.sidebar = sidebar
      return <>{sidebar.panel}</>
    }
    const view = render(<Pane state={initial} />)
    return {
      current: current as Required<typeof current>,
      text: () => view.container.textContent ?? "",
      show: (state: TuiState) => view.rerender(<Pane state={state} />),
      key: (input: string, flags: Partial<Key> = {}) =>
        act(() => current.sidebar!.controls.current!.input(input, flags as Key)),
      unmount: view.unmount,
    }
  }

  // stdout is not a TTY under every runner, where `columns`/`rows` are
  // read-only: redefine them, and put the originals back afterwards.
  const original = {
    columns: Object.getOwnPropertyDescriptor(process.stdout, "columns"),
    rows: Object.getOwnPropertyDescriptor(process.stdout, "rows"),
  }
  beforeEach(() => {
    // A terminal wide and tall enough for the sidebar.
    Object.defineProperty(process.stdout, "columns", { value: 120, configurable: true })
    Object.defineProperty(process.stdout, "rows", { value: 40, configurable: true })
  })
  afterEach(() => {
    for (const key of ["columns", "rows"] as const) {
      const descriptor = original[key]
      if (descriptor) Object.defineProperty(process.stdout, key, descriptor)
      else Reflect.deleteProperty(process.stdout, key)
    }
    __resetSessionSummariesForTesting()
    __resetSessionBodyIndexForTesting()
  })

  it("hands the query to the pane showing the session once its conversation is loaded", () => {
    const base = createInitialState(config(), "a", true, [])
    const { current, show, unmount } = pane(false, base)
    act(() => current.sidebar.findOnOpen("a", "econnrefused"))
    // A resume lands its cells after the pane opens: nothing to find in yet.
    expect(current.sidebar.pendingFind).toBeUndefined()
    show({ ...base, cells: [{ id: "n0", kind: "notice", message: "Resuming" }] })
    expect(current.sidebar.pendingFind).toBeUndefined()
    show({ ...base, cells: [said("why ECONNREFUSED")] })
    expect(current.sidebar.pendingFind).toBe("econnrefused")
    act(() => current.sidebar.clearFind())
    expect(current.sidebar.pendingFind).toBeUndefined()
    unmount()
  })

  it("leaves the query for the pane that shows the session it was found in", () => {
    const base = createInitialState(config(), "a", true, [])
    const { current, unmount } = pane(false, { ...base, cells: [said("hello")] })
    act(() => current.sidebar.findOnOpen("b", "econnrefused"))
    expect(current.sidebar.pendingFind).toBeUndefined()
    unmount()
  })

  it("opens a hit the sidebar found by what was said, asking to land on it", async () => {
    appendTranscript(home, "b", { role: "user", content: "the dev server will not start" })
    appendTranscript(home, "b", { role: "assistant", content: "connect ECONNREFUSED 127.0.0.1" })
    const base = createInitialState(config(), "a", true, [])
    const { current, key, text, unmount } = pane(true, base)
    await waitFor(() => expect(text()).toContain("the dev server will not start"))
    key("/")
    key("econn")
    key("", { tab: true })
    await waitFor(() => expect(text()).toContain("ECONNREFUSED"))
    key("", { return: true })
    expect(current.workspace.findOnOpen).toEqual({ sessionId: "b", query: "econn" })
    expect(current.workspace.panes.map((open) => open.sessionId)).toEqual(["a", "b"])
    unmount()
  })
})
