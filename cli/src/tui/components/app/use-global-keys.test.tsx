import React from "react"
import { act, render } from "@testing-library/react"
import { __fireInput, __firePaste, __resetInk } from "ink"

import { useGlobalKeys, type GlobalKeysDeps } from "./use-global-keys"
import { absoluteTopLeft } from "../../input/element-position"
import { createInitialState } from "../../state/initial"
import { resolveKeybindings } from "../../input/keybindings"
import {
  resolveNotices,
  resolveRenderConfig,
  DEFAULT_RESOLVED_CONFIG,
} from "../../../config/schema"
import { bufferFromText } from "../../input/buffer"
import type { ResolvedConfig } from "../../../config/schema"
import type { TuiState } from "../../state/types"
import type { ScrollController } from "../../hooks/useScroll"
import type { TranscriptCursor } from "../../hooks/useTranscriptCursor"
import type { AgentSessionApi } from "../../hooks/useAgentSession"
import type { AskUserOverlayApi } from "../../hooks/use-ask-user-overlay"
import type { SelectionController } from "../../selection/selection-controller"
import { TuiInputProvider, useComposerInput, useModalInput } from "../../input/input-router"
import { AgentRunPage } from "../overlays/AgentRunPage"

jest.mock("../../input/element-position", () => ({ absoluteTopLeft: jest.fn(() => null) }))
const mockPos = absoluteTopLeft as jest.Mock

const config: ResolvedConfig = { ...DEFAULT_RESOLVED_CONFIG, cwd: "/work" }

function buildDeps(over: Partial<GlobalKeysDeps> = {}): GlobalKeysDeps {
  const state: TuiState = { ...createInitialState(config, "s1", true, []), ...over.state }
  return {
    state,
    dispatch: jest.fn(),
    overlayOpen: false,
    busy: false,
    fullscreen: false,
    mouseMode: "scroll",
    selectionMode: "off",
    selection: { current: null },
    screenRows: () => [],
    fileExists: () => false,
    openFileAt: jest.fn(),
    notices: resolveNotices(undefined),
    keybindings: resolveKeybindings(undefined),
    renderPrefs: resolveRenderConfig(undefined),
    now: () => 1000,
    doExit: jest.fn(),
    cancelBackendConnect: jest.fn(),
    cancelBackendInstall: jest.fn(),
    agent: {
      abort: jest.fn(),
      switchMode: jest.fn(),
      denyPendingPermissions: jest.fn(() => 0),
    } as unknown as AgentSessionApi,
    abortRuntime: jest.fn(),
    askUser: { resolve: jest.fn() } as unknown as AskUserOverlayApi,
    hasForegroundRun: jest.fn(() => false),
    killForegroundBash: jest.fn(() => false),
    backgroundForegroundBash: jest.fn(() => false),
    copyClipboard: jest.fn(async () => ({ ok: true }) as never),
    runCommandLine: jest.fn(),
    openModelPicker: jest.fn(),
    openEffortPicker: jest.fn(),
    pasteClipboardImage: jest.fn(async () => {}),
    scrollReset: jest.fn(),
    disarmBacktrack: jest.fn(),
    armBacktrack: jest.fn(),
    cursor: { state: { find: null } } as unknown as TranscriptCursor,
    scroll: {} as unknown as ScrollController,
    clearScreen: jest.fn(),
    composerPopupOpen: { current: false },
    subagentChipRef: { current: null },
    agentTreeRef: { current: null },
    footerRowRef: { current: null },
    footerSegmentsRef: { current: null },
    scrollContentRef: { current: null },
    backtrackArmedRef: { current: false },
    ...over,
  }
}

function Harness({ deps }: { deps: GlobalKeysDeps }) {
  useGlobalKeys(deps)
  return null
}

function ModalHarness({ onInput }: { onInput: () => void }) {
  useModalInput(onInput)
  return null
}

afterEach(() => __resetInk())

