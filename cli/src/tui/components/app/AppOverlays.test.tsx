import React from "react"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { act, render, waitFor } from "@testing-library/react"
import { __fireInput, __resetInk } from "ink"

import { externalCapabilities } from "../../runtime/backend-capabilities"
jest.mock("../../runtime/companion-tools", () => ({
  ...jest.requireActual("../../runtime/companion-tools"),
  inspectCompanions: jest.fn(async () => []),
}))
import { copyToClipboard } from "../../clipboard"
import { cancelCliBackgroundRun } from "../../../agent/subagent-background-tasks"
jest.mock("../../../agent/subagent-background-tasks", () => ({
  ...jest.requireActual("../../../agent/subagent-background-tasks"),
  cancelCliBackgroundRun: jest.fn(() => true),
}))
jest.mock("../../clipboard", () => ({
  ...jest.requireActual("../../clipboard"),
  copyToClipboard: jest.fn(async () => ({ ok: true })),
}))

import { AppOverlays, type AppOverlaysProps } from "./AppOverlays"
import { TuiInputProvider } from "../../input/input-router"
import { ThemeProvider } from "../../theme/context"
import { RenderPrefsProvider } from "../../render/context"
import { BUILTIN_THEMES } from "../../theme/builtins"
import { resolveRenderConfig } from "../../../config/schema"
import { createInitialState } from "../../state/initial"
import { tuiReducer } from "../../state/reducer"
import { settingsSections, type SettingsRow } from "../../runtime/settings-sections"
import { bufferFromText } from "../../input/buffer"
import { DEFAULT_RESOLVED_CONFIG } from "../../../config/schema"
import type { ResolvedConfig } from "../../../config/schema"
import type { TuiAction, TuiState } from "../../state/types"
import type { AgentSessionApi } from "../../hooks/useAgentSession"
import type { AskUserOverlayApi } from "../../hooks/use-ask-user-overlay"
import { mcpRefreshSession, mcpApplySession, type McpDeps } from "../../runtime/mcp-controller"
jest.mock("../../runtime/mcp-controller", () => ({
  ...jest.requireActual("../../runtime/mcp-controller"),
  mcpRefreshSession: jest.fn(async () => {}),
  mcpApplySession: jest.fn(async () => {}),
}))

const config: ResolvedConfig = { ...DEFAULT_RESOLVED_CONFIG, cwd: "/work" }

const agent = {
  switchModel: jest.fn(),
  switchMode: jest.fn(),
  switchProvider: jest.fn(),
  switchThinking: jest.fn(),
  invalidate: jest.fn(),
} as unknown as AgentSessionApi

const askUser = { resolve: jest.fn() } as unknown as AskUserOverlayApi

function propsFor(
  overlay: TuiState["overlay"],
  over: Partial<AppOverlaysProps> = {}
): AppOverlaysProps {
  const dispatch = jest.fn()
  return {
    state: { ...createInitialState(config, "s1", true, []), overlay },
    dispatch,
    agent,
    columns: 80,
    viewportRows: 18,
    activeModel: "claude-x",
    home: "/home",
    resolvePermission: jest.fn(),
    persist: jest.fn(() => true),
    persistProviderModelFn: jest.fn(() => true),
    persistBackendModelFn: jest.fn(() => true),
    persistCredentialFn: jest.fn(() => true),
    persistPluginTools: jest.fn(),
    applySettings: jest.fn(),
    activateSettings: jest.fn(),
    applySubagentModelEdit: jest.fn(),
    applyHistorySearch: jest.fn(),
    doResume: jest.fn(),
    runCommandLine: jest.fn(),
    submitForm: jest.fn(),
    onPlanDecision: jest.fn(),
    askUser,
    mcpPanelDeps: () => ({ dispatch, roots: ["/work"], home: "/home" }) as McpDeps,
    clearLogs: jest.fn(),
    steerQueue: { recall: jest.fn(() => false), remove: jest.fn(() => false), clear: jest.fn() },
    onEditBranch: jest.fn(),
    ...over,
  }
}

const wrap = (el: React.ReactElement) =>
  render(
    <ThemeProvider palette={BUILTIN_THEMES.ansi}>
      <RenderPrefsProvider prefs={resolveRenderConfig(undefined)}>{el}</RenderPrefsProvider>
    </ThemeProvider>
  )

/**
 * AppOverlays over the REAL reducer. Every action the overlays dispatch goes
 * through `tuiReducer`, so overlay push/pop, row movement and the settings
 * model rebuilt from config behave exactly as they do inside App. `latest`
 * always holds the state the last render saw.
 */
function renderWithReducer(
  initial: TuiState,
  over: (dispatch: React.Dispatch<TuiAction>) => Partial<AppOverlaysProps> = () => ({}),
  viewportRows = 18
) {
  const latest = { state: initial }
  const base = propsFor(initial.overlay)
  function Harness({ rows }: { rows: number }) {
    const [state, dispatch] = React.useReducer(tuiReducer, initial)
    latest.state = state
    const extra = React.useMemo(() => over(dispatch), [dispatch])
    return (
      <AppOverlays {...base} {...extra} state={state} dispatch={dispatch} viewportRows={rows} />
    )
  }
  const tree = (rows: number) => (
    <ThemeProvider palette={BUILTIN_THEMES.ansi}>
      <RenderPrefsProvider prefs={resolveRenderConfig(undefined)}>
        <TuiInputProvider>
          <Harness rows={rows} />
        </TuiInputProvider>
      </RenderPrefsProvider>
    </ThemeProvider>
  )
  const view = render(tree(viewportRows))
  return { ...view, latest, resize: (rows: number) => view.rerender(tree(rows)) }
}

/** The settings rows on screen, top to bottom, read off the rendered row
 * boxes (`❯ ` marks the focused one). Labels are padded to a shared column and
 * may carry a modified marker, both stripped here. */
