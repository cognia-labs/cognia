/**
 * Canonical app-session Inspector behavior.
 */

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(() => true),
}))

const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: { error: (...args: unknown[]) => toastError(...args), success: jest.fn() },
}))

jest.mock("@/lib/tauri/region-picker", () => ({
  ...jest.requireActual("@/lib/tauri/region-picker"),
  getRegionPickerCapabilities: jest.fn(async () => ({
    ...jest.requireActual("@/lib/tauri/region-picker").UNSUPPORTED_CAPABILITIES,
    platformSupported: true,
  })),
  listenRegionPickerCapabilities: jest.fn(async () => jest.fn()),
  pickWindowArea: jest.fn(),
}))
jest.mock("@/lib/automation/client", () => ({
  RESULT_AREA: "resultArea",
  validWindowInsertion: jest.requireActual<typeof import("@/lib/automation/background-window")>(
    "@/lib/automation/background-window"
  ).validWindowInsertion,
  validWindowQuery: jest.requireActual<typeof import("@/lib/automation/background-window")>(
    "@/lib/automation/background-window"
  ).validWindowQuery,
  backgroundWindow: {
    supported: jest.fn(async () => false),
    slotLimit: jest.fn(async () => 1),
    canFind: jest.fn(async () => false),
    find: jest.fn(),
    unbindAll: jest.fn(async () => undefined),
    list: jest.fn(),
    bind: jest.fn(),
    unbind: jest.fn(async () => undefined),
    frame: jest.fn(async () => undefined),
    read: jest.fn(),
    act: jest.fn(),
    wait: jest.fn(),
  },
  desktop: {
    capabilities: jest.fn(),
    listApps: jest.fn(),
    getAppState: jest.fn(),
    queryElements: jest.fn(),
    expandElement: jest.fn(),
    performAction: jest.fn(),
  },
}))

import "@testing-library/jest-dom"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import {
  backgroundWindow,
  desktop,
  type WindowRevision,
  type WindowWaitResult,
} from "@/lib/automation/client"
import type { UiStateRevision, UiTreeNode } from "@/lib/automation/types"
import { pickWindowArea } from "@/lib/tauri/region-picker"
import { InspectorTab } from "./inspector-tab"

const mockedDesktop = desktop as jest.Mocked<typeof desktop>

const app = {
  bundleId: "com.apple.TextEdit",
  path: "/System/Applications/TextEdit.app",
  displayName: "TextEdit",
  processId: 42,
}

const node: UiTreeNode = {
  handle: {
    sessionId: "settings:automation-inspector",
    lineageId: "lineage-1",
    revision: 1,
    index: 0,
    fingerprint: "button:save",
  },
  parentIndex: null,
  element: {
    elementRef: ["ax:save"] as never,
    name: "Save",
    automationId: "save",
    controlType: "AXButton",
    className: "NSButton",
    boundingRect: { x: 110, y: 220, width: 80, height: 30 },
    isEnabled: true,
    isFocused: false,
    processId: 42,
    processName: "TextEdit",
    windowTitle: "Document",
    children: null,
  },
}

function state(revision = 1): UiStateRevision {
  return {
    sessionId: "settings:automation-inspector",
    lineageId: "lineage-1",
    revision,
    turnToken: `turn-${revision}`,
    app,
    surface: {
      windowId: 7,
      displayId: "main",
      logicalBounds: { x: 100, y: 200, width: 800, height: 600 },
      pixelWidth: 1600,
      pixelHeight: 1200,
      scaleFactor: 2,
      coordinateSpace: "screenshotPixels",
    },
    screenshot: {
      bytes: "AA==",
      width: 1600,
      height: 1200,
      capturedAt: 1,
      format: "png",
    },
    projection: "inspector",
    tree: {
      nodes: revision === 1 ? [node] : [],
      totalNodes: revision === 1 ? 1 : 0,
      truncated: false,
    },
    diff:
      revision === 1
        ? null
        : {
            fromRevision: 1,
            toRevision: 2,
            added: [],
            removed: ["button:save"],
            updated: [],
          },
    truncation: [],
    instructionPack: null,
    capturedAt: revision,
  }
}

function mount(props: { onOpenPermissions?: () => void } = {}) {
  return render(
    <NextIntlClientProvider locale="en" messages={{}} timeZone="UTC">
      <InspectorTab {...props} />
    </NextIntlClientProvider>
  )
}

// Tauri rejects with the JSON string the Rust `AutomationError` serializes to.
const surfaceDisabled = JSON.stringify({
  code: "PERMISSION_DENIED",
  reason: "surface Workflow disabled",
})

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(backgroundWindow.slotLimit).mockResolvedValue(1)
  jest.mocked(backgroundWindow.canFind).mockResolvedValue(false)
  jest.mocked(backgroundWindow.find).mockReset()
  mockedDesktop.capabilities.mockResolvedValue({
    platform: "macos",
    hasUia: false,
    hasInputSim: true,
    hasScreenshot: true,
    hasEvents: true,
    hasA11yTree: true,
    monitors: [],
  })
  mockedDesktop.listApps.mockResolvedValue([app])
})