describe("useGlobalKeys", () => {
  it("passes a query typed with the opening Ctrl+F directly to find", () => {
    const open = jest.fn()
    const setQuery = jest.fn()
    const cursor = { state: { find: null }, open, setQuery } as unknown as TranscriptCursor
    const receive = withComposer(buildDeps({ cursor, fullscreen: true }))
    act(() => {
      __fireInput("f", { ctrl: true })
      __fireInput("a")
      __firePaste("b")
      __fireInput("c")
    })
    expect(open).toHaveBeenCalledTimes(1)
    expect(receive).not.toHaveBeenCalled()
    expect(setQuery).toHaveBeenLastCalledWith("abc")
  })

  it("applies find edits to the latest query within one read", () => {
    const setQuery = jest.fn()
    const cursor = { state: { find: { query: "" } }, setQuery } as unknown as TranscriptCursor
    render(
      <TuiInputProvider>
        <Harness deps={buildDeps({ cursor })} />
      </TuiInputProvider>
    )
    act(() => {
      __fireInput("a")
      __fireInput("b")
      __firePaste("👩‍💻")
      __fireInput("", { backspace: true })
      __fireInput("c")
    })
    expect(setQuery).toHaveBeenLastCalledWith("abc")
  })
  function withComposer(deps: GlobalKeysDeps) {
    const receive = jest.fn()
    function Composer() {
      useComposerInput(receive, { popupOpen: deps.composerPopupOpen.current })
      return null
    }
    render(
      <TuiInputProvider>
        <Harness deps={deps} />
        <Composer />
      </TuiInputProvider>
    )
    return receive
  }

  it("routes printable letters and unclaimed clicks to the composer while Home and End scroll", () => {
    const toTop = jest.fn()
    const toBottom = jest.fn()
    const deps = buildDeps({
      fullscreen: true,
      scroll: { toTop, toBottom, halfPageUp: jest.fn() } as unknown as ScrollController,
    })
    const receive = withComposer(deps)
    act(() => {
      __fireInput("g")
      __fireInput("G", { shift: true })
      __fireInput("[<0;7;15M")
      __fireInput("g", { ctrl: true })
    })
    expect(receive.mock.calls.map(([input]) => input)).toEqual(["g", "G", "[<0;7;15M"])
    expect(deps.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "NOTICE" }))
    expect(toTop).not.toHaveBeenCalled()
    expect(toBottom).not.toHaveBeenCalled()
    act(() => {
      __fireInput("", { home: true })
      __fireInput("", { end: true })
    })
    expect(toTop).toHaveBeenCalledTimes(1)
    expect(toBottom).toHaveBeenCalledTimes(1)
  })

  it("routes the draft stash chord before the composer kill-line key", () => {
    const deps = buildDeps()
    deps.state.input.buffer = bufferFromText("draft")
    const receive = withComposer(deps)
    act(() => {
      __fireInput("x", { ctrl: true })
      __fireInput("k", { ctrl: true })
    })
    expect(deps.dispatch).toHaveBeenCalledWith({ type: "INPUT_STASH" })
    expect(receive).not.toHaveBeenCalled()
  })

  it("pages with Ctrl+U on an empty draft but respects the copy-user leader", () => {
    const deps = buildDeps({
      fullscreen: true,
      scroll: { halfPageUp: jest.fn() } as unknown as ScrollController,
    })
    deps.state.cells = [{ kind: "user", id: "u", text: "hello" }]
    withComposer(deps)
    act(() => {
      __fireInput("u", { ctrl: true })
      __fireInput("x", { ctrl: true })
      __fireInput("u", { ctrl: true })
    })
    expect(deps.scroll.halfPageUp).toHaveBeenCalledTimes(1)
    expect(deps.copyClipboard).toHaveBeenCalledWith("hello")
  })

  it.each([true, false])("leaves editing chords to the draft (fullscreen=%s)", (fullscreen) => {
    const deps = buildDeps({
      fullscreen,
      scroll: { halfPageUp: jest.fn() } as unknown as ScrollController,
    })
    deps.state.input.buffer = bufferFromText("draft")
    const receive = withComposer(deps)
    const chords = ["a", "e", "w", "u", "k", "z", "y"]
    act(() => {
      for (const input of chords) __fireInput(input, { ctrl: true })
    })
    expect(receive.mock.calls.map(([input]) => input)).toEqual(chords)
    expect(deps.scroll.halfPageUp).not.toHaveBeenCalled()
  })

  it("leaves wheel and escape to an open popup, and escape to idle Vim", () => {
    const deps = buildDeps({ fullscreen: true, composerPopupOpen: { current: true } })
    const receive = withComposer(deps)
    act(() => {
      __fireInput("[<65;4;3M")
      __fireInput("", { escape: true })
    })
    deps.composerPopupOpen.current = false
    deps.state.config = { ...deps.state.config, vim: true }
    act(() => __fireInput("", { escape: true }))
    expect(receive.mock.calls.map(([input]) => input)).toEqual(["[<65;4;3M", "", ""])
    expect(deps.armBacktrack).not.toHaveBeenCalled()
  })

  it("deletes one whole grapheme from the find query", () => {
    const setQuery = jest.fn()
    const cursor = { state: { find: { query: "x👩‍💻" } }, setQuery } as unknown as TranscriptCursor
    render(<Harness deps={buildDeps({ cursor })} />)
    act(() => __fireInput("", { backspace: true }))
    expect(setQuery).toHaveBeenCalledWith("x")
  })

  it("never types a wheel report into the find query, and scrolls it in fullscreen", () => {
    const setQuery = jest.fn()
    const lineUp = jest.fn()
    const cursor = { state: { find: { query: "abc" } }, setQuery } as unknown as TranscriptCursor
    render(<Harness deps={buildDeps({ cursor })} />)
    act(() => __fireInput("[<64;4;5M"))
    expect(setQuery).not.toHaveBeenCalled()
    __resetInk()
    render(
      <Harness
        deps={buildDeps({
          cursor,
          fullscreen: true,
          scroll: { lineUp, lineDown: jest.fn() } as unknown as ScrollController,
        })}
      />
    )
    act(() => __fireInput("[<64;4;5M"))
    expect(setQuery).not.toHaveBeenCalled()
    expect(lineUp).toHaveBeenCalled()
  })

  it("never loads a wheel report into a backtrack edit draft", () => {
    const base = createInitialState(config, "s1", true, [])
    const state = {
      ...base,
      cells: [{ kind: "user", id: "u1", text: "first-request" }],
      backtrack: { index: 0 },
    } as unknown as TuiState
    for (const fullscreen of [false, true]) {
      __resetInk()
      const deps = buildDeps({
        state,
        fullscreen,
        scroll: { lineUp: jest.fn(), lineDown: jest.fn() } as unknown as ScrollController,
      })
      render(<Harness deps={deps} />)
      act(() => __fireInput("[<64;4;5M"))
      expect(deps.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "INPUT_SET" }))
      expect(deps.dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "BACKTRACK_COMMIT" })
      )
      act(() => __fireInput("x"))
      expect(deps.dispatch).toHaveBeenCalledWith({
        type: "INPUT_SET",
        buffer: bufferFromText("first-requestx"),
      })
    }
  })

  it("routes a paste to the find query, a backtrack edit or the composer, never to chords (A01)", () => {
    const setQuery = jest.fn()
    const finding = { state: { find: { query: "ab" } }, setQuery } as unknown as TranscriptCursor
    let deps = buildDeps({ cursor: finding })
    const receive = withComposer(deps)
    act(() => __firePaste("cd\n"))
    expect(setQuery).toHaveBeenCalledWith("abcd")
    expect(receive).not.toHaveBeenCalled()

    __resetInk()
    const base = createInitialState(config, "s1", true, [])
    const state = {
      ...base,
      cells: [{ kind: "user", id: "u1", text: "first" }],
      backtrack: { index: 0 },
    } as unknown as TuiState
    deps = buildDeps({ state })
    withComposer(deps)
    act(() => __firePaste(" second\r\nline"))
    expect(deps.dispatch).toHaveBeenCalledWith({
      type: "INPUT_SET",
      buffer: bufferFromText("first second\nline"),
    })
    expect(deps.dispatch).toHaveBeenCalledWith({ type: "BACKTRACK_COMMIT", index: 0 })

    __resetInk()
    deps = buildDeps()
    const pasted = jest.fn()
    function PasteComposer() {
      useComposerInput(receive, { onPaste: pasted })
      return null
    }
    render(
      <TuiInputProvider>
        <Harness deps={deps} />
        <PasteComposer />
      </TuiInputProvider>
    )
    act(() => __firePaste("?"))
    expect(pasted).toHaveBeenCalledWith("?")
    expect(receive).not.toHaveBeenCalled()
    expect(deps.dispatch).not.toHaveBeenCalled()
  })

  it("clears the draft on Ctrl+C when the composer holds text", () => {
    const deps = buildDeps({
      state: {
        ...createInitialState(config, "s1", true, []),
        input: {
          ...createInitialState(config, "s1", true, []).input,
          buffer: bufferFromText("hi"),
        },
      } as TuiState,
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("c", { ctrl: true }))
    expect(deps.dispatch).toHaveBeenCalledWith({ type: "INPUT_CLEAR" })
  })

  it("primes exit on the first empty Ctrl+C", () => {
    const deps = buildDeps()
    render(<Harness deps={deps} />)
    act(() => __fireInput("c", { ctrl: true }))
    expect(deps.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "NOTICE", message: "Press Ctrl+C again to exit" })
    )
  })

  it("exits on a double Ctrl+C inside the window", () => {
    const deps = buildDeps({
      state: { ...createInitialState(config, "s1", true, []), lastCtrlCAt: 500 } as TuiState,
      now: () => 1000,
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("c", { ctrl: true }))
    expect(deps.doExit).toHaveBeenCalled()
  })

  it("exits on two Ctrl+C events even when React batches them before a re-render", () => {
    let now = 1000
    const deps = buildDeps({ now: () => now })
    render(<Harness deps={deps} />)

    act(() => {
      __fireInput("c", { ctrl: true })
      now = 1500
      __fireInput("c", { ctrl: true })
    })

    expect(deps.doExit).toHaveBeenCalledTimes(1)
  })

  it("kills a foreground bash run on Ctrl+C", () => {
    const deps = buildDeps({
      hasForegroundRun: jest.fn(() => true),
      killForegroundBash: jest.fn(() => true),
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("c", { ctrl: true }))
    expect(deps.killForegroundBash).toHaveBeenCalled()
  })

  it("ignores non-Ctrl+C keys during the startup gate", () => {
    const deps = buildDeps({
      state: { ...createInitialState(config, "s1", false, []) } as TuiState,
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("", { escape: true }))
    expect(deps.armBacktrack).not.toHaveBeenCalled()
  })

  it("arms then enters backtrack on idle double-Esc", () => {
    const deps = buildDeps()
    render(<Harness deps={deps} />)
    act(() => __fireInput("", { escape: true }))
    expect(deps.armBacktrack).toHaveBeenCalled()
    deps.backtrackArmedRef.current = true
    act(() => __fireInput("", { escape: true }))
    expect(deps.dispatch).toHaveBeenCalledWith({ type: "BACKTRACK_ENTER" })
  })

  it("interrupts a live turn on Esc", () => {
    const deps = buildDeps({ busy: true })
    render(<Harness deps={deps} />)
    act(() => __fireInput("", { escape: true }))
    expect(deps.agent.abort).toHaveBeenCalled()
    expect(deps.abortRuntime).toHaveBeenCalled()
    expect(deps.dispatch).toHaveBeenCalledWith({
      type: "NOTICE",
      message: "Turn stopped by user.",
      tone: "interrupted",
    })
  })

  it("interrupts a live turn on Ctrl+C even when the composer has a draft", () => {
    const initial = createInitialState(config, "s1", true, [])
    const deps = buildDeps({
      busy: true,
      state: {
        ...initial,
        turnStatus: "streaming",
        input: { ...initial.input, buffer: bufferFromText("queued draft") },
      } as TuiState,
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("c", { ctrl: true }))
    expect(deps.agent.abort).toHaveBeenCalled()
    expect(deps.dispatch).not.toHaveBeenCalledWith({ type: "INPUT_CLEAR" })
  })

  it("leaves a panel's Ctrl+X to the panel and reaches the sidebar only over a pending request", () => {
    const base = createInitialState(config, "s1", true, [])
    for (const width of [0, 30]) {
      const sidebarToggle = jest.fn()
      const sidebar = {
        width,
        focused: false,
        controls: { current: null },
        setFocus: jest.fn(),
        sidebar: sidebarToggle,
      } as unknown as NonNullable<GlobalKeysDeps["sidebar"]>
      const panel = jest.fn()
      __resetInk()
      const view = render(
        <TuiInputProvider>
          <Harness
            deps={buildDeps({
              sidebar,
              overlayOpen: true,
              state: { ...base, overlay: { kind: "mcp" } } as unknown as TuiState,
            })}
          />
          <ModalHarness onInput={panel} />
        </TuiInputProvider>
      )
      act(() => __fireInput("x", { ctrl: true }))
      expect(panel).toHaveBeenCalledTimes(1)
      view.unmount()

      __resetInk()
      const approval = jest.fn()
      render(
        <TuiInputProvider>
          <Harness
            deps={buildDeps({
              sidebar,
              overlayOpen: true,
              state: { ...base, overlay: { kind: "permission" } } as unknown as TuiState,
            })}
          />
          <ModalHarness onInput={approval} />
        </TuiInputProvider>
      )
      act(() => __fireInput("x", { ctrl: true }))
      act(() => __fireInput("e", { ctrl: true }))
      expect(sidebarToggle).toHaveBeenCalledWith("focus")
      expect(approval).not.toHaveBeenCalled()
    }
  })

  it("routes Ctrl+C through the critical path before a modal exactly once", () => {
    const deps = buildDeps({ busy: true, overlayOpen: true })
    const onModalInput = jest.fn()
    render(
      <TuiInputProvider>
        <Harness deps={deps} />
        <ModalHarness onInput={onModalInput} />
      </TuiInputProvider>
    )

    act(() => __fireInput("c", { ctrl: true }))

    expect(deps.agent.abort).toHaveBeenCalledTimes(1)
    expect(deps.abortRuntime).toHaveBeenCalledTimes(1)
    expect(onModalInput).not.toHaveBeenCalled()
  })

  it("interrupts a live turn on Esc while a permission overlay is open", () => {
    const initial = createInitialState(config, "s1", true, [])
    const deps = buildDeps({
      busy: true,
      overlayOpen: true,
      state: {
        ...initial,
        turnStatus: "streaming",
        overlay: {
          kind: "permission",
          req: { requestId: "req-1", toolName: "bash", input: {} },
          choices: [{ label: "Allow once", value: "allow" }],
          index: 0,
        },
      } as unknown as TuiState,
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("", { escape: true }))
    expect(deps.agent.abort).toHaveBeenCalled()
    expect(deps.dispatch).toHaveBeenCalledWith({ type: "OVERLAY_CLOSE" })
  })

  it("answers the pending approval before stopping the turn", () => {
    // Interrupting while the agent waits on an approval used to close the box
    // and leave the question unanswered: the agent stayed blocked, the abort
    // never reached it, and the tool it had asked about ran anyway.
    const initial = createInitialState(config, "s1", true, [])
    const deps = buildDeps({
      busy: true,
      overlayOpen: true,
      state: {
        ...initial,
        turnStatus: "streaming",
        overlay: {
          kind: "permission",
          req: { requestId: "req-1", toolName: "bash", input: {} },
          choices: [{ label: "Allow once", value: "allow" }],
          index: 0,
        },
      } as unknown as TuiState,
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("", { escape: true }))
    expect(deps.agent.denyPendingPermissions).toHaveBeenCalledWith(
      expect.stringContaining("Denied")
    )
    expect(deps.agent.abort).toHaveBeenCalled()
  })

  it("lets an agent-run modal consume Esc without interrupting either run", () => {
    const initial = createInitialState(config, "s1", true, [])
    const deps = buildDeps({
      busy: true,
      overlayOpen: true,
      state: {
        ...initial,
        turnStatus: "streaming",
        overlay: {
          kind: "agentRun",
          liveId: "live-1",
          name: "reviewer",
          task: "review the input router",
        },
      } as TuiState,
    })
    const onClose = jest.fn()
    const onStopTask = jest.fn()
    render(
      <TuiInputProvider>
        <Harness deps={deps} />
        <AgentRunPage
          liveId="live-1"
          name="reviewer"
          task="review the input router"
          now={2_000}
          getEntry={() => ({
            liveId: "live-1",
            name: "reviewer",
            task: "review the input router",
            sessionId: "s1",
            status: "running",
            startedAt: 1_000,
            runtimeTaskId: "runtime-1",
            text: "",
            thinking: "",
            tools: [],
            timeline: [],
            toolUseCount: 0,
            approxChars: 0,
            version: 0,
          })}
          onClose={onClose}
          onStopTask={onStopTask}
        />
      </TuiInputProvider>
    )

    act(() => __fireInput("", { escape: true }))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onStopTask).not.toHaveBeenCalled()
    expect(deps.agent.abort).not.toHaveBeenCalled()
    expect(deps.abortRuntime).not.toHaveBeenCalled()
  })

  it("toggles all collapse on the collapseAll chord (Ctrl+T)", () => {
    const deps = buildDeps()
    render(<Harness deps={deps} />)
    act(() => __fireInput("t", { ctrl: true }))
    expect(deps.clearScreen).toHaveBeenCalled()
    expect(deps.dispatch).toHaveBeenCalledWith({ type: "TOGGLE_COLLAPSE_ALL" })
  })

  // Shift+Tab no longer persists/switches inline: it runs `/mode <next>` so the
  // persist + notice + danger-tier acknowledgement have ONE implementation.
  it("cycles the permission mode on Shift+Tab through the command path", () => {
    const deps = buildDeps({
      state: createInitialState({ ...config, permissionMode: "default" }, "s1", true, []),
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("", { tab: true, shift: true }))
    expect(deps.runCommandLine).toHaveBeenCalledWith("/mode acceptEdits")
  })

  it("cycles into bypassPermissions at the end of the cycle (the confirm gates it)", () => {
    const base = createInitialState(config, "s1", true, [])
    const deps = buildDeps({
      state: { ...base, config: { ...base.config, permissionMode: "plan" } } as TuiState,
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("", { tab: true, shift: true }))
    expect(deps.runCommandLine).toHaveBeenCalledWith("/mode bypassPermissions")
  })
})

describe("running-agents tree clicks", () => {
  const treeRef = (agents: Array<{ liveId: string; name: string; task: string }>) => ({
    current: { box: {} as never, agents },
  })

  beforeEach(() => mockPos.mockReturnValue({ top: 5, left: 0 }))
  afterEach(() => mockPos.mockReturnValue(null))

  it("opens the clicked agent's run page directly", () => {
    const deps = buildDeps({
      fullscreen: true,
      agentTreeRef: treeRef([{ liveId: "l1", name: "finder", task: "scan the repo" }]),
    })
    render(<Harness deps={deps} />)
    // Tree top at 0-based row 5; SGR row 7 → offset 1 → agent 0's stats line.
    act(() => __fireInput("[<0;5;7M"))
    expect(deps.dispatch).toHaveBeenCalledWith({
      type: "OVERLAY_OPEN",
      overlay: { kind: "agentRun", liveId: "l1", name: "finder", task: "scan the repo" },
    })
    expect(deps.runCommandLine).not.toHaveBeenCalled()
  })

  it("maps the second agent's activity line to that agent", () => {
    const deps = buildDeps({
      fullscreen: true,
      agentTreeRef: treeRef([
        { liveId: "l1", name: "a", task: "" },
        { liveId: "l2", name: "b", task: "" },
      ]),
    })
    render(<Harness deps={deps} />)
    // offset 4 (SGR row 10) = second agent's activity line.
    act(() => __fireInput("[<0;5;10M"))
    expect(deps.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ overlay: expect.objectContaining({ liveId: "l2" }) })
    )
  })

  it("falls back to the /agents panel on the header line", () => {
    const deps = buildDeps({
      fullscreen: true,
      agentTreeRef: treeRef([{ liveId: "l1", name: "finder", task: "" }]),
    })
    render(<Harness deps={deps} />)
    // offset 0 (SGR row 6) = the "Running N agents…" header.
    act(() => __fireInput("[<0;5;6M"))
    expect(deps.runCommandLine).toHaveBeenCalledWith("/agents")
    expect(deps.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "OVERLAY_OPEN" })
    )
  })

  it("ignores clicks above the tree box", () => {
    const deps = buildDeps({
      fullscreen: true,
      agentTreeRef: treeRef([{ liveId: "l1", name: "finder", task: "" }]),
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("[<0;5;3M"))
    expect(deps.runCommandLine).not.toHaveBeenCalled()
    expect(deps.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "OVERLAY_OPEN" })
    )
  })

  it("does nothing when the tree is not on screen (ref null)", () => {
    const deps = buildDeps({ fullscreen: true })
    render(<Harness deps={deps} />)
    act(() => __fireInput("[<0;5;7M"))
    expect(deps.runCommandLine).not.toHaveBeenCalled()
    expect(deps.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "OVERLAY_OPEN" })
    )
  })
})