function visibleSettingsRows(container: HTMLElement): Array<{ label: string; focused: boolean }> {
  return Array.from(container.querySelectorAll('[data-ink="box"]')).flatMap((box) => {
    const first = box.firstElementChild
    if (first?.getAttribute("data-ink") !== "text") return []
    const text = first.textContent ?? ""
    if (!text.startsWith("❯ ") && !text.startsWith("  ")) return []
    return [
      {
        label: text
          .slice(2)
          .replace(/ [•*]$/u, "")
          .trimEnd(),
        focused: text.startsWith("❯ "),
      },
    ]
  })
}

describe("AppOverlays", () => {
  it("remounts question drafts by request identity and returns the displayed request id", () => {
    __resetInk()
    const request = { question: "Same question", options: [], multiSelect: false, allowText: true }
    const resolve = jest.fn()
    const first = propsFor(
      { kind: "askUser", request, requestId: "first" },
      { askUser: { resolve } }
    )
    const view = wrap(<AppOverlays {...first} />)
    act(() => __fireInput("old draft", {}))
    const second = propsFor(
      { kind: "askUser", request, requestId: "second" },
      { askUser: { resolve } }
    )
    view.rerender(
      <ThemeProvider palette={BUILTIN_THEMES.ansi}>
        <RenderPrefsProvider prefs={resolveRenderConfig(undefined)}>
          <AppOverlays {...second} />
        </RenderPrefsProvider>
      </ThemeProvider>
    )
    expect(view.container.textContent).not.toContain("old draft")
    act(() => __fireInput("new answer", {}))
    act(() => __fireInput("", { return: true }))
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ text: "new answer" }), "second")
  })
  it("opens the skill file tree and closes it through the overlay state", () => {
    const props = propsFor({
      kind: "skillFiles",
      title: "Nested skill",
      root: "/skills/demo",
      files: [],
    })
    const { container } = wrap(<AppOverlays {...props} />)
    expect(container.textContent).toContain("Nested skill")
    act(() => __fireInput("", { escape: true }))
    expect(props.dispatch).toHaveBeenCalledWith({ type: "OVERLAY_CLOSE" })
  })

  it("stops a background agent in the owning session from the agents panel", () => {
    const props = propsFor({
      kind: "agents",
      rows: [
        {
          id: "bg:run-1",
          kind: "background",
          name: "reviewer",
          task: "review",
          status: "running",
          runId: "run-1",
        },
      ],
    })
    wrap(<AppOverlays {...props} />)
    act(() => __fireInput("s", {}))
    expect(cancelCliBackgroundRun).toHaveBeenCalledWith("run-1", "s1")
  })

  it.each([false, new Error("transport closed")])(
    "reports an unavailable native stop: %s",
    async (outcome) => {
      const stopTask = jest.fn(async () => {
        if (outcome instanceof Error) throw outcome
        return outcome
      })
      const props = propsFor(
        {
          kind: "agents",
          rows: [
            {
              id: "native-1",
              kind: "inflight",
              name: "reviewer",
              task: "review",
              status: "running",
              runtimeTaskId: "task-1",
            },
          ],
        },
        { agent: { ...agent, stopTask } }
      )
      wrap(<AppOverlays {...props} />)
      await act(async () => __fireInput("s", {}))
      expect(stopTask).toHaveBeenCalledWith("task-1")
      expect(props.dispatch).toHaveBeenCalledWith({
        type: "NOTICE",
        message:
          outcome instanceof Error
            ? "Could not stop agent: Error: transport closed"
            : "No active agent task to stop.",
      })
    }
  )

  it("renders nothing when no overlay is open", () => {
    const { container } = wrap(<AppOverlays {...propsFor({ kind: "none" })} />)
    expect((container.textContent ?? "").trim()).toBe("")
  })

  it("sends plan feedback the person typed as human input", () => {
    const send = jest.fn(async () => null)
    const onPlanDecision = jest.fn()
    wrap(
      <TuiInputProvider>
        <AppOverlays
          {...propsFor(
            { kind: "plan", index: 0, raw: "# Plan\n- a", savedTo: "/plans/a.md" },
            { agent: { ...agent, send } as AgentSessionApi, onPlanDecision }
          )}
        />
      </TuiInputProvider>
    )
    act(() => __fireInput("f", {}))
    act(() => __fireInput("Split step 2", {}))
    act(() => __fireInput("", { return: true }))
    expect(onPlanDecision).toHaveBeenCalledWith("keep")
    expect(send).toHaveBeenCalledWith(
      "Revise the plan based on this feedback:\nSplit step 2",
      undefined,
      { kind: "human" }
    )
  })

  it("renders the help overlay", () => {
    const { container } = wrap(<AppOverlays {...propsFor({ kind: "help" })} />)
    // The help panel lists keyboard shortcuts; assert it produced output.
    expect((container.textContent ?? "").length).toBeGreaterThan(0)
  })

  it("renders a document overlay with its title + body", () => {
    const { container } = wrap(
      <AppOverlays
        {...propsFor({ kind: "document", title: "My Doc", body: "hello body", format: "text" })}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("My Doc")
    expect(text).toContain("hello body")
  })

  it("edits the queue through useSteerQueue and closes only once a message was recalled (G01)", () => {
    const base = createInitialState(config, "s1", true, [])
    const steerQueue = {
      recall: jest.fn(() => false),
      remove: jest.fn(() => true),
      clear: jest.fn(),
    }
    const props = propsFor(
      { kind: "queuedMessages" },
      {
        state: { ...base, overlay: { kind: "queuedMessages" }, steerQueue: ["first", "second"] },
        steerQueue,
      }
    )
    const { container } = wrap(<AppOverlays {...props} />)
    expect(container.textContent).toContain("1. first")
    expect(container.textContent).toContain("2. second")
    act(() => __fireInput("d", {}))
    expect(steerQueue.remove).toHaveBeenCalledWith(0, "first")
    // A recall the queue refused (the drain took it meanwhile) keeps the panel open.
    act(() => __fireInput("", { return: true }))
    expect(steerQueue.recall).toHaveBeenCalledWith(0, "first")
    expect(props.dispatch).not.toHaveBeenCalledWith({ type: "OVERLAY_CLOSE" })
    steerQueue.recall.mockReturnValue(true)
    act(() => __fireInput("", { return: true }))
    expect(props.dispatch).toHaveBeenCalledWith({ type: "OVERLAY_CLOSE" })
    act(() => __fireInput("c", {}))
    expect(steerQueue.clear).toHaveBeenCalled()
    // Nothing reaches the reducer's queue mirror directly.
    const steerActions = (props.dispatch as jest.Mock).mock.calls.filter(([action]) =>
      String(action.type).startsWith("STEER_")
    )
    expect(steerActions).toEqual([])
  })

  it("lists live image attachments from the draft and dispatches removal", () => {
    const base = createInitialState(config, "s1", true, [])
    const props = propsFor(
      { kind: "attachments" },
      {
        state: {
          ...base,
          overlay: { kind: "attachments" },
          input: {
            ...base.input,
            buffer: bufferFromText("look [Image 1] and [Image 2]"),
            pastes: {
              "[Image 1]": '@"/tmp/one.png"',
              "[Image 2]": '@"/tmp/two.png"',
            },
          },
        },
      }
    )
    const { container } = wrap(<AppOverlays {...props} />)
    const text = container.textContent ?? ""
    expect(text).toContain("[Image 1]")
    expect(text).toContain("/tmp/one.png")
    expect(text).toContain("/tmp/two.png")
    // `d` drops the highlighted row through the undoable reducer action.
    act(() => __fireInput("d", {}))
    expect(props.dispatch).toHaveBeenCalledWith({
      type: "INPUT_REMOVE_IMAGES",
      labels: ["[Image 1]"],
    })
    act(() => __fireInput("c", {}))
    expect(props.dispatch).toHaveBeenCalledWith({
      type: "INPUT_REMOVE_IMAGES",
      labels: ["[Image 1]", "[Image 2]"],
    })
    act(() => __fireInput("", { escape: true }))
    expect(props.dispatch).toHaveBeenCalledWith({ type: "OVERLAY_CLOSE" })
  })

  it("renders the model picker with the filtered options", () => {
    const { container } = wrap(
      <AppOverlays
        {...propsFor({ kind: "model", options: ["model-a", "model-b"], index: 0, query: "" })}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("Switch model")
    expect(text).toContain("model-a")
  })

  it("renders an external display label but selects the underlying model id", () => {
    ;(agent.switchModel as jest.Mock).mockClear()
    const props = propsFor({
      kind: "model",
      options: ["gpt-5.6-sol"],
      labels: { "gpt-5.6-sol": "GPT-5.6 Sol (gpt-5.6-sol)" },
      index: 0,
      query: "",
    })
    const { container } = wrap(<AppOverlays {...props} />)

    expect(container.textContent).toContain("GPT-5.6 Sol (gpt-5.6-sol)")
    act(() => __fireInput("", { return: true }))
    expect(agent.switchModel).toHaveBeenCalledWith("gpt-5.6-sol")
  })

  it("filters the model list by the typeahead query", () => {
    const { container } = wrap(
      <AppOverlays
        {...propsFor({ kind: "model", options: ["alpha", "beta"], index: 0, query: "bet" })}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("beta")
    expect(text).not.toContain("alpha")
  })

  it.each([true, false])(
    "uses live external thinking capability (%s) instead of the builtin provider",
    (supported) => {
      const overlay = { kind: "effortSlider", off: false, index: 0 } as const
      const caps = externalCapabilities({ backend: "codex", presetId: "codex-app-server" })
      caps.features.thinking = { supported }
      const props = propsFor(overlay, {
        state: {
          ...createInitialState({ ...config, agentBackend: "codex" }, "s1", true, []),
          overlay,
          backendCapabilities: caps,
        },
        activeModel: "native-model",
      })
      const { container } = wrap(<AppOverlays {...props} />)
      expect(container.textContent?.includes("doesn't support")).toBe(!supported)
      act(() => __fireInput("", { return: true }))
      expect(props.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "BACKEND_CONNECT_RETRY" })
      )
      const notices = (props.dispatch as jest.Mock).mock.calls.filter(
        ([action]) => action.type === "NOTICE"
      )
      expect(notices.some(([action]) => action.message.includes("doesn't support thinking"))).toBe(
        !supported
      )
    }
  )

  it("offers only the session's own rungs and lands the picked variant on Devin", async () => {
    // swe-2-* publishes `medium | high | max` — the slider must neither show
    // nor resolve a `low`/`xhigh` rung the family does not have.
    const overlay: TuiState["overlay"] = {
      kind: "effortSlider",
      off: false,
      index: 1,
      levels: ["medium", "high", "max"],
    }
    const caps = externalCapabilities({ backend: "devin", presetId: "devin" })
    const applyThinkingLevel = jest.fn(async () => "swe-2-high")
    const devinAgent = { ...agent, applyThinkingLevel } as unknown as AgentSessionApi
    const props = propsFor(overlay, {
      agent: devinAgent,
      columns: 100,
      state: {
        ...createInitialState({ ...config, agentBackend: "devin" }, "s1", true, []),
        overlay,
        backendCapabilities: caps,
      },
      activeModel: "swe-2-max",
    })
    const { container } = wrap(<AppOverlays {...props} />)
    const text = container.textContent ?? ""
    // The wide scale renders exactly the family's rungs — nothing the model
    // does not publish (no `xhigh`, no `ultracode`, no phantom `low` rung on a
    // swe-2-* ladder that starts at medium).
    expect(text).toContain("medium")
    expect(text).toContain("high")
    expect(text).toContain("max")
    expect(text).not.toContain("xhigh")
    expect(text).not.toContain("ultracode")

    act(() => __fireInput("", { return: true }))
    // Index 1 into the OFFERED ladder → "high", not position 1 of the global
    // ladder (which would be "medium"… and would be a different model family).
    expect(props.persist).toHaveBeenCalledWith("thinkingLevel", "high")

    // The live write runs BEFORE switchThinking drops the session, and the
    // landed variant is persisted + dispatched so the footer names the truth.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(applyThinkingLevel).toHaveBeenCalledWith("high")
    expect(props.persistBackendModelFn).toHaveBeenCalledWith("devin", "swe-2-high")
    expect(props.dispatch).toHaveBeenCalledWith({ type: "SET_MODEL", model: "swe-2-high" })
    expect(devinAgent.switchThinking).toHaveBeenCalledWith("high", false)
    // A per-session write already landed — restarting the whole backend would
    // only kill the conversation the write applied to.
    expect(props.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "BACKEND_CONNECT_RETRY" })
    )
  })

  it("still reconnects Codex, which reads effort at registration", async () => {
    const overlay = { kind: "effortSlider", off: false, index: 2 } as const
    const caps = externalCapabilities({ backend: "codex", presetId: "codex-app-server" })
    const applyThinkingLevel = jest.fn(async () => undefined)
    const codexAgent = { ...agent, applyThinkingLevel } as unknown as AgentSessionApi
    const props = propsFor(overlay, {
      agent: codexAgent,
      state: {
        ...createInitialState({ ...config, agentBackend: "codex" }, "s1", true, []),
        overlay,
        backendCapabilities: caps,
      },
      activeModel: "gpt-5.6-codex",
    })
    wrap(<AppOverlays {...props} />)
    act(() => __fireInput("", { return: true }))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    // Codex's variant-less surface answers undefined — nothing to persist.
    expect(props.persistBackendModelFn).not.toHaveBeenCalled()
    expect(props.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "BACKEND_CONNECT_RETRY" })
    )
  })

  it("copies documents with the configured clipboard strategy", async () => {
    const overlay = {
      kind: "document",
      title: "Transcript",
      body: "complete body",
      format: "text",
    } as const
    const props = propsFor(overlay, {
      state: {
        ...createInitialState(
          { ...config, clipboard: { osc52: "always", osc52MaxBytes: 42 } },
          "s1",
          true,
          []
        ),
        overlay,
      },
    })
    wrap(<AppOverlays {...props} />)
    await act(async () => {
      __fireInput("y")
      await Promise.resolve()
    })
    expect(copyToClipboard).toHaveBeenCalledWith("complete body", {
      osc52: "always",
      osc52MaxBytes: 42,
    })
  })

  it("uses the injected writer for document copying", async () => {
    const copyClipboard = jest.fn(async () => ({ ok: true as const }))
    const props = propsFor(
      { kind: "document", title: "Transcript", body: "injected body", format: "text" },
      { copyClipboard }
    )
    wrap(<AppOverlays {...props} />)
    await act(async () => {
      __fireInput("y")
      await Promise.resolve()
    })
    expect(copyClipboard).toHaveBeenCalledWith("injected body")
    expect(props.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "NOTICE",
        message: "Copied the complete document to the clipboard.",
      })
    )
  })

  it("renders the provider picker and filters it by the typeahead query", () => {
    const options = [
      { id: "anthropic", name: "Anthropic", configured: true, auth: "api key", requiresKey: true },
      { id: "openai", name: "OpenAI", configured: false, auth: "no credential", requiresKey: true },
    ]
    const { container } = wrap(
      <AppOverlays {...propsFor({ kind: "provider", options, index: 0, query: "openai" })} />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("Switch provider")
    expect(text).toContain("OpenAI")
    expect(text).toContain("not configured")
    expect(text).not.toContain("Anthropic")
  })

  describe("workspace folder picker opened from settings", () => {
    let cwd: string
    beforeEach(() => {
      __resetInk()
      cwd = mkdtempSync(path.join(tmpdir(), "cognia-settings-folder-"))
      // A child folder, so the picker visibly finished reading the real cwd.
      mkdirSync(path.join(cwd, "child-folder"))
    })
    afterEach(() => rmSync(cwd, { recursive: true, force: true }))

    /**
     * Open `/settings`, walk to the workspace row with the keys a user presses,
     * and press Enter on it.
     *
     * `activateSettings` does what App's does for a `/cd` or `/add-dir` row
     * (App.tsx `activateSettings`): it PUSHES the folder picker over the
     * settings panel. Nothing here reopens settings by hand; getting back is
     * the reducer popping the overlay stack when the picker closes.
     */
    async function openPickerFromSettings(rowId: "cwd" | "additionalRoots") {
      const cfg: ResolvedConfig = { ...config, cwd }
      const sections = settingsSections(cfg)
      const section = sections.findIndex((s) => s.id === "workspace")
      const index = sections[section].rows.findIndex((r) => r.id === rowId)
      expect(section).toBeGreaterThan(0)
      expect(index).toBeGreaterThanOrEqual(0)
      const activated: SettingsRow[] = []
      const runCommandLine = jest.fn()
      const view = renderWithReducer(
        {
          ...createInitialState(cfg, "s1", true, []),
          overlay: { kind: "settings", sections, section: 0, index: 0 },
        },
        (dispatch) => ({
          runCommandLine,
          activateSettings: (row) => {
            activated.push(row)
            const c = row.control
            if (c.type === "delegate" && (c.command === "/cd" || c.command === "/add-dir")) {
              dispatch({
                type: "OVERLAY_OPEN",
                push: true,
                overlay: { kind: "workspaceFolder", mode: c.command === "/cd" ? "cwd" : "add" },
              })
            }
          },
        })
      )
      for (let i = 0; i < section; i++) act(() => __fireInput("", { tab: true }))
      for (let i = 0; i < index; i++) act(() => __fireInput("", { downArrow: true }))
      expect(view.latest.state.overlay).toMatchObject({ kind: "settings", section, index })

      act(() => __fireInput("", { return: true }))
      expect(activated.map((row) => row.id)).toEqual([rowId])
      expect(view.latest.state.overlay.kind).toBe("workspaceFolder")
      expect(view.latest.state.overlayStack).toEqual([
        expect.objectContaining({ kind: "settings", section, index }),
      ])
      await waitFor(() => expect(view.container.textContent).toContain("child-folder"))
      expect(view.container.textContent).toContain("Choose a folder")
      return { view, cfg, section, index, runCommandLine }
    }

    /** Back on the settings panel, at the row that opened the picker. */
    function expectSettingsRestored({
      view,
      cfg,
      section,
      index,
    }: Awaited<ReturnType<typeof openPickerFromSettings>>) {
      expect(view.latest.state.overlay).toMatchObject({ kind: "settings", section, index })
      expect(view.latest.state.overlayStack).toBeUndefined()
      const live = settingsSections(cfg)[section]
      const text = view.container.textContent ?? ""
      expect(text).not.toContain("Choose a folder")
      expect(text).toContain(`[${live.title}]`)
      expect(text).toContain(`${index + 1}/${live.rows.length}`)
      // The whole (short) workspace section is on screen, focused on the row.
      expect(visibleSettingsRows(view.container)).toEqual(
        live.rows.map((row, i) => ({ label: row.label, focused: i === index }))
      )
    }

    it.each(["cwd", "additionalRoots"] as const)(
      "Esc on the %s picker pops back to the same settings section and row",
      async (rowId) => {
        const opened = await openPickerFromSettings(rowId)

        act(() => __fireInput("", { escape: true }))

        expectSettingsRestored(opened)
        expect(opened.runCommandLine).not.toHaveBeenCalled()
      }
    )

    it.each([
      ["cwd", "/cd"],
      ["additionalRoots", "/add-dir"],
    ] as const)(
      "confirming the %s picker runs %s and returns to the same settings row",
      async (rowId, command) => {
        const opened = await openPickerFromSettings(rowId)

        // The picker's first row is "Use this folder" for the folder it shows.
        act(() => __fireInput("", { return: true }))

        expect(opened.runCommandLine).toHaveBeenCalledTimes(1)
        expect(opened.runCommandLine).toHaveBeenCalledWith(`${command} ${path.resolve(cwd)}`)
        expectSettingsRestored(opened)
      }
    )
  })

  it("returns from the provider picker to the originating settings row", () => {
    const props = propsFor({
      kind: "provider",
      options: [
        {
          id: "anthropic",
          name: "Anthropic",
          configured: true,
          auth: "api key",
          requiresKey: true,
        },
      ],
      index: 0,
      query: "",
      returnToSettings: { section: 2, index: 3 },
    })
    wrap(<AppOverlays {...props} />)

    act(() => __fireInput("", { escape: true }))

    expect(props.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "OVERLAY_OPEN",
        overlay: expect.objectContaining({ kind: "settings", section: 2, index: 3 }),
      })
    )
  })

  it("returns from a settings credential editor to the originating settings row", () => {
    const props = propsFor({
      kind: "providerKey",
      providerId: "deepseek",
      providerName: "DeepSeek",
      credentialKind: "apiKey",
      value: "sk-existing",
      reveal: false,
      existing: true,
      returnToSettings: { section: 0, index: 1 },
    })
    wrap(<AppOverlays {...props} />)

    act(() => __fireInput("", { escape: true }))

    expect(props.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "OVERLAY_OPEN",
        overlay: expect.objectContaining({ kind: "settings", section: 0, index: 1 }),
      })
    )
  })

  it("saves a built-in provider preference without restarting a hosted external agent", () => {
    ;(agent.switchProvider as jest.Mock).mockClear()
    const overlay = {
      kind: "provider" as const,
      options: [
        {
          id: "ollama",
          name: "Ollama",
          configured: false,
          auth: "no credential",
          requiresKey: false,
        },
      ],
      index: 0,
      query: "",
    }
    const props = propsFor(overlay)
    props.state = {
      ...props.state,
      config: { ...props.state.config, agentBackend: "codex" },
    }
    wrap(<AppOverlays {...props} />)
    act(() => __fireInput("", { return: true }))
    expect(agent.switchProvider).not.toHaveBeenCalled()
    expect(props.dispatch).toHaveBeenCalledWith({ type: "SET_PROVIDER", provider: "ollama" })
    expect(props.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "NOTICE",
        message: expect.stringContaining("active codex backend is unchanged"),
      })
    )
  })

  it("saves a DeepSeek credential without restarting the active Claude Code backend", () => {
    ;(agent.switchProvider as jest.Mock).mockClear()
    const props = propsFor({
      kind: "providerKey",
      providerId: "deepseek",
      providerName: "DeepSeek",
      credentialKind: "apiKey",
      value: "sk-deepseek",
      reveal: false,
      existing: true,
    })
    props.state = {
      ...props.state,
      config: {
        ...props.state.config,
        agentBackend: "claude-code",
        providers: { ...props.state.config.providers, deepseek: { apiKey: "sk-deepseek" } },
      },
    }

    wrap(<AppOverlays {...props} />)
    act(() => __fireInput("", { return: true }))

    expect(agent.switchProvider).not.toHaveBeenCalled()
    expect(props.dispatch).toHaveBeenCalledWith({ type: "SET_PROVIDER", provider: "deepseek" })
    expect(props.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "NOTICE",
        message: expect.stringContaining("active claude-code backend is unchanged"),
      })
    )
  })

  it("renders the inline provider key prompt, masked", () => {
    const { container } = wrap(
      <AppOverlays
        {...propsFor({
          kind: "providerKey",
          providerId: "openai",
          providerName: "OpenAI",
          credentialKind: "apiKey",
          value: "sk-abc",
          reveal: false,
        })}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("Add API key for OpenAI")
    expect(text).toContain("••••••")
    expect(text).not.toContain("sk-abc")
  })

  it("renders the permission-mode picker, marking the no-guardrails row", () => {
    const { container } = wrap(
      <AppOverlays
        {...propsFor({
          kind: "mode",
          options: ["default", "plan", "bypassPermissions"],
          index: 0,
        })}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("Permission mode")
    expect(text).toContain("plan")
    expect(text).toContain("⚠ bypass")
  })

  it("routes a mode pick through /mode so the acknowledgement can't be skipped", () => {
    // Picking straight into `agent.switchMode` here would make this picker the
    // one entry point that bypasses the danger-tier confirm.
    const props = propsFor({ kind: "mode", options: ["default", "bypassPermissions"], index: 1 })
    wrap(<AppOverlays {...props} />)
    act(() => __fireInput("", { return: true }))
    expect(props.runCommandLine).toHaveBeenCalledWith("/mode bypassPermissions")
    expect(agent.switchMode).not.toHaveBeenCalled()
  })

  it("renders a generic select list", () => {
    const { container } = wrap(
      <AppOverlays
        {...propsFor({
          kind: "select",
          title: "Pick one",
          items: [{ id: "a", label: "Apple" }],
          index: 0,
        })}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("Pick one")
    expect(text).toContain("Apple")
  })

  it.each([
    [0, "/mode bypassPermissions --force"],
    [1, "/mode bypassPermissions --force --remember"],
    [2, "/mode default"],
  ])("routes bypass choice %s to its distinct command", (selection, expected) => {
    const props = propsFor({
      kind: "confirm",
      title: "Bypass?",
      body: "Review permission mode",
      format: "text",
      onConfirmCommand: "mode bypassPermissions --force",
      onRememberCommand: "mode bypassPermissions --force --remember",
      onCancelCommand: "mode default",
    })
    wrap(<AppOverlays {...props} />)
    for (let i = 0; i < selection; i++) act(() => __fireInput("", { downArrow: true }))
    act(() => __fireInput("", { return: true }))
    expect(props.dispatch).toHaveBeenCalledWith({ type: "OVERLAY_CLOSE" })
    expect(props.runCommandLine).toHaveBeenCalledWith(expected)
  })

  it("returns from a dependency check to the same pinned plugin consent", async () => {
    const review = {
      kind: "confirm" as const,
      title: "Install?",
      body: "Needs gh",
      requiredTools: [{ name: "gh" }],
      format: "markdown" as const,
      onConfirmCommand: "plugin install approved --confirmed --pinned commit",
    }
    const runCommandLine = jest.fn()
    const view = renderWithReducer(propsFor(review).state, () => ({ runCommandLine }))
    await act(async () => __fireInput("t", {}))
    expect(view.latest.state.overlay).toMatchObject({
      kind: "companionTools",
      initialTool: "gh",
      requiredTools: review.requiredTools,
    })
    act(() => __fireInput("", { escape: true }))
    expect(view.latest.state.overlay).toEqual(review)
    expect(runCommandLine).not.toHaveBeenCalled()
    act(() => __fireInput("", { return: true }))
    expect(runCommandLine).toHaveBeenCalledWith("/" + review.onConfirmCommand)
  })

  it("renders a confirm overlay", () => {
    const { container } = wrap(
      <AppOverlays
        {...propsFor({
          kind: "confirm",
          title: "Delete?",
          body: "are you sure",
          format: "markdown",
          onConfirmCommand: "x",
          onCancelCommand: "y",
        })}
      />
    )
    expect(container.textContent ?? "").toContain("Delete?")
  })

  describe("edit branch choice (G04)", () => {
    const cells: TuiState["cells"] = [
      { id: "u1", kind: "user", text: "first", turn: 0 },
      { id: "a1", kind: "assistant", raw: "one" },
      { id: "u2", kind: "user", text: "second", turn: 1 },
      { id: "a2", kind: "assistant", raw: "two" },
      { id: "u3", kind: "user", text: "third", turn: 2 },
    ]
    const edit = { target: 0, text: "first, edited" }

    function renderChoice() {
      const initial: TuiState = {
        ...createInitialState(config, "s1", true, []),
        cells,
        editTarget: { index: 0 },
        overlay: { kind: "editBranch", ...edit, index: 0 },
      }
      const onEditBranch = jest.fn()
      const view = renderWithReducer(initial, () => ({ onEditBranch }))
      return { ...view, onEditBranch }
    }

    it("states what the edit replaces before offering fork, cut or more editing", () => {
      const { container } = renderChoice()
      const text = container.textContent ?? ""
      expect(text).toContain("Edit message #1/3: replaces it, its reply and 2 later turns")
      expect(text).toContain("Fork into a new session")
      expect(text).toContain("keeps this conversation as it is")
      expect(text).toContain("Cut this session here")
      expect(text).toContain("Keep editing")
    })

    it("forks by default, closing the overlay first", () => {
      const { latest, onEditBranch } = renderChoice()
      fireKey("", { return: true })
      expect(latest.state.overlay.kind).toBe("none")
      expect(onEditBranch).toHaveBeenCalledWith("fork", edit)
    })

    it("cuts in place only when that row is chosen", () => {
      const { latest, onEditBranch } = renderChoice()
      fireKey("", { downArrow: true })
      expect(latest.state.overlay).toMatchObject({ kind: "editBranch", index: 1 })
      fireKey("", { return: true })
      expect(onEditBranch).toHaveBeenCalledWith("cut", edit)
    })

    it("keeps editing on Esc", () => {
      const { latest, onEditBranch } = renderChoice()
      fireKey("", { escape: true })
      expect(latest.state.overlay.kind).toBe("none")
      expect(onEditBranch).toHaveBeenCalledWith("keep", edit)
    })
  })
})

function fireKey(input: string, k?: Record<string, boolean>) {
  act(() => __fireInput(input, k))
}

describe("AppOverlays — unified log panel wiring", () => {
  beforeEach(() => __resetInk())

  const rows = [
    {
      id: "a1",
      ts: 1,
      level: "error" as const,
      channel: "agent" as const,
      message: "spawn failed",
    },
  ]
  const mcp = [
    { id: "m1", ts: 2, level: "info" as const, source: "stderr" as const, message: "mcp line" },
  ]

  function logProps() {
    const p = propsFor({ kind: "logs" })
    return { ...p, state: { ...p.state, logs: rows, mcpLogs: mcp } }
  }

  it("renders the LogPanel, merging state.logs with a projection of state.mcpLogs", () => {
    const { container } = wrap(<AppOverlays {...logProps()} />)
    const text = container.textContent ?? ""
    expect(text).toContain("Logs · 2")
    expect(text).toContain("spawn failed")
    // MCP rows are projected at READ time — they are never stored in state.logs.
    expect(text).toContain("mcp line")
    expect(text).toContain("[mcp/stderr]")
  })

  it("Enter injects in the load-bearing order: close BEFORE the edit", () => {
    const props = logProps()
    const { container } = wrap(<AppOverlays {...props} />)
    expect(container.textContent).toContain("Logs ·")
    ;(props.dispatch as jest.Mock).mockClear()
    fireKey("", { return: true })
    const types = (props.dispatch as jest.Mock).mock.calls.map((c) => c[0].type)
    // OVERLAY_CLOSE must come first: it restores `savedCursor` whenever that is
    // merely in range, so closing after the edit would drag the caret to the
    // front of the injected block.
    expect(types).toEqual(["OVERLAY_CLOSE", "INPUT_EDIT", "NOTICE"])
  })

  it("Ctrl+L clears through the ingest owner so pending coalesced lines are dropped", () => {
    const props = logProps()
    wrap(<AppOverlays {...props} />)

    fireKey("l", { ctrl: true })

    expect(props.clearLogs).toHaveBeenCalledTimes(1)
    expect(props.dispatch).not.toHaveBeenCalledWith({ type: "LOG_CLEAR" })
  })
})

describe("AppOverlays git review and command availability", () => {
  beforeEach(() => {
    __resetInk()
    jest.mocked(copyToClipboard).mockResolvedValue({ ok: true })
  })
  const review = {
    files: [{ path: "new.ts", staged: "", unstaged: "", untracked: "+entire new file" }],
  }
  const renderReview = (props: AppOverlaysProps) =>
    wrap(
      <TuiInputProvider>
        <AppOverlays {...props} />
      </TuiInputProvider>
    )

  it("allows w to supersede a pending whitespace request for the same comparison", () => {
    const props = propsFor({
      kind: "gitDiff",
      requestId: 2,
      loading: true,
      pendingIgnoreWhitespace: true,
      review: { ...review, baseRef: "main" },
    })
    renderReview(props)
    fireKey("w")
    expect(props.runCommandLine).toHaveBeenCalledWith("/diff main")
  })

  it("shows loading and refuses duplicate refresh while allowing close", () => {
    const props = propsFor({ kind: "gitDiff", requestId: 1, loading: true, review })
    const { container } = renderReview(props)
    expect(container.textContent).toContain("Working")
    expect(container.textContent).toContain("new.ts")
    fireKey("r")
    expect(props.runCommandLine).not.toHaveBeenCalled()
    fireKey("", { escape: true })
    expect(props.dispatch).toHaveBeenCalledWith({ type: "OVERLAY_CLOSE" })
  })

  it.each([undefined, "origin/main"])(
    "refreshes the same comparison (%s) after a displayed error",
    (baseRef) => {
      const props = propsFor({
        kind: "gitDiff",
        requestId: 1,
        loading: false,
        error: "git access denied",
        review: { ...review, ...(baseRef ? { baseRef } : {}) },
      })
      const { container } = renderReview(props)
      expect(container.textContent).toContain("Could not load changes: git access denied")
      expect(container.textContent).not.toContain("Working")
      fireKey("r")
      expect(props.runCommandLine).toHaveBeenCalledWith(baseRef ? "/diff origin/main" : "/diff")
    }
  )

  it.each([true, false])(
    "copies full selected patch and reports the clipboard outcome (%s)",
    async (ok) => {
      const copyClipboard = jest.fn(async () =>
        ok ? { ok: true as const } : { ok: false as const, reason: "unavailable" as const }
      )
      const props = propsFor({ kind: "gitDiff", requestId: 1, review }, { copyClipboard })
      renderReview(props)
      fireKey("", { return: true })
      await act(async () => __fireInput("y", {}))
      expect(copyClipboard).toHaveBeenCalledWith("+entire new file")
      expect(props.dispatch).toHaveBeenCalledWith({
        type: "NOTICE",
        message: ok
          ? "Copied the complete document to the clipboard."
          : "Couldn't copy the document to the clipboard.",
      })
    }
  )

  it("uses the configured clipboard helper when no injected copy callback exists", async () => {
    const props = propsFor({ kind: "gitDiff", requestId: 1, review })
    props.state.config = {
      ...props.state.config,
      clipboard: { osc52: "never", osc52MaxBytes: 1024 },
    }
    renderReview(props)
    fireKey("", { return: true })
    await act(async () => __fireInput("y", {}))
    expect(copyToClipboard).toHaveBeenCalledWith("+entire new file", {
      osc52: "never",
      osc52MaxBytes: 1024,
    })
  })

  it("keeps an unavailable contextual command visible and refuses its selection", () => {
    const props = propsFor({
      kind: "quickActions",
      index: 0,
      query: "",
      rows: [
        {
          id: "model",
          label: "Select model",
          command: "/model",
          disabledReason: "Backend does not support model selection",
        },
      ],
    })
    const { container } = renderReview(props)
    expect(container.textContent).toContain("Backend does not support model selection")
    fireKey("", { return: true })
    expect(props.runCommandLine).not.toHaveBeenCalled()
    expect(props.dispatch).not.toHaveBeenCalledWith({ type: "OVERLAY_CLOSE" })
  })
})

describe("AppOverlays settings row window", () => {
  beforeEach(() => __resetInk())

  // Rows the settings panel draws around its list at these heights: the two
  // border rows, the title, the section tabs, the footer, and the two rows
  // reserved for the focused row's description once the panel is 12+ rows tall
  // (SettingsOverlay). Whatever is left is the list, "more" indicators included.
  const SETTINGS_CHROME_ROWS = 7

  it("gives settings the full measured viewport and grows the visible row window on taller terminals", () => {
    // The panel renders the live model built from config, whatever `sections`
    // the overlay carries, so the expectations come from that same model.
    const sections = settingsSections(config)
    const section = sections.reduce(
      (best, s, i) => (s.rows.length > sections[best].rows.length ? i : best),
      0
    )
    const live = sections[section]
    expect(live.rows.length).toBeGreaterThan(30 - SETTINGS_CHROME_ROWS)
    const labels = live.rows.map((row) => row.label)
    const view = renderWithReducer(
      {
        ...createInitialState(config, "s1", true, []),
        overlay: { kind: "settings", sections, section, index: 0 },
      },
      () => ({}),
      14
    )

    /** The window on screen: a contiguous run of the section's rows, plus the
     * indicator rows, filling exactly the list budget of `viewportRows`. */
    const expectWindow = (viewportRows: number, focusedIndex: number) => {
      const rows = visibleSettingsRows(view.container)
      const start = labels.indexOf(rows[0]?.label ?? "")
      expect(start).toBeGreaterThanOrEqual(0)
      expect(rows).toEqual(
        labels
          .slice(start, start + rows.length)
          .map((label, i) => ({ label, focused: start + i === focusedIndex }))
      )
      const above = start
      const below = labels.length - start - rows.length
      const text = view.container.textContent ?? ""
      // (The footer's "↑/↓ row" hint also carries arrows, so match the count.)
      if (above > 0) expect(text).toContain(`↑ ${above} more`)
      else expect(text).not.toMatch(/↑ \d+ more/u)
      if (below > 0) expect(text).toContain(`↓ ${below} more`)
      else expect(text).not.toMatch(/↓ \d+ more/u)
      expect(rows.length + Number(above > 0) + Number(below > 0)).toBe(
        viewportRows - SETTINGS_CHROME_ROWS
      )
      return rows.length
    }

    const shortCount = expectWindow(14, 0)
    expect(view.container.textContent).toContain(`[${live.title}]`)
    view.resize(34)
    const tallCount = expectWindow(34, 0)
    expect(tallCount).toBeGreaterThan(shortCount + 10)

    // End moves to the last row through the real reducer; the window follows.
    act(() => __fireInput("", { end: true }))
    expect(view.latest.state.overlay).toMatchObject({
      kind: "settings",
      section,
      index: labels.length - 1,
    })
    expectWindow(34, labels.length - 1)
    expect(visibleSettingsRows(view.container).at(-1)).toEqual({
      label: labels.at(-1),
      focused: true,
    })
  })
})

describe("AppOverlays MCP runtime actions", () => {
  beforeEach(() => {
    __resetInk()
    jest.clearAllMocks()
  })
  it("wires refresh and apply to the current session dependencies", () => {
    const props = propsFor({ kind: "mcp", servers: [], probing: false, runtimeBackend: "pi-rpc" })
    const { container } = wrap(<AppOverlays {...props} />)
    expect(container.textContent).toContain("Session: pi-rpc")
    act(() => __fireInput("r", { ctrl: true }))
    expect(mcpRefreshSession).toHaveBeenCalledWith(
      expect.objectContaining({ dispatch: props.dispatch })
    )
    act(() => __fireInput("a", { ctrl: true }))
    expect(mcpApplySession).toHaveBeenCalledWith(
      expect.objectContaining({ dispatch: props.dispatch })
    )
  })
})

it("wires the hooks inventory to settings, source editing and reload commands", () => {
  const props = propsFor({
    kind: "hooks",
    diagnostics: [],
    rows: [
      {
        id: "builtin:test",
        builtinId: "test",
        source: "builtin",
        event: "PreToolUse",
        label: "test",
        enabled: true,
        detail: "example",
      },
    ],
  })
  wrap(
    <TuiInputProvider>
      <AppOverlays {...props} />
    </TuiInputProvider>
  )
  act(() => __fireInput(" ", {}))
  expect(props.applySettings).toHaveBeenCalledWith({ kind: "hook", id: "test" }, false)
  act(() => __fireInput("e", { ctrl: true }))
  expect(props.runCommandLine).toHaveBeenCalledWith("/open /home/config.json")
  act(() => __fireInput("r", { ctrl: true }))
  expect(props.runCommandLine).toHaveBeenCalledWith("/hooks refresh")
})

it("updates a bash output document as its source emits output and exits", () => {
  const props = propsFor({
    kind: "document",
    title: "old title",
    body: "old snapshot",
    format: "text",
    sourceBashId: "job",
  })
  props.state.cells = [
    {
      id: "job",
      kind: "bash",
      command: "watch",
      status: "running",
      output: "first output",
      background: true,
    },
  ]
  const { container, rerender } = wrap(<AppOverlays {...props} />)
  expect(container.textContent).toContain("first output")
  expect(container.textContent).not.toContain("old snapshot")
  props.state = {
    ...props.state,
    cells: [
      {
        id: "job",
        kind: "bash",
        command: "watch",
        status: "done",
        output: "first output\nlast output",
        exitCode: 0,
      },
    ],
  }
  rerender(<AppOverlays {...props} />)
  expect(container.textContent).toContain("last output")
  expect(container.textContent).toContain("exit 0")
})

describe("AppOverlays — /sessions finds a session by what was said (G02)", () => {
  beforeEach(() => __resetInk())

  it("searches through the injected searcher and resumes at the match", async () => {
    const searchSessionBodies = jest.fn(async (query: string, ids: readonly string[]) => ({
      query,
      matches: ids
        .filter((id) => id === "db")
        .map((sessionId) => ({
          sessionId,
          count: 1,
          at: Date.now(),
          snippet: "connect ECONNREFUSED 127.0.0.1",
          column: 8,
          length: 12,
          cutBefore: false,
          cutAfter: false,
        })),
      scanned: ids.length,
      total: ids.length,
      done: true,
    }))
    const findOnOpen = jest.fn()
    const doResume = jest.fn()
    const initial: TuiState = {
      ...createInitialState(config, "s1", true, []),
      overlay: {
        kind: "sessions",
        items: [
          { sessionId: "ui", title: "Make the button blue", turns: 1, updatedAt: 2 },
          { sessionId: "db", title: "Dev server will not start", turns: 2, updatedAt: 1 },
        ],
        index: 0,
      },
    }
    const { container, latest } = renderWithReducer(initial, () => ({
      searchSessionBodies,
      findOnOpen,
      doResume,
    }))
    expect(container.textContent).toContain("Resume session")

    act(() => __fireInput("", { tab: true }))
    for (const char of "econn") act(() => __fireInput(char, {}))
    await waitFor(() => expect(container.textContent).toContain("ECONNREFUSED"))
    expect(searchSessionBodies).toHaveBeenLastCalledWith(
      "econn",
      ["ui", "db"],
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    expect(container.textContent).not.toContain("Make the button blue")

    act(() => __fireInput("", { return: true }))
    expect(findOnOpen).toHaveBeenCalledWith("db", "econn")
    expect(doResume).toHaveBeenCalledWith("db")
    expect(latest.state.overlay.kind).toBe("none")
  })
})