describe("InspectorTab canonical app sessions", () => {
  it("explains unsupported local app sessions without a doomed list call", async () => {
    mockedDesktop.capabilities.mockResolvedValueOnce({
      platform: "linux",
      hasUia: false,
      hasA11yTree: true,
      hasInputSim: true,
      hasScreenshot: true,
      hasEvents: false,
      monitors: [],
      operations: {
        appSessions: false,
        elementClick: false,
        elementScroll: false,
        invokePatterns: [],
      },
    })
    mount()
    expect(await screen.findByText(/linux.*app sessions/i)).toBeInTheDocument()
    expect(mockedDesktop.capabilities).toHaveBeenCalledTimes(1)
    expect(mockedDesktop.listApps).not.toHaveBeenCalled()
  })

  it("lists applications and requests the inspector projection", async () => {
    mockedDesktop.getAppState.mockResolvedValue(state())
    mount()
    const user = userEvent.setup()

    await user.click(await screen.findByRole("button", { name: /capture state/i }))

    expect(mockedDesktop.getAppState).toHaveBeenCalledWith(
      "settings:automation-inspector",
      { kind: "bundleId", bundleId: "com.apple.TextEdit" },
      { projection: "inspector", maxNodes: 25_000, processId: 42 },
      expect.objectContaining({
        surface: "workflow",
        sessionKey: "settings:automation-inspector",
      }),
      expect.any(AbortSignal)
    )
    expect(await screen.findByText("Save")).toBeInTheDocument()
    expect(screen.getByRole("img", { name: /captured application window/i })).toHaveAttribute(
      "src",
      "data:image/png;base64,AA=="
    )
  })

  describe("with two running instances of one application", () => {
    const first = { ...app, processId: 100 }
    const second = { ...app, processId: 200 }
    const captured = (instance: typeof app, name: string): UiStateRevision => ({
      ...state(),
      app: instance,
      tree: {
        nodes: [{ ...node, element: { ...node.element, name } }],
        totalNodes: 1,
        truncated: false,
      },
    })

    async function choose(user: ReturnType<typeof userEvent.setup>, pid: number) {
      await user.click(await screen.findByRole("combobox", { name: /application/i }))
      await user.click(await screen.findByRole("option", { name: new RegExp(`PID ${pid}`) }))
    }

    beforeEach(() => {
      mockedDesktop.listApps.mockResolvedValue([first, second])
    })

    it("captures the one that was chosen", async () => {
      mockedDesktop.getAppState.mockResolvedValue(captured(second, "Second window"))
      mount()
      const user = userEvent.setup()
      await choose(user, 200)
      await user.click(screen.getByRole("button", { name: /capture state/i }))
      expect(await screen.findByText("Second window")).toBeInTheDocument()
      expect(mockedDesktop.getAppState.mock.calls[0][2]).toMatchObject({ processId: 200 })
    })

    it("does not show another instance in its place", async () => {
      mockedDesktop.getAppState.mockResolvedValue(captured(first, "First window"))
      mount()
      const user = userEvent.setup()
      await choose(user, 200)
      await user.click(screen.getByRole("button", { name: /capture state/i }))
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
      expect(screen.queryByText("First window")).toBeNull()
    })

    it("ignores the answer for the one that is no longer chosen", async () => {
      const answers: Array<(value: UiStateRevision) => void> = []
      mockedDesktop.getAppState.mockImplementation(
        () => new Promise<UiStateRevision>((resolve) => answers.push(resolve))
      )
      mount()
      const user = userEvent.setup()
      const capture = () => screen.getByRole("button", { name: /capture state|capturing/i })
      await choose(user, 100)
      await user.click(capture())
      await choose(user, 200)
      // Choosing another instance gives the button back at once.
      expect(capture()).toBeEnabled()
      await user.click(capture())
      await act(async () => answers[0](captured(first, "First window")))
      expect(screen.queryByText("First window")).toBeNull()
      expect(capture()).toBeDisabled()
      await act(async () => answers[1](captured(second, "Second window")))
      expect(screen.getByText("Second window")).toBeInTheDocument()
      expect(capture()).toBeEnabled()
    })

    describe("and the chosen one is gone when the list is read again", () => {
      /** The Save button of the first instance is chosen and can be clicked. */
      async function chosenControl(user: ReturnType<typeof userEvent.setup>) {
        mockedDesktop.getAppState.mockResolvedValue(captured(first, "Save"))
        mount()
        await choose(user, 100)
        await user.click(screen.getByRole("button", { name: /capture state/i }))
        await user.click(await screen.findByText("Save"))
        return screen.getByRole("button", { name: /semantic click/i })
      }
      const readListWithout = async (user: ReturnType<typeof userEvent.setup>) => {
        mockedDesktop.listApps.mockResolvedValue([second])
        await user.click(screen.getByRole("button", { name: /refresh apps/i }))
        await waitFor(() => expect(screen.getByRole("combobox")).toHaveTextContent("PID 200"))
      }

      it("shows nothing of it any more, so none of its controls can be clicked", async () => {
        const user = userEvent.setup()
        await chosenControl(user)
        await readListWithout(user)
        expect(screen.queryByText("Save")).toBeNull()
        expect(screen.queryByRole("button", { name: /semantic click/i })).toBeNull()
        expect(screen.queryByRole("img")).toBeNull()
        // The one that took its place has not been looked at.
        await user.click(screen.getByRole("button", { name: /capture state/i }))
        expect(mockedDesktop.getAppState).toHaveBeenCalledTimes(2)
        expect(mockedDesktop.getAppState.mock.calls[1][2]).toMatchObject({ processId: 200 })
      })

      it("stops a click on it that was not sent yet", async () => {
        const user = userEvent.setup()
        let refuse!: (error: unknown) => void
        mockedDesktop.performAction.mockReturnValueOnce(
          new Promise((_resolve, reject) => (refuse = reject))
        )
        await user.click(await chosenControl(user))
        const signal = mockedDesktop.performAction.mock.calls[0][2]!
        expect(signal.aborted).toBe(false)
        await readListWithout(user)
        expect(signal.aborted).toBe(true)
        await act(async () => refuse(surfaceDisabled))
        expect(toastError).not.toHaveBeenCalled()
        expect(mockedDesktop.getAppState).toHaveBeenCalledTimes(1)
      })

      it("keeps what is on screen when the chosen one still runs", async () => {
        const user = userEvent.setup()
        await chosenControl(user)
        await user.click(screen.getByRole("button", { name: /refresh apps/i }))
        await waitFor(() => expect(mockedDesktop.listApps).toHaveBeenCalledTimes(2))
        expect(screen.getByRole("button", { name: /semantic click/i })).toBeEnabled()
      })
    })
  })

  it("does not list the children of one element under another", async () => {
    const other: UiTreeNode = {
      ...node,
      handle: { ...node.handle, index: 1, fingerprint: "button:close" },
      element: { ...node.element, name: "Close", automationId: "close" },
    }
    const child: UiTreeNode = {
      ...node,
      handle: { ...node.handle, index: 2, fingerprint: "text:child" },
      parentIndex: 0,
      element: { ...node.element, name: "Child of Save", automationId: "child" },
    }
    mockedDesktop.getAppState.mockResolvedValue({
      ...state(),
      tree: { nodes: [node, other], totalNodes: 3, truncated: false },
    })
    let answer: (value: {
      nodes: UiTreeNode[]
      continuationToken: string | null
    }) => void = () => {}
    mockedDesktop.expandElement.mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    )
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole("button", { name: /capture state/i }))
    await user.click(await screen.findByRole("button", { name: /#0.*Save/ }))
    await user.click(screen.getByRole("button", { name: /expand children/i }))
    await user.click(screen.getByRole("button", { name: /#1.*Close/ }))
    await act(async () => answer({ nodes: [child], continuationToken: "more" }))
    expect(screen.queryByText("Child of Save")).toBeNull()
    expect(screen.getByRole("button", { name: /expand children/i })).toBeEnabled()
  })

  it("says why a tree is incomplete, and when the missing part has no count", async () => {
    mockedDesktop.getAppState.mockResolvedValue({
      ...state(),
      truncation: [
        { reason: "nodeBudget", materializedNodes: 1, omittedNodes: 7 },
        { reason: "timeBudget", materializedNodes: 1, omittedNodes: 0, omittedUnknown: true },
        { reason: "somethingNew", materializedNodes: 1, omittedNodes: 0, omittedUnknown: true },
      ],
    })
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole("button", { name: /capture state/i }))
    expect(await screen.findByText(/7 more were read but left out/i)).toBeInTheDocument()
    expect(screen.getByText(/ran out of time.*unknown/i)).toBeInTheDocument()
    expect(screen.getByText(/incomplete \(somethingNew\)/i)).toBeInTheDocument()
  })

  it("does not call two captures without a comparison the first one", async () => {
    mockedDesktop.getAppState
      .mockResolvedValueOnce(state(1))
      .mockResolvedValueOnce({ ...state(2), diff: null })
    mount()
    const user = userEvent.setup()
    const capture = await screen.findByRole("button", { name: /capture state/i })
    await user.click(capture)
    await user.click(await screen.findByRole("button", { name: /revision diff/i }))
    expect(screen.getByText(/capture another revision/i)).toBeInTheDocument()
    await user.click(capture)
    expect(await screen.findByText(/cannot be compared/i)).toBeInTheDocument()
  })

  it("queries the current revision through the canonical query API", async () => {
    mockedDesktop.getAppState.mockResolvedValue(state())
    mockedDesktop.queryElements.mockResolvedValue([node])
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole("button", { name: /capture state/i }))

    await user.type(screen.getByPlaceholderText(/query element name/i), "Save")
    await user.click(screen.getByRole("button", { name: /query elements/i }))

    await waitFor(() =>
      expect(mockedDesktop.queryElements).toHaveBeenCalledWith(
        {
          sessionId: "settings:automation-inspector",
          lineageId: "lineage-1",
          revision: 1,
        },
        { nameContains: "Save" },
        1000,
        expect.any(Object),
        expect.any(AbortSignal)
      )
    )
  })

  it("binds semantic actions to the selected handle and reads a fresh revision afterward", async () => {
    mockedDesktop.getAppState.mockResolvedValueOnce(state(1)).mockResolvedValueOnce(state(2))
    mockedDesktop.performAction.mockResolvedValue({
      status: "delivered",
      method: "ax",
      beforeRevision: 1,
      afterRevision: 2,
      evidence: [{ kind: "treeChanged", message: "button removed", revision: 2 }],
      policyDecision: { allowed: true, reason: null },
      durationMs: 12,
    })
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole("button", { name: /capture state/i }))
    await user.click(await screen.findByText("Save"))
    await user.click(screen.getByRole("button", { name: /test semantic click/i }))

    await waitFor(() =>
      expect(mockedDesktop.performAction).toHaveBeenCalledWith(
        {
          turnToken: "turn-1",
          target: { kind: "element", handle: node.handle },
          action: { kind: "click" },
          strategy: "semantic",
        },
        expect.any(Object),
        expect.any(AbortSignal)
      )
    )
    await waitFor(() => expect(mockedDesktop.getAppState).toHaveBeenCalledTimes(2))
    expect(await screen.findByText(/stale handle/i)).toBeInTheDocument()
  })

  it("shows the empty state rather than a broken image when the frame has no bytes", async () => {
    // A revision can arrive with an empty payload — a capture the platform
    // refused, or (on a model-facing surface, which this one is not) a frame
    // `screenshotDedup` withheld. `data:image/png;base64,` is a broken image,
    // not an absent one.
    const withoutBytes = state()
    withoutBytes.screenshot = { ...withoutBytes.screenshot!, bytes: "" }
    mockedDesktop.getAppState.mockResolvedValue(withoutBytes)
    mount()
    const user = userEvent.setup()

    await user.click(await screen.findByRole("button", { name: /capture state/i }))

    expect(await screen.findByText("Save")).toBeInTheDocument()
    expect(screen.queryByRole("img", { name: /captured application window/i })).toBeNull()
  })

  it("explains a capture refused by the permission gate in place, with a way to fix it", async () => {
    mockedDesktop.getAppState.mockRejectedValueOnce(surfaceDisabled).mockResolvedValueOnce(state())
    const onOpenPermissions = jest.fn()
    mount({ onOpenPermissions })
    const user = userEvent.setup()

    await user.click(await screen.findByRole("button", { name: /capture state/i }))

    expect(await screen.findByText(/capturing needs automation permission/i)).toBeInTheDocument()
    expect(toastError).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: /open permissions/i }))
    expect(onOpenPermissions).toHaveBeenCalledTimes(1)

    // Once the operator allows it, the next capture clears the notice.
    await user.click(screen.getByRole("button", { name: /capture state/i }))
    expect(await screen.findByText("Save")).toBeInTheDocument()
    expect(screen.queryByText(/capturing needs automation permission/i)).toBeNull()
  })

  it("omits the shortcut when the host cannot switch tabs", async () => {
    mockedDesktop.getAppState.mockRejectedValue(surfaceDisabled)
    mount()
    const user = userEvent.setup()

    await user.click(await screen.findByRole("button", { name: /capture state/i }))

    expect(await screen.findByText(/capturing needs automation permission/i)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /open permissions/i })).toBeNull()
  })

  it("toasts other automation errors as readable text, not raw JSON", async () => {
    mockedDesktop.listApps.mockRejectedValue(JSON.stringify({ code: "KILL_SWITCH_ACTIVE" }))
    mount()

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Failed to list applications", {
        description: expect.stringMatching(/kill switch is engaged/i),
      })
    )
    for (const [, options] of toastError.mock.calls) {
      expect((options as { description: string }).description).not.toContain("{")
    }
  })

  it("passes through an error that is not an automation error", async () => {
    mockedDesktop.getAppState.mockRejectedValue("socket closed")
    mount()
    const user = userEvent.setup()

    await user.click(await screen.findByRole("button", { name: /capture state/i }))

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Failed to capture app state", {
        description: "socket closed",
      })
    )
    expect(screen.queryByText(/capturing needs automation permission/i)).toBeNull()
  })
})