describe("footer segment clicks", () => {
  const footerDeps = () =>
    buildDeps({
      fullscreen: true,
      footerRowRef: { current: {} as never },
      footerSegmentsRef: { current: [{ id: "thinking", text: "think" }] },
    })

  beforeEach(() => mockPos.mockReturnValue({ top: 5, left: 0 }))
  afterEach(() => mockPos.mockReturnValue(null))

  it("routes the thinking segment through the effort picker, not a static overlay", () => {
    const deps = footerDeps()
    render(<Harness deps={deps} />)
    // Footer at 0-based row 5 → SGR row 6; "think" spans cols 0-4 → SGR col 3.
    act(() => __fireInput("[<0;3;6M"))
    // The picker's ladder comes from the live session on external backends, so
    // the App owns the open — a direct OVERLAY_OPEN here would freeze it to the
    // global six-rung ladder.
    expect(deps.openEffortPicker).toHaveBeenCalled()
    expect(deps.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "OVERLAY_OPEN" })
    )
  })

  it("leaves other segments to their report commands", () => {
    const deps = buildDeps({
      fullscreen: true,
      footerRowRef: { current: {} as never },
      footerSegmentsRef: { current: [{ id: "cwd", text: "/work" }] },
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("[<0;3;6M"))
    expect(deps.openEffortPicker).not.toHaveBeenCalled()
  })
})