describe("InspectorTab bound window", () => {
  const api = jest.mocked(backgroundWindow)
  const verifiedAction =
    /Verified after the action|Only the field value was verified|condition was met after the click/i
  function observation(revision: number): WindowRevision {
    return {
      revision,
      turnToken: "token-" + revision,
      controls: [
        {
          alias: "field",
          role: "AXTextField",
          name: "Search query",
          enabled: true,
          action: "setValue",
        },
        { alias: "button", role: "AXButton", name: "Search", enabled: true, action: "click" },
        {
          alias: "result",
          role: "AXStaticText",
          name: "Results",
          enabled: true,
          value: "No search yet",
        },
        { alias: "other", role: "AXButton", name: "Unavailable", enabled: false, action: "click" },
      ],
    }
  }
  async function bind({ read = true, appName = "TextEdit" } = {}) {
    const user = userEvent.setup()
    if (appName !== "TextEdit")
      mockedDesktop.listApps.mockResolvedValue([{ ...app, displayName: appName }])
    api.supported.mockResolvedValue(true)
    api.list.mockResolvedValue([
      { candidateId: "b", title: "Document B", bounds: { x: 10, y: 50, width: 400, height: 300 } },
    ])
    api.bind.mockResolvedValue({ appName, windowRef: "only-b" })
    api.read.mockResolvedValue(observation(1))
    api.act.mockResolvedValue({ disposition: "deliveredUnverified", actionId: "set" })
    mount()
    await user.click(await screen.findByRole("button", { name: "Background window" }))
    await screen.findByRole("option", { name: new RegExp(appName) })
    await user.click(screen.getByRole("button", { name: "List windows" }))
    await user.click(await screen.findByRole("button", { name: /Document B/ }))
    if (read) await user.click(await screen.findByRole("button", { name: "Read window" }))
    return user
  }
  afterEach(() => {
    api.supported.mockResolvedValue(false)
  })

  it.each([
    [
      "TextEdit",
      "insertText",
      "AXTextArea",
      "Insert text",
      /Text was inserted in the TextEdit document/,
    ],
    ["Preview", "zoomIn", "AXButton", "Zoom in", /displayed PDF page grew larger/],
    ["Preview", "zoomOut", "AXButton", "Zoom out", /displayed PDF page became smaller/],
    ["Finder", "sortByName", "AXButton", "Sort by name", /Finder list rows changed order/],
  ] as const)(
    "checks the actual %s %s effect on the same control and receipt",
    async (appName, kind, role, label, verified) => {
      const user = await bind({ read: false, appName })
      const state: WindowRevision = {
        revision: 1,
        turnToken: "native-token",
        controls: [
          { alias: "act", role, name: "Target", enabled: true, action: kind },
          { alias: "other", role: "AXStaticText", name: "Other", enabled: true },
        ],
      }
      api.read.mockResolvedValueOnce(state)
      await user.click(screen.getByRole("button", { name: "Read window" }))
      const button = screen.getByRole("button", { name: label })
      expect(screen.queryByText(/Read-only window/)).toBeNull()
      expect(screen.queryByRole("option", { name: /actionEffect/i })).toBeNull()
      await user.selectOptions(screen.getByRole("combobox", { name: "Check control" }), "other")
      await user.type(screen.getByRole("textbox", { name: "Expected text" }), "unrelated")
      const value = "  New text  "
      if (kind === "insertText") {
        expect(screen.getByText(/no text is selected/i)).toBeInTheDocument()
        await user.type(screen.getByRole("textbox", { name: /Text to insert/ }), value)
      }
      if (kind === "sortByName") {
        expect(screen.getByText(/may reverse the sort order/i)).toBeInTheDocument()
      }
      api.act.mockResolvedValueOnce({ disposition: "deliveredUnverified", actionId: "receipt" })
      const check = Promise.withResolvers<WindowWaitResult>()
      api.wait.mockReturnValueOnce(check.promise)
      await user.click(button)
      await screen.findByRole("button", { name: "Cancel wait" })
      const scope = api.bind.mock.calls[0][0]
      const goal = { alias: "act", kind: "actionEffect" }
      expect(api.act).toHaveBeenCalledWith(
        scope,
        state,
        kind === "insertText" ? { kind, alias: "act", value } : { kind, alias: "act" },
        goal,
        expect.any(String),
        expect.any(AbortSignal)
      )
      expect(api.wait).toHaveBeenCalledWith(
        scope,
        goal,
        "receipt",
        10_000,
        api.act.mock.calls[0][5]
      )
      expect(screen.queryByText(verified)).toBeNull()
      expect(screen.queryByRole("button", { name: label })).toBeNull()
      await act(async () =>
        check.resolve({ status: "matched", verified: true, revision: { ...state, revision: 2 } })
      )
      expect(screen.getByText(verified)).toBeInTheDocument()
      expect(screen.queryByText(verifiedAction)).toBeNull()
      expect(screen.getByText("Observation 2")).toBeInTheDocument()
      expect(api.act).toHaveBeenCalledTimes(1)
      expect(mockedDesktop.performAction).not.toHaveBeenCalled()
    }
  )

  it("inserts literal spaces but blocks empty text, control characters, and oversized UTF-8 text", async () => {
    const user = await bind({ read: false })
    api.read.mockResolvedValueOnce({
      ...observation(1),
      controls: [{ alias: "doc", role: "AXTextArea", action: "insertText", enabled: true }],
    })
    await user.click(screen.getByRole("button", { name: "Read window" }))
    const input = screen.getByRole("textbox", { name: /Text to insert/ })
    const insert = screen.getByRole("button", { name: "Insert text" })
    expect(insert).toBeDisabled()
    for (const value of ["a".repeat(257), "中".repeat(86), "hello\u0007"]) {
      fireEvent.change(input, { target: { value } })
      expect(input).toHaveAttribute("aria-invalid", "true")
      expect(insert).toBeDisabled()
    }
    fireEvent.change(input, { target: { value: "🙂".repeat(64) } })
    expect(insert).toBeEnabled()
    fireEvent.change(input, { target: { value: " " } })
    api.act.mockResolvedValueOnce({ disposition: "deliveredUnverified", actionId: "sent" })
    api.wait.mockResolvedValueOnce({ status: "matched", verified: false })
    await user.click(insert)
    expect(api.act.mock.calls[0][2]).toEqual({ kind: "insertText", alias: "doc", value: " " })
    expect(screen.queryByText(/Text was inserted/)).toBeNull()
    expect(screen.queryByRole("button", { name: "Insert text" })).toBeNull()
  })

  it("does not replace a missing action receipt with a manual observation", async () => {
    const user = await bind({ read: false, appName: "Preview" })
    api.read.mockResolvedValueOnce({
      ...observation(1),
      controls: [{ alias: "plus", role: "AXButton", action: "zoomIn", enabled: true }],
    })
    await user.click(screen.getByRole("button", { name: "Read window" }))
    const zoom = screen.getByRole("button", { name: "Zoom in" })
    api.act.mockResolvedValueOnce({ disposition: "deliveredUnverified", actionId: "" })
    await user.click(zoom)
    expect(api.wait).not.toHaveBeenCalled()
    expect(screen.getByText(/could not confirm/i)).toBeInTheDocument()
    expect(screen.queryByText(/displayed PDF page grew larger/)).toBeNull()
    expect(screen.queryByRole("button", { name: "Zoom in" })).toBeNull()
  })

  it("keeps disabled and unadvertised controls read-only, including a document with selected text", async () => {
    const user = await bind({ read: false })
    api.read.mockResolvedValueOnce({
      ...observation(1),
      controls: [
        { alias: "doc", role: "AXTextArea", enabled: true },
        { alias: "empty", role: "AXTextArea", action: "insertText", enabled: false },
        { alias: "plus", role: "AXButton", action: "zoomIn", enabled: false },
        { alias: "minus", role: "AXButton", action: "zoomOut", enabled: false },
        { alias: "name", role: "AXButton", action: "sortByName", enabled: false },
      ],
    })
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(screen.getByText(/Read-only window/)).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: /Insert text|Zoom in|Zoom out|Sort by name/ })
    ).toBeNull()
    expect(screen.queryByRole("textbox", { name: /Text to insert/ })).toBeNull()
    expect(api.act).not.toHaveBeenCalled()
  })

  it("finds literal text in the selected window without first reading or changing any controls", async () => {
    api.canFind.mockResolvedValue(true)
    const user = await bind({ read: false })
    const input = screen.getByRole("textbox", { name: "Text to find" })
    const find = screen.getByRole("button", { name: "Find in window" })
    expect(screen.getByText(/Preview.*TextEdit.*Finder/)).toHaveTextContent(/search fields/i)
    expect(find).toBeDisabled()
    for (const value of [" ", "搜".repeat(86), "query\u0007"]) {
      fireEvent.change(input, { target: { value } })
      expect(find).toBeDisabled()
      await user.keyboard("{Enter}")
    }
    expect(api.find).not.toHaveBeenCalled()
    const literal = " .[Aa]* "
    fireEvent.change(input, { target: { value: literal } })
    api.find.mockResolvedValueOnce({ status: "matched", matchCount: 2 })
    await user.click(input)
    await user.keyboard("{Enter}")
    expect(await screen.findByText(/2 matches in accessible content/)).toBeInTheDocument()
    expect(api.find).toHaveBeenCalledWith(
      api.bind.mock.calls[0][0],
      literal,
      expect.any(AbortSignal)
    )
    fireEvent.change(input, { target: { value: "😄".repeat(64) } })
    expect(screen.queryByText(/2 matches/)).toBeNull()
    expect(find).toBeEnabled()
    api.find.mockResolvedValueOnce({ status: "noMatch", matchCount: 0 })
    await user.click(find)
    expect(await screen.findByText(/No matches in accessible content/)).toBeInTheDocument()
    api.find.mockResolvedValueOnce({ status: "inconclusive", matchCount: 0 })
    await user.click(find)
    expect(
      await screen.findByText(/could not determine whether the text occurs/i)
    ).toBeInTheDocument()
    expect(screen.queryByText(/No matches/)).toBeNull()
    api.find.mockRejectedValueOnce(new Error("private document details"))
    await user.click(find)
    expect(await screen.findByRole("alert")).toHaveTextContent(/window request failed/i)
    expect(screen.queryByText(/private document details/)).toBeNull()
    expect(screen.queryByText(/could not determine whether the text occurs/i)).toBeNull()
    expect(api.find).toHaveBeenCalledTimes(4)
    expect(api.find.mock.calls[0][2]).not.toBe(api.find.mock.calls[1][2])
    expect(api.read).not.toHaveBeenCalled()
    expect(api.act).not.toHaveBeenCalled()
    expect(api.wait).not.toHaveBeenCalled()
    expect(mockedDesktop.getAppState).not.toHaveBeenCalled()
    expect(mockedDesktop.performAction).not.toHaveBeenCalled()
  })

  it("fails closed if the Host cannot confirm local find support", async () => {
    api.canFind.mockRejectedValueOnce(new Error("private capability failure"))
    const user = await bind()
    expect(api.canFind).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("button", { name: "Find in window" })).toBeNull()
    expect(screen.queryByText(/private capability failure/)).toBeNull()
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(api.find).not.toHaveBeenCalled()
  })

  it("withdraws search if the Host stops offering it without losing read access", async () => {
    api.canFind.mockResolvedValue(true)
    const user = await bind({ read: false })
    api.find.mockRejectedValueOnce(new Error("WINDOW_FIND_UNAVAILABLE"))
    await user.type(screen.getByRole("textbox", { name: "Text to find" }), "test")
    await user.click(screen.getByRole("button", { name: "Find in window" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(/Search is unavailable/)
    expect(screen.queryByRole("button", { name: "Find in window" })).toBeNull()
    expect(screen.getByRole("button", { name: "Read window" })).toBeEnabled()
    expect(api.unbind).not.toHaveBeenCalled()
    expect(api.read).not.toHaveBeenCalled()
  })

  it("keeps a content match separate from uncertain delivery and drops both on a new binding in W1", async () => {
    api.canFind.mockResolvedValue(true)
    const user = await bind()
    api.act.mockResolvedValueOnce({ disposition: "deliveryUncertain", actionId: "unknown" })
    await user.type(screen.getByRole("textbox", { name: /New value/ }), "hello")
    await user.click(screen.getByRole("button", { name: "Set value" }))
    expect(await screen.findByText(/Delivery unknown/)).toBeInTheDocument()
    api.find.mockResolvedValueOnce({ status: "matched", matchCount: 1 })
    await user.type(screen.getByRole("textbox", { name: "Text to find" }), "hello")
    await user.click(screen.getByRole("button", { name: "Find in window" }))
    expect(await screen.findByText(/1 match in accessible content/)).toBeInTheDocument()
    expect(screen.getByText(/Delivery unknown/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Set value" })).toBeNull()
    expect(api.act).toHaveBeenCalledTimes(1)
    expect(api.wait).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Disconnect" }))
    await screen.findByRole("option", { name: /TextEdit/ })
    api.bind.mockResolvedValueOnce({ appName: "TextEdit", windowRef: "replacement" })
    await user.click(screen.getByRole("button", { name: "List windows" }))
    await user.click(await screen.findByRole("button", { name: /Document B/ }))
    expect(screen.getByRole("textbox", { name: "Text to find" })).toHaveValue("")
    expect(screen.queryByText(/Delivery unknown|1 match in accessible content/)).toBeNull()
  })

  it("cancels pending finds and drops the query and late results on a switch or disconnect", async () => {
    api.canFind.mockResolvedValue(true)
    api.slotLimit.mockResolvedValue(4)
    const user = await bind({ read: false })
    const pending = Promise.withResolvers<{ status: "matched"; matchCount: number }>()
    api.find.mockReturnValue(pending.promise)
    const input = () => screen.getByRole("textbox", { name: "Text to find" })
    const find = () => screen.getByRole("button", { name: "Find in window" })
    await user.type(input(), "private")
    await user.click(find())
    expect(screen.getByRole("button", { name: "Read window" })).toBeDisabled()
    expect(input()).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "Cancel search" }))
    expect(api.find.mock.calls[0][2]?.aborted).toBe(true)
    expect(screen.getByText("Search cancelled.")).toBeInTheDocument()
    await user.click(find())
    await user.click(screen.getByRole("button", { name: "Add window" }))
    expect(api.find.mock.calls[1][2]?.aborted).toBe(true)
    expect(screen.queryByDisplayValue("private")).toBeNull()
    await user.click(screen.getByRole("button", { name: /W1.*Document B/ }))
    expect(input()).toHaveValue("")
    await user.type(input(), "new")
    await user.click(find())
    await user.click(screen.getByRole("button", { name: "Disconnect" }))
    expect(api.find.mock.calls[2][2]?.aborted).toBe(true)
    await act(async () => pending.resolve({ status: "matched", matchCount: 9 }))
    expect(screen.queryByText(/9 matches/)).toBeNull()
    expect(screen.queryByDisplayValue("new")).toBeNull()
    expect(api.unbind).toHaveBeenCalledTimes(1)
  })

  it("keeps the binding but discards the observation after a temporary failure and waits for a manual read", async () => {
    const user = await bind()
    const scope = api.bind.mock.calls[0][0]
    api.read.mockRejectedValueOnce(
      JSON.stringify({ code: "PERMISSION_DENIED", reason: "Strict window temporarily unavailable" })
    )
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(/temporarily unavailable/i)
    expect(screen.getByText(/Document B/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Set value" })).toBeNull()
    expect(api.unbind).not.toHaveBeenCalled()
    expect(api.read).toHaveBeenCalledTimes(2)
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(api.read).toHaveBeenLastCalledWith(scope, expect.any(AbortSignal))
    expect(api.bind).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("button", { name: "Set value" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("keeps an interrupted write uncertain on its original slot and requires a fresh read", async () => {
    api.slotLimit.mockResolvedValue(4)
    const user = await bind()
    const pending = Promise.withResolvers<{
      disposition: "deliveredUnverified"
      actionId: string
    }>()
    api.act.mockReturnValueOnce(pending.promise)
    await user.type(screen.getByRole("textbox", { name: /New value/ }), "interrupted")
    await user.click(screen.getByRole("button", { name: "Set value" }))
    await user.click(screen.getByRole("button", { name: "Add window" }))
    expect(api.act.mock.calls[0][5]?.aborted).toBe(true)
    expect(screen.queryByText(/Delivery unknown/)).toBeNull()
    await act(async () => pending.resolve({ disposition: "deliveredUnverified", actionId: "late" }))
    await user.click(screen.getByRole("button", { name: /W1.*Document B/ }))
    expect(screen.getByText(/Delivery unknown/)).toBeInTheDocument()
    expect(screen.queryByText(/Action accepted/)).toBeNull()
    expect(screen.queryByRole("button", { name: "Set value" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(screen.queryByText(/Delivery unknown/)).toBeNull()
    expect(api.wait).not.toHaveBeenCalled()
    expect(api.act).toHaveBeenCalledTimes(1)
  })

  it("keeps sibling windows bound but cancels active work and requires a new read on every switch", async () => {
    api.slotLimit.mockResolvedValue(4)
    mockedDesktop.listApps.mockResolvedValue([
      app,
      { ...app, processId: 43, displayName: "Library" },
    ])
    const user = await bind()
    const first = api.bind.mock.calls[0][0]
    const second = { ...first, slot: 2 }
    api.list.mockResolvedValueOnce([
      { candidateId: "c", title: "Book C", bounds: { x: 10, y: 50, width: 400, height: 300 } },
    ])
    api.bind.mockResolvedValueOnce({ appName: "Library", windowRef: "only-c" })
    await user.click(await screen.findByRole("button", { name: "Add window" }))
    expect(screen.queryByRole("textbox", { name: /New value/ })).toBeNull()
    await screen.findByRole("option", { name: /Library/ })
    await user.selectOptions(screen.getByRole("combobox", { name: "Running application" }), "43")
    await user.click(screen.getByRole("button", { name: "List windows" }))
    await user.click(await screen.findByRole("button", { name: /Book C/ }))
    expect(api.list).toHaveBeenLastCalledWith(second, 43)
    expect(api.bind).toHaveBeenLastCalledWith(second, "c")
    const w1 = screen.getByRole("button", { name: /W1.*TextEdit.*Document B/ })
    const w2 = screen.getByRole("button", { name: /W2.*Library.*Book C/ })
    expect(w2).toHaveAttribute("aria-pressed", "true")
    expect(screen.queryByRole("button", { name: "Set value" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(api.read).toHaveBeenLastCalledWith(second, expect.any(AbortSignal))
    let finish!: (result: WindowWaitResult) => void
    api.wait.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    await user.type(screen.getByRole("textbox", { name: /New value/ }), "library")
    await user.click(screen.getByRole("button", { name: "Set value" }))
    await screen.findByRole("button", { name: "Cancel wait" })
    expect(api.act.mock.calls[0][0]).toEqual(second)
    await user.click(w1)
    expect(api.wait.mock.calls[0][4]?.aborted).toBe(true)
    expect(w1).toHaveAttribute("aria-pressed", "true")
    expect(api.unbind).not.toHaveBeenCalled()
    await act(async () => finish({ status: "matched", verified: true, revision: observation(2) }))
    expect(screen.queryByText(verifiedAction)).toBeNull()
    expect(screen.queryByRole("button", { name: "Set value" })).toBeNull()
    let finishRead!: (result: WindowRevision) => void
    api.read.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve
      })
    )
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(api.read).toHaveBeenLastCalledWith(first, expect.any(AbortSignal))
    const readSignal = api.read.mock.calls.at(-1)?.[1]
    await user.click(w2)
    expect(readSignal?.aborted).toBe(true)
    expect(screen.getByText(/Action accepted/)).toBeInTheDocument()
    expect(screen.getByText(/Wait cancelled/)).toBeInTheDocument()
    await act(async () => finishRead(observation(3)))
    expect(screen.queryByRole("button", { name: "Set value" })).toBeNull()
    await user.click(w1)
    await user.click(screen.getByRole("button", { name: "Disconnect" }))
    expect(api.unbind).toHaveBeenCalledTimes(1)
    expect(api.unbind).toHaveBeenCalledWith(first)
    expect(screen.queryByText(/Document B/)).toBeNull()
    expect(w2).toBeInTheDocument()
    await user.click(w2)
    expect(screen.queryByRole("button", { name: "Set value" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Application" }))
    expect(api.unbindAll).toHaveBeenCalledWith(first)
  })

  it("uses fresh revisions for a single set and click, then discards the window on mode change", async () => {
    const user = await bind()
    const scope = api.bind.mock.calls[0][0]
    expect(screen.queryByRole("button", { name: "Add window" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Find in window" })).toBeNull()
    expect(scope).toEqual({ source: "inspector", sessionId: expect.any(String) })
    expect(scope.sessionId).not.toBe("settings:automation-inspector")
    expect(api.read).toHaveBeenCalledWith(scope, expect.any(AbortSignal))
    expect(await screen.findByText(/No search yet/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Click Unavailable/ })).toBeNull()
    api.wait.mockResolvedValueOnce({ status: "matched", verified: true, revision: observation(2) })
    await user.type(screen.getByRole("textbox", { name: /New value/ }), "hello")
    await user.click(screen.getByRole("button", { name: /Set value/ }))
    const inputGoal = { alias: "field", kind: "valueEquals", text: "hello" }
    expect(api.act).toHaveBeenCalledWith(
      scope,
      observation(1),
      { alias: "field", kind: "setValue", value: "hello" },
      inputGoal,
      expect.any(String),
      expect.any(AbortSignal)
    )
    expect(api.wait).toHaveBeenCalledWith(
      scope,
      inputGoal,
      "set",
      expect.any(Number),
      expect.any(AbortSignal)
    )
    expect(screen.getByText(/Only the field value was verified/)).toBeInTheDocument()
    expect(
      screen.queryByText(/Verified after the action|matches in accessible content/i)
    ).toBeNull()
    expect(api.find).not.toHaveBeenCalled()
    api.act.mockResolvedValueOnce({ disposition: "deliveredUnverified", actionId: "press" })
    api.wait.mockResolvedValueOnce({ status: "matched", verified: true, revision: observation(3) })
    await user.selectOptions(screen.getByRole("combobox", { name: "Check control" }), "result")
    await user.selectOptions(screen.getByRole("combobox", { name: "Condition" }), "valueContains")
    await user.type(screen.getByRole("textbox", { name: "Expected text" }), "hello")
    await user.click(screen.getByRole("button", { name: /Click Search/ }))
    const clickGoal = { alias: "result", kind: "valueContains", text: "hello" }
    expect(api.act).toHaveBeenLastCalledWith(
      scope,
      observation(2),
      { alias: "button", kind: "click" },
      clickGoal,
      expect.any(String),
      expect.any(AbortSignal)
    )
    expect(api.wait).toHaveBeenLastCalledWith(
      scope,
      clickGoal,
      "press",
      expect.any(Number),
      expect.any(AbortSignal)
    )
    expect(await screen.findByText(/condition was met after the click/i)).toBeInTheDocument()
    expect(screen.queryByText(/Only the field value was verified/)).toBeNull()
    expect(api.act).toHaveBeenCalledTimes(2)
    expect(api.act.mock.calls[0][4]).not.toBe(api.act.mock.calls[1][4])
    expect(mockedDesktop.getAppState).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Application" }))
    expect(api.unbind).toHaveBeenCalledWith(scope)
    expect(screen.queryByText(/Document B/)).toBeNull()
    expect(screen.queryByText(/No search yet/)).toBeNull()
  })

  it("stops on uncertain delivery without reusing the token or retrying", async () => {
    const user = await bind()
    api.act.mockResolvedValueOnce({ disposition: "deliveryUncertain", actionId: "unknown" })
    await user.type(screen.getByRole("textbox", { name: /New value/ }), "hello")
    await user.click(screen.getByRole("button", { name: /Set value/ }))
    expect(await screen.findByText(/Delivery unknown/)).toBeInTheDocument()
    expect(api.wait).not.toHaveBeenCalled()
    expect(screen.queryByRole("button", { name: /Set value/ })).toBeNull()
    expect(api.act).toHaveBeenCalledTimes(1)
  })

  it("preserves the delivery receipt on cancellation and drops a late matching result", async () => {
    const user = await bind()
    let finish!: (result: WindowWaitResult) => void
    api.wait.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    await user.type(screen.getByRole("textbox", { name: /New value/ }), "hello")
    await user.click(screen.getByRole("button", { name: /Set value/ }))
    await user.click(await screen.findByRole("button", { name: "Cancel wait" }))
    expect(api.wait.mock.calls[0][4]?.aborted).toBe(true)
    await act(async () => finish({ status: "matched", verified: true, revision: observation(2) }))
    expect(screen.getByText(/Action accepted/)).toBeInTheDocument()
    expect(screen.getByText(/Wait cancelled/)).toBeInTheDocument()
    expect(screen.queryByText(verifiedAction)).toBeNull()
    expect(screen.queryByRole("button", { name: /Set value/ })).toBeNull()
  })

  it.each([
    ["matched", /could not be verified/],
    ["timedOut", /Wait timed out/],
    ["inconclusive", /could not confirm/],
    ["permissionDenied", /Permission denied/],
    ["windowInvalidated", /Select the window again/],
  ] as const)(
    "retains delivery while stopping on %s without action evidence",
    async (status, notice) => {
      const user = await bind()
      api.wait.mockResolvedValueOnce({ status, verified: false, revision: observation(2) })
      await user.type(screen.getByRole("textbox", { name: /New value/ }), "hello")
      await user.click(screen.getByRole("button", { name: /Set value/ }))
      expect(await screen.findByText(notice)).toBeInTheDocument()
      expect(screen.getByText(/Action accepted/)).toBeInTheDocument()
      expect(screen.queryByText(verifiedAction)).toBeNull()
      expect(screen.queryByRole("button", { name: /Set value/ })).toBeNull()
      expect(api.act).toHaveBeenCalledTimes(1)
      if (status === "windowInvalidated" || status === "permissionDenied") {
        expect(screen.queryByText(/Document B/)).toBeNull()
        expect(api.unbind).toHaveBeenCalledWith(api.bind.mock.calls[0][0])
      }
    }
  )

  it("keeps an accepted write unverified and its window bound when the wait temporarily loses visibility", async () => {
    const user = await bind()
    api.wait.mockRejectedValueOnce(
      JSON.stringify({ code: "PERMISSION_DENIED", reason: "Strict window temporarily unavailable" })
    )
    await user.type(screen.getByRole("textbox", { name: /New value/ }), "hello")
    await user.click(screen.getByRole("button", { name: /Set value/ }))
    expect(await screen.findByRole("alert")).toHaveTextContent(/temporarily unavailable/i)
    expect(screen.getByText(/Action accepted/)).toBeInTheDocument()
    expect(screen.queryByText(verifiedAction)).toBeNull()
    expect(screen.queryByRole("button", { name: /Set value/ })).toBeNull()
    expect(api.unbind).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(screen.getByRole("button", { name: "Set value" })).toBeInTheDocument()
    expect(api.bind).toHaveBeenCalledTimes(1)
    expect(api.act).toHaveBeenCalledTimes(1)
  })

  it("does not credit or replay a write on a lost IPC reply", async () => {
    const user = await bind()
    api.act.mockRejectedValueOnce(new Error("secret search value"))
    await user.type(screen.getByRole("textbox", { name: /New value/ }), "hello")
    await user.click(screen.getByRole("button", { name: /Set value/ }))
    expect(await screen.findByRole("alert")).toHaveTextContent(/Delivery unknown/)
    expect(screen.queryByText(/secret search value/)).toBeNull()
    expect(api.wait).not.toHaveBeenCalled()
    expect(api.act).toHaveBeenCalledTimes(1)
  })

  it("allows read-only checks and distinguishes an empty value from an empty substring", async () => {
    const user = await bind()
    api.wait.mockResolvedValueOnce({ status: "matched", verified: false, revision: observation(2) })
    await user.selectOptions(screen.getByRole("combobox", { name: "Check control" }), "result")
    expect(screen.getByRole("button", { name: /Check for up to/ })).toBeDisabled()
    await user.selectOptions(screen.getByRole("combobox", { name: "Condition" }), "valueEquals")
    await user.click(screen.getByRole("button", { name: /Check for up to/ }))
    expect(await screen.findByText(/Condition met in the current window/)).toBeInTheDocument()
    expect(screen.queryByText(verifiedAction)).toBeNull()
    expect(api.wait).toHaveBeenCalledWith(
      api.bind.mock.calls[0][0],
      { alias: "result", kind: "valueEquals", text: "" },
      undefined,
      10_000,
      expect.any(AbortSignal)
    )
    expect(api.act).not.toHaveBeenCalled()
  })

  it("allows click proof only from a static text condition, while manual checks can inspect any control", async () => {
    const user = await bind()
    const target = screen.getByRole("combobox", { name: "Check control" })
    const condition = screen.getByRole("combobox", { name: "Condition" })
    const click = screen.getByRole("button", { name: /Click Search/ })
    const check = screen.getByRole("button", { name: /Check for up to/ })
    await user.selectOptions(target, "field")
    await user.type(screen.getByRole("textbox", { name: "Expected text" }), "hello")
    expect(check).toBeEnabled()
    expect(click).toBeDisabled()
    await user.selectOptions(target, "button")
    expect(click).toBeDisabled()
    expect(screen.getByRole("option", { name: /Static text.*Results/ })).toHaveValue("result")
    expect(screen.getByText(/To verify a click/)).toHaveTextContent(/Static text/)
    await user.selectOptions(target, "result")
    for (const kind of ["exists", "absent"]) {
      await user.selectOptions(condition, kind)
      expect(check).toBeEnabled()
      expect(click).toBeDisabled()
    }
    for (const kind of ["valueEquals", "valueContains", "nameContains"]) {
      await user.selectOptions(condition, kind)
      expect(click).toBeEnabled()
    }
    expect(api.act).not.toHaveBeenCalled()
  })

  it("checks a click against a framed area and asks for one where controls are equal", async () => {
    const user = await bind()
    const picked = {
      sessionId: "s1",
      area: { x: 20, y: 60, width: 40, height: 20 },
      processId: 42,
      window: { x: 10, y: 50, width: 400, height: 300 },
    }
    jest.mocked(pickWindowArea).mockResolvedValueOnce(null).mockResolvedValueOnce(picked)
    const frame = await screen.findByRole("button", { name: "Frame an area" })
    await user.click(frame)
    expect(screen.getByText("Observation 1")).toBeInTheDocument()
    await user.click(frame)
    await waitFor(() => expect(api.frame).toHaveBeenCalledWith(api.bind.mock.calls[0][0], picked))
    // What was read before the area no longer counts.
    await waitFor(() => expect(screen.queryByText("Observation 1")).toBeNull())

    const state = observation(2)
    state.controls = [
      ...state.controls.filter(({ role }) => role !== "AXStaticText"),
      { alias: "twin", role: "AXButton", name: "Search", enabled: true, unclear: true },
      { alias: "area", role: "resultArea", enabled: true },
    ]
    api.read.mockResolvedValueOnce(state)
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(screen.getByText(/several controls like this/)).toBeInTheDocument()
    expect(screen.queryByText("Read only")).toBeNull()
    await user.selectOptions(screen.getByRole("combobox", { name: "Check control" }), "area")
    await user.type(screen.getByRole("textbox", { name: "Expected text" }), "3 results")
    await user.click(screen.getByRole("button", { name: /Click Search/ }))
    expect(api.act.mock.calls[0][3]).toEqual({
      alias: "area",
      kind: "valueContains",
      text: "3 results",
    })
  })

  it("explains why clicks are disabled when the observation has no static text", async () => {
    const user = await bind({ read: false })
    const state = observation(1)
    state.controls = state.controls.filter((control) => control.role !== "AXStaticText")
    api.read.mockResolvedValueOnce(state)
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(screen.getByText(/no static text/i)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Click Search/ })).toBeDisabled()
    expect(screen.getByRole("textbox", { name: /New value/ })).toBeEnabled()
  })

  it("prevents a delayed app click from taking a new screenshot in background mode", async () => {
    const user = userEvent.setup()
    api.supported.mockResolvedValue(true)
    mockedDesktop.getAppState.mockResolvedValue(state())
    let finish!: () => void
    mockedDesktop.performAction.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () =>
          resolve({ status: "unknown" } as Awaited<ReturnType<typeof desktop.performAction>>)
      })
    )
    mount()
    await user.click(await screen.findByRole("button", { name: /capture state/i }))
    await user.click(await screen.findByText("Save"))
    await user.click(await screen.findByRole("button", { name: /semantic click/i }))
    const signal = mockedDesktop.performAction.mock.calls[0][2]!
    expect(signal.aborted).toBe(false)
    await user.click(await screen.findByRole("button", { name: "Background window" }))
    expect(signal.aborted).toBe(true)
    await act(async () => finish())
    expect(mockedDesktop.getAppState).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("img", { name: /captured application window/i })).toBeNull()
  })

  it("enforces native UTF-8 limits, including multi-byte values and control characters", async () => {
    const user = await bind()
    const value = screen.getByRole("textbox", { name: /New value/ })
    for (const entry of ["搜".repeat(86), "query\u0007"]) {
      fireEvent.change(value, { target: { value: entry } })
      expect(value).toHaveAttribute("aria-invalid", "true")
      expect(screen.getByRole("button", { name: "Set value" })).toBeDisabled()
    }
    fireEvent.change(value, { target: { value: "😄".repeat(64) } })
    expect(screen.getByRole("button", { name: "Set value" })).toBeEnabled()
    await user.selectOptions(screen.getByRole("combobox", { name: "Check control" }), "result")
    const expected = screen.getByRole("textbox", { name: "Expected text" })
    fireEvent.change(expected, { target: { value: "搜".repeat(171) } })
    expect(expected).toHaveAttribute("aria-invalid", "true")
    expect(screen.getByRole("button", { name: /Click Search/ })).toBeDisabled()
    fireEvent.change(expected, { target: { value: "a".repeat(512) } })
    expect(screen.getByRole("button", { name: /Click Search/ })).toBeEnabled()
  })

  it("explains read-only search combinations and never offers unadvertised actions", async () => {
    const user = await bind()
    const readOnly = observation(2)
    readOnly.controls = readOnly.controls.map(({ alias, role, enabled, name }) => ({
      alias,
      role,
      enabled,
      name,
    }))
    api.read.mockResolvedValueOnce(readOnly)
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(await screen.findByText(/Read-only window/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Set value|Click Search/ })).toBeNull()
    expect(screen.queryByRole("textbox", { name: /New value/ })).toBeNull()
    expect(screen.getByRole("button", { name: /Check for up to/ })).toBeInTheDocument()
  })

  it("distinguishes declining verification from declining the action", async () => {
    const user = await bind()
    api.wait.mockRejectedValueOnce(JSON.stringify({ code: "USER_DECLINED" }))
    await user.type(screen.getByRole("textbox", { name: /New value/ }), "hello")
    await user.click(screen.getByRole("button", { name: "Set value" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(/approval declined/i)
    expect(screen.getByRole("alert")).not.toHaveTextContent(/no action was sent/i)
    expect(screen.getByText(/Action accepted/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Set value" })).toBeNull()
    expect(api.act).toHaveBeenCalledTimes(1)
  })

  it("clears the expired target and waits for explicit reselection after host refusal", async () => {
    const user = await bind()
    const calls = mockedDesktop.listApps.mock.calls.length
    api.read.mockRejectedValueOnce(
      JSON.stringify({ code: "PERMISSION_DENIED", reason: "Strict window operation unavailable" })
    )
    await user.click(screen.getByRole("button", { name: "Read window" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not safely access/i)
    expect(screen.queryByText(/Document B/)).toBeNull()
    expect(api.unbind).toHaveBeenCalledWith(api.bind.mock.calls[0][0])
    expect(mockedDesktop.listApps).toHaveBeenCalledTimes(calls)
    await user.click(screen.getByRole("button", { name: "Choose another window" }))
    await screen.findByRole("option", { name: /TextEdit/ })
    expect(mockedDesktop.listApps).toHaveBeenCalledTimes(calls + 1)
  })
})