/** A stub selection controller that records what the key handler asked it to do. */
function fakeSelection(over: Partial<SelectionController> = {}) {
  return {
    handleMouse: jest.fn(() => false),
    hasSelection: jest.fn(() => false),
    copySelection: jest.fn(() => false),
    clear: jest.fn(() => false),
    dispose: jest.fn(),
    ...over,
  } satisfies SelectionController
}

describe("useGlobalKeys — text selection", () => {
  function cardDeps(selection: SelectionController, over: Partial<GlobalKeysDeps> = {}) {
    mockPos.mockReturnValue({ top: 0, left: 0 })
    return buildDeps({
      fullscreen: true,
      renderPrefs: { ...resolveRenderConfig(undefined), clickToExpand: true },
      selectionMode: "auto-copy",
      selection: { current: selection },
      scrollContentRef: { current: {} as never },
      cursor: {
        state: { find: null },
        cellIdAtContentRow: jest.fn(() => "tool-1"),
      } as unknown as TranscriptCursor,
      ...over,
    })
  }

  it("expands a card on a plain click, once the button comes back up (T30)", () => {
    const selection = fakeSelection()
    const deps = cardDeps(selection)
    render(<Harness deps={deps} />)
    act(() => __fireInput("[<0;5;3M"))
    // The press anchors a possible drag; nothing toggles yet.
    expect(selection.handleMouse).toHaveBeenCalledWith(expect.objectContaining({ kind: "click" }))
    expect(deps.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "TOGGLE_COLLAPSE" })
    )
    act(() => __fireInput("[<0;5;3m"))
    expect(deps.dispatch).toHaveBeenCalledWith({ type: "TOGGLE_COLLAPSE", id: "tool-1" })
  })

  it("hit-tests the rows the pinned layout shows while following the tail", () => {
    // The mock measures the content 24 rows tall; the viewport (10 rows) starts
    // on screen row 4, so the pinned layout puts content row 14 there. The
    // committed offset (5) trails the newest rows, as it may while following.
    const press = (row: number) => {
      const selection = fakeSelection()
      const deps = cardDeps(selection, {
        scroll: { following: true, offset: 5, viewportRows: 10 } as unknown as ScrollController,
      })
      mockPos.mockReturnValue({ top: 4 - 14, left: 0 })
      const view = render(<Harness deps={deps} />)
      act(() => __fireInput(`[<0;5;${row}M`))
      act(() => __fireInput(`[<0;5;${row}m`))
      view.unmount()
      return deps.dispatch
    }
    // Screen row 6 shows content row 16: on screen, so the card toggles.
    expect(press(7)).toHaveBeenCalledWith({ type: "TOGGLE_COLLAPSE", id: "tool-1" })
    // Screen row 2 is above the viewport (content row 12 is hidden).
    expect(press(3)).not.toHaveBeenCalledWith(expect.objectContaining({ type: "TOGGLE_COLLAPSE" }))
  })

  it("lets a drag that starts on a card select its text instead of toggling it (T30)", () => {
    // The real controller declines a first plain press and claims the drag.
    const selection = fakeSelection({
      handleMouse: jest.fn((event: { kind: string }) => event.kind !== "click"),
    })
    const deps = cardDeps(selection)
    render(<Harness deps={deps} />)
    act(() => __fireInput("[<0;5;3M"))
    act(() => __fireInput("[<32;9;3M"))
    act(() => __fireInput("[<0;9;3m"))
    expect(selection.handleMouse).toHaveBeenCalledWith(expect.objectContaining({ kind: "drag" }))
    expect(selection.handleMouse).toHaveBeenCalledWith(expect.objectContaining({ kind: "release" }))
    expect(deps.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "TOGGLE_COLLAPSE" })
    )
  })

  it("leaves a double press on a card to the selection's word snap (T30)", () => {
    const selection = fakeSelection({ handleMouse: jest.fn(() => true) })
    const deps = cardDeps(selection)
    render(<Harness deps={deps} />)
    act(() => __fireInput("[<0;5;3M"))
    act(() => __fireInput("[<0;5;3m"))
    expect(deps.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "TOGGLE_COLLAPSE" })
    )
  })

  it("routes mouse events to the selection controller and stops when it consumes one", () => {
    const selection = fakeSelection({ handleMouse: jest.fn(() => true) })
    const deps = buildDeps({
      fullscreen: true,
      selectionMode: "auto-copy",
      selection: { current: selection },
      scroll: { lineUp: jest.fn(), lineDown: jest.fn() } as unknown as ScrollController,
    })
    render(<Harness deps={deps} />)
    // A wheel notch the selection claims must NOT also scroll the transcript.
    act(() => __fireInput("[<64;5;3M"))
    expect(selection.handleMouse).toHaveBeenCalledWith({ kind: "wheel", dir: "up" })
    expect(deps.scroll.lineUp).not.toHaveBeenCalled()
  })

  it("lets an unclaimed wheel notch keep scrolling the transcript", () => {
    const selection = fakeSelection()
    const deps = buildDeps({
      fullscreen: true,
      selection: { current: selection },
      scroll: { lineUp: jest.fn(), lineDown: jest.fn() } as unknown as ScrollController,
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("[<64;5;3M"))
    expect(deps.scroll.lineUp).toHaveBeenCalled()
  })

  it("Esc clears a live selection instead of interrupting", () => {
    const selection = fakeSelection({ clear: jest.fn(() => true) })
    const deps = buildDeps({
      fullscreen: true,
      busy: true,
      selection: { current: selection },
      agent: {
        abort: jest.fn(),
        switchMode: jest.fn(),
        denyPendingPermissions: jest.fn(() => 0),
      } as unknown as AgentSessionApi,
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("", { escape: true }))
    expect(selection.clear).toHaveBeenCalled()
    expect(deps.agent.abort).not.toHaveBeenCalled()
  })

  it("Esc falls through to the interrupt when nothing is selected", () => {
    const selection = fakeSelection()
    const deps = buildDeps({
      fullscreen: true,
      busy: true,
      selection: { current: selection },
      agent: {
        abort: jest.fn(),
        switchMode: jest.fn(),
        denyPendingPermissions: jest.fn(() => 0),
      } as unknown as AgentSessionApi,
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("", { escape: true }))
    expect(deps.agent.abort).toHaveBeenCalled()
  })

  it("the copy chord copies the selection (Ctrl+X Ctrl+Y, P30)", () => {
    const selection = fakeSelection({ copySelection: jest.fn(() => true) })
    const deps = buildDeps({ selection: { current: selection } })
    render(<Harness deps={deps} />)
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("y", { ctrl: true }))
    expect(selection.copySelection).toHaveBeenCalled()
    expect(deps.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("Nothing selected") })
    )
  })

  it("the copy chord says so when nothing is selected (Ctrl+X Ctrl+Y, P30)", () => {
    const deps = buildDeps({ selection: { current: fakeSelection() } })
    render(<Harness deps={deps} />)
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("y", { ctrl: true }))
    expect(deps.dispatch).toHaveBeenCalledWith({
      type: "NOTICE",
      message: resolveNotices(undefined).noSelectionToCopy,
    })
  })

  it("yields Ctrl+R to Vim NORMAL mode and popup clicks to the composer popup (P25)", () => {
    const deps = buildDeps({
      vimNormalActiveRef: { current: true },
      composerPopupOpen: { current: true },
    })
    render(<Harness deps={deps} />)
    act(() => __fireInput("r", { ctrl: true }))
    expect(deps.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "OVERLAY_OPEN" })
    )
    act(() => __fireInput("[<0;5;3M"))
    expect(deps.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "TOGGLE_COLLAPSE" })
    )
  })
})

describe("useGlobalKeys — Ctrl+click smart action", () => {
  const ROWS = ["edited src/app.ts:12 today", "https://example.com/x", "just prose here"]

  function clickDeps(over: Partial<GlobalKeysDeps> = {}) {
    return buildDeps({
      fullscreen: true,
      screenRows: () => ROWS,
      fileExists: (candidate) => candidate === "src/app.ts",
      openFileAt: jest.fn(),
      ...over,
    })
  }

  it("opens the file under the pointer, with its line", () => {
    const deps = clickDeps()
    render(<Harness deps={deps} />)
    // Ctrl+click (button 16) at row 1, col 11 → inside "src/app.ts:12".
    act(() => __fireInput("[<16;11;1M"))
    expect(deps.openFileAt).toHaveBeenCalledWith("src/app.ts", 12, undefined)
  })

  it("copies the URL under the pointer", () => {
    const deps = clickDeps()
    render(<Harness deps={deps} />)
    act(() => __fireInput("[<16;5;2M"))
    expect(deps.copyClipboard).toHaveBeenCalledWith("https://example.com/x")
    expect(deps.openFileAt).not.toHaveBeenCalled()
  })

  it("reports a failed clipboard write with the configured notice", async () => {
    const deps = clickDeps()
    deps.copyClipboard = async () => ({ ok: false, reason: "unavailable" })
    render(<Harness deps={deps} />)
    await act(async () => {
      __fireInput("[<16;5;2M")
    })
    expect(deps.dispatch).toHaveBeenCalledWith({
      type: "NOTICE",
      message: deps.notices.clipboardUnavailable,
    })
  })

  it("falls back to copying the whole row", () => {
    const deps = clickDeps()
    render(<Harness deps={deps} />)
    act(() => __fireInput("[<16;3;3M"))
    expect(deps.copyClipboard).toHaveBeenCalledWith("just prose here")
  })

  it("ignores a Ctrl+click on a row the frame does not have", () => {
    const deps = clickDeps()
    render(<Harness deps={deps} />)
    act(() => __fireInput("[<16;3;9M"))
    expect(deps.copyClipboard).not.toHaveBeenCalled()
    expect(deps.openFileAt).not.toHaveBeenCalled()
  })

  it("leaves a plain (unmodified) click to the existing handlers", () => {
    const deps = clickDeps()
    render(<Harness deps={deps} />)
    act(() => __fireInput("[<0;11;1M"))
    expect(deps.openFileAt).not.toHaveBeenCalled()
    expect(deps.copyClipboard).not.toHaveBeenCalled()
  })
})

describe("useGlobalKeys — copy family and mode chords", () => {
  const cells = [
    { id: "u1", kind: "user" as const, text: "my question" },
    { id: "a1", kind: "assistant" as const, raw: "an answer\n\n```ts\nconst x = 1\n```" },
  ]

  function withCells(over: Partial<GlobalKeysDeps> = {}) {
    const base = createInitialState(config, "s1", true, [])
    return buildDeps({ state: { ...base, cells } as TuiState, ...over })
  }

  it("Ctrl+X Ctrl+U copies the last user message", () => {
    const deps = withCells()
    render(<Harness deps={deps} />)
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("u", { ctrl: true }))
    expect(deps.copyClipboard).toHaveBeenCalledWith("my question")
  })

  it("Ctrl+X Ctrl+B copies the last code block", () => {
    const deps = withCells()
    render(<Harness deps={deps} />)
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("b", { ctrl: true }))
    expect(deps.copyClipboard).toHaveBeenCalledWith("const x = 1")
  })

  it("Ctrl+X Ctrl+A copies the whole conversation as markdown", () => {
    const deps = withCells()
    render(<Harness deps={deps} />)
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("a", { ctrl: true }))
    const copied = (deps.copyClipboard as jest.Mock).mock.calls[0][0] as string
    expect(copied).toContain("## User\n\nmy question")
    expect(copied).toContain("## Assistant")
  })

  it("reports when there is nothing to copy", () => {
    const deps = buildDeps()
    render(<Harness deps={deps} />)
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("u", { ctrl: true }))
    expect(deps.copyClipboard).not.toHaveBeenCalled()
    expect(deps.dispatch).toHaveBeenCalledWith({
      type: "NOTICE",
      message: resolveNotices(undefined).noUserMessageToCopy,
    })
  })

  it("Ctrl+X Ctrl+P swaps the mouse model", () => {
    const deps = buildDeps({ mouseMode: "scroll" })
    render(<Harness deps={deps} />)
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("p", { ctrl: true }))
    expect(deps.runCommandLine).toHaveBeenCalledWith("/mouse select")
  })

  it("Ctrl+X Ctrl+S cycles the selection mode and wraps around", () => {
    const off = buildDeps({ selectionMode: "off" })
    render(<Harness deps={off} />)
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("s", { ctrl: true }))
    expect(off.runCommandLine).toHaveBeenCalledWith("/select manual")

    const last = buildDeps({ selectionMode: "auto-copy" })
    render(<Harness deps={last} />)
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("s", { ctrl: true }))
    expect(last.runCommandLine).toHaveBeenCalledWith("/select off")
  })

  it("Ctrl+X Ctrl+F opens the image-attachment manager via /images", () => {
    const deps = buildDeps()
    render(<Harness deps={deps} />)
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("f", { ctrl: true }))
    expect(deps.runCommandLine).toHaveBeenCalledWith("/images")
  })

  it("reaches the image-attachment manager on a terminal that sends Ctrl+I as Tab", () => {
    // Without the kitty keyboard protocol Ctrl+I arrives as a bare Tab, so a
    // default chord ending in it could never fire there.
    const deps = buildDeps()
    render(<Harness deps={deps} />)
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("\t", { tab: true }))
    expect(deps.runCommandLine).not.toHaveBeenCalledWith("/images")
    act(() => __fireInput("x", { ctrl: true }))
    act(() => __fireInput("f", { ctrl: true }))
    expect(deps.runCommandLine).toHaveBeenCalledWith("/images")
  })
})
